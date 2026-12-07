import { App, MarkdownView, Modal, Setting, TFile, TFolder, moment, normalizePath } from "obsidian";
import type { Editor } from "obsidian";
import type { PenseaSettings } from "../types";
import { isRecord } from "../utils/records";

import { defaultTemplateNames, factoryState, stockTemplates } from "./template-catalog";
import type { TemplateName } from "./template-catalog";

export function vaultPath(dir: string, name: string): string {
  return normalizePath([dir, name].filter(Boolean).join("/"));
}

function* openEditors(app: App, file: TFile): Generator<Editor, void> {
  const workspace = app.workspace;
  const active = workspace?.activeEditor;
  if (active?.file === file && active.editor) yield active.editor;
  for (const { view } of workspace?.getLeavesOfType?.("markdown") ?? []) {
    if (view instanceof MarkdownView && view.file === file && view.getMode() === "source") {
      if (view.editor !== active?.editor) yield view.editor;
    }
  }
}

export function openSource(app: App, file: TFile): string | undefined {
  const first = openEditors(app, file).next();
  return first.done ? undefined : first.value.getValue();
}

type EditorRefresh = { before: string; after: string; editors: WeakSet<Editor> };
const editorRefreshes = new WeakMap<TFile, EditorRefresh>();

/** A vault write can finish before the editor displays the new content. Call after checking for drafts. */
export function recordCleanEditorRefresh(app: App, file: TFile, before: string, after: string) {
  const edits = Array.from(openEditors(app, file));
  const old = editorRefreshes.get(file);
  const previous = before.replace(/\r\n/g, "\n");
  const lagging = old?.after === previous && edits.some(e =>
    old.editors.has(e) && e.getValue().replace(/\r\n/g, "\n") === old.before);
  const refresh = { before: lagging && old ? old.before : previous, after: after.replace(/\r\n/g, "\n"), editors: new WeakSet(edits) };
  editorRefreshes.set(file, refresh);
  return () => {
    if (editorRefreshes.get(file) === refresh) {
      if (old) editorRefreshes.set(file, old);
      else editorRefreshes.delete(file);
    }
  };
}

/** Only an editor that was clean at this exact file's upgrade may lag behind the disk. */
function* changedBuffers(app: App, file: TFile, disk: string): Generator<string> {
  const current = disk.replace(/\r\n/g, "\n");
  const refresh = editorRefreshes.get(file);
  for (const editor of openEditors(app, file)) {
    const text = editor.getValue();
    const value = text.replace(/\r\n/g, "\n");
    if (refresh?.editors.has(editor)) {
      if (value === refresh.before && current === refresh.after) continue;
      // Once a pane catches up or the user edits it, subsequent edits (including Undo) are theirs.
      if (value !== refresh.before || current !== refresh.before) refresh.editors.delete(editor);
    }
    if (value !== current) yield text;
  }
}

export function hasEditorConflict(app: App, file: TFile, disk: string): boolean {
  return !changedBuffers(app, file, disk).next().done;
}

export async function readNote(app: App, file: TFile): Promise<string> {
  return openSource(app, file) ?? app.vault.read(file);
}

export async function ensureFolder(app: App, dir: string): Promise<void> {
  let path = "";
  for (const part of normalizePath(dir).split("/").filter(Boolean)) {
    path = path ? path + "/" + part : part;
    let existing = app.vault.getAbstractFileByPath(path);
    if (!existing) {
      try {
        await app.vault.createFolder(path);
        continue;
      } catch (error) {
        existing = app.vault.getAbstractFileByPath(path);
        if (!existing) throw error;
      }
    }
    if (!(existing instanceof TFolder)) throw new Error("目录路径已被文件占用：" + path);
  }
}

export function templatePath(settings: PenseaSettings, name: TemplateName): string {
  return vaultPath(settings.templatesPath ?? "Templates", name + ".md");
}

export type TemplateStatus = "missing" | "blocked" | "draft" | "current" | "historical" | "custom";

export async function inspectTemplate(app: App, settings: PenseaSettings, name: TemplateName): Promise<TemplateStatus> {
  const entry = app.vault.getAbstractFileByPath(templatePath(settings, name));
  if (!entry) return "missing";
  if (!(entry instanceof TFile)) return "blocked";
  const disk = await app.vault.read(entry);
  return hasEditorConflict(app, entry, disk) ? "draft" : factoryState(name, disk);
}

type InstallResult = { file: TFile; action: "created" | "upgraded" | "kept" };

/** Only a byte-proven factory version may be replaced, and only if disk and all editors still agree. */
export async function installVaultTemplate(app: App, settings: PenseaSettings, name: TemplateName): Promise<InstallResult> {
  const { vault } = app;
  const path = templatePath(settings, name);
  let entry = vault.getAbstractFileByPath(path);
  if (!entry) {
    await ensureFolder(app, settings.templatesPath ?? "Templates");
    if (path !== templatePath(settings, name)) throw new Error("模板目录已改变，请重试。");
    try {
      const file = await vault.create(path, stockTemplates[name]);
      return { file, action: "created" };
    } catch (error) {
      entry = vault.getAbstractFileByPath(path);
      if (!entry) throw error;
    }
  }
  if (!(entry instanceof TFile)) throw new Error("模板路径已被目录占用：" + path);
  const file = entry;
  const kept: InstallResult = { file, action: "kept" };
  const original = await vault.read(file);
  if (hasEditorConflict(app, file, original) || await factoryState(name, original) !== "historical") return kept;
  const text = stockTemplates[name].replace(/\r\n/g, "\n");
  const replacement = (original.startsWith("\uFEFF") ? "\uFEFF" : "") +
    (original.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text);
  const changed = new Error("模板或编辑器内容已改变");
  let refresh: EditorRefresh | undefined;
  try {
    await vault.process(file, current => {
      if (current !== original || file.path !== path || templatePath(settings,name) !== path ||
          vault.getAbstractFileByPath(path) !== file || hasEditorConflict(app, file, current)) throw changed;
      refresh = {
        before: current.replace(/\r\n/g, "\n"), after: replacement.replace(/\r\n/g, "\n"),
        editors: new WeakSet(Array.from(openEditors(app, file))),
      };
      editorRefreshes.set(file, refresh);
      return replacement;
    });
    return { file, action: "upgraded" };
  } catch (error) {
    if (refresh && editorRefreshes.get(file) === refresh) editorRefreshes.delete(file);
    if (error === changed) return kept;
    throw error;
  }
}

const restorations = new WeakMap<App, Map<string, Promise<TFile>>>();

function restoreMissing(app: App, settings: PenseaSettings, name: TemplateName): Promise<TFile> {
  const path = templatePath(settings, name);
  let pending = restorations.get(app);
  if (!pending) { pending = new Map(); restorations.set(app, pending); }
  const existing = pending.get(path);
  if (existing) return existing;
  const restore = new Promise<boolean>(resolve => {
    const modal = new Modal(app);
    let approved = false;
    modal.onOpen = () => {
      modal.titleEl.textContent = "补建缺少的模板";
      modal.contentEl.createEl("p", { text: "未找到 " + path + "。可补建这一份默认模板后继续。" });
      new Setting(modal.contentEl).addButton(b => b.setButtonText("取消").onClick(() => modal.close()))
        .addButton(b => b.setButtonText("补建并继续").setCta().onClick(() => { approved = true; modal.close(); }));
    };
    modal.onClose = () => resolve(approved);
    modal.open();
  }).then(async approved => {
    if (!approved) throw new Error("已取消补建模板：" + path);
    if (path !== templatePath(settings, name)) throw new Error("模板目录已改变，请重试。");
    return (await installVaultTemplate(app, settings, name)).file;
  });
  pending.set(path, restore);
  const cleanup = () => pending.delete(path);
  restore.then(cleanup, cleanup);
  return restore;
}

function templateDraft(app: App, entry: TFile, disk: string): string | undefined {
  const drafts = new Map<string, string>();
  for (const text of changedBuffers(app, entry, disk)) {
    drafts.set(text.replace(/\r\n/g, "\n"), text);
  }
  if (drafts.size > 1) throw new Error("多个分栏中的模板草稿不同，请先保存：" + entry.path);
  const first = drafts.values().next();
  return first.done ? undefined : first.value;
}

export async function readVaultTemplate(app: App, settings: PenseaSettings, name: TemplateName): Promise<string> {
  const path = templatePath(settings, name);
  const entry = app.vault.getAbstractFileByPath(path) ?? await restoreMissing(app, settings, name);
  if (!(entry instanceof TFile)) throw new Error("模板路径已被目录占用：" + path);
  if (entry.path !== path || app.vault.getAbstractFileByPath(path) !== entry) throw new Error("模板位置已改变，请重试。");
  const disk = await app.vault.read(entry);
  const draft = templateDraft(app, entry, disk);
  if (draft !== undefined) return draft;
  if (defaultTemplateNames.includes(name) && await factoryState(name, disk) === "historical") {
    await installVaultTemplate(app, settings, name);
    if (entry.path !== path || app.vault.getAbstractFileByPath(path) !== entry) throw new Error("模板位置已改变，请重试。");
    const latest = await app.vault.read(entry);
    return templateDraft(app, entry, latest) ?? latest;
  }
  return disk;
}

const slotPattern = /{{([^{}\r\n]+)}}|%%[ \t]*pensea:([^%\r\n]+?)[ \t]*%%/g;

export function hasTemplateSlot(source: string, key: string): boolean {
  return Array.from(source.matchAll(slotPattern)).some(match => (match[1] ?? match[2]) === key);
}

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function formatTemplateDate(date: string, pattern: string): string {
  const createMoment: unknown = moment;
  if (isCallable(createMoment)) {
    const parsed = createMoment(date, "YYYY-MM-DD", true);
    if (isRecord(parsed) && isCallable(parsed.format)) {
      const formatted = parsed.format(pattern);
      if (typeof formatted === "string") return formatted;
    }
  }
  throw new Error("无法使用 Obsidian 的日期格式：" + pattern);
}

export function renderTemplate(source: string, date: string, values: Record<string, string>): string {
  return source.replace(slotPattern, (original, legacy: string | undefined, slot: string | undefined) => {
    const key = legacy ?? slot!;
    if (key === "date" || key === "date:YYYY-MM-DD") return date;
    if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
    if (key.startsWith("date:")) return formatTemplateDate(date, key.slice(5));
    return original;
  });
}
