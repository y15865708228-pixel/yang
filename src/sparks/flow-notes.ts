import { App, TFile, stringifyYaml, normalizePath } from "obsidian";
import type { PenseaSettings } from "../types";
import { ensureFolder, readVaultTemplate, renderTemplate, vaultPath } from "../init/templates";
import { addNoteLinks, hasNoteLink, noteProperties, parseProperties, projectStatus, relationValues, resolveNoteLink, splitNote } from "../init/note-properties";
import { localDateStr } from "../daily/daily-note";

type FlowKind = "灵感卡片" | "项目计划" | "项目复盘" | "概念卡片" | "会议记录";
interface Context {
  title: string;
  capture?: string;
  source?: TFile;
  project?: TFile;
  areas?: TFile[];
}

export function flowName(text: string): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0];
  let name = Array.from(firstLine).slice(0, 50)
    .map(char => char.charCodeAt(0) < 32 || /[/\\?%*:|"<>#^[\]]/.test(char) ? "-" : char)
    .join("").replace(/[. ]+$/, "");
  if (!name) name = "笔记";
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = "_" + name;
  return name;
}

function live(app: App, file: TFile): boolean {
  return app.vault.getAbstractFileByPath(file.path) === file;
}

export async function renderFlowNote(app: App, settings: PenseaSettings, kind: FlowKind, path: string, context: Context): Promise<string> {
  const template = await readVaultTemplate(app, settings, kind);
  const { yaml, body } = splitNote(template);
  const date = localDateStr(new Date());
  // Substitute the title inside parsed YAML values. Quotes, newlines and colons in a
  // captured title must never introduce another property.
  const token = "PENSEA_TITLE_" + crypto.randomUUID();
  const fields = parseProperties(renderTemplate(yaml, date, { title: token }));
  const substitute = (value: unknown): unknown => {
    if (typeof value === "string") return value.split(token).join(context.title);
    if (Array.isArray(value)) return value.map(substitute);
    if (value && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, substitute(field)]));
    }
    return value;
  };
  for (const key of Object.keys(fields)) fields[key] = substitute(fields[key]);
  if (fields.type && fields.type !== kind) throw new Error("模板属性 type 与「" + kind + "」不一致");
  fields.type = kind;
  if (kind === "灵感卡片") {
    fields.title ??= context.title;
    fields.spark_status ??= "🫧待孵化";
    fields.updated ??= date;
  }
  if (kind === "项目计划") fields.project_status ??= projectStatus(fields);
  for (const file of [context.source, context.project, ...(context.areas ?? [])]) {
    if (file && !live(app, file)) throw new Error("关联的笔记已删除或移动，请重试");
  }
  addNoteLinks(app, fields, "source", path, context.source ? [context.source] : []);
  addNoteLinks(app, fields, "project", path, context.project ? [context.project] : []);
  addNoteLinks(app, fields, "area", path, context.areas ?? []);
  const insertion = "PENSEA_CAPTURE_" + crypto.randomUUID();
  let written = renderTemplate(body, date, { title: context.title, 捕获内容: insertion });
  if (written.includes(insertion)) {
    written = written.replace(insertion, () => context.capture ?? "").split(insertion).join("");
  } else if (context.capture) {
    written += (written ? "\n\n" : "") + context.capture + "\n";
  }
  const eol = template.includes("\r\n") ? "\r\n" : "\n";
  return ("---\n" + stringifyYaml(fields).trimEnd() + "\n---\n" + written).replace(/\r?\n/g, eol);
}

export function relatedAreas(app: App, value: unknown, origin: TFile): TFile[] {
  return relationValues(value).map(raw => resolveNoteLink(app, raw, origin.path)).filter((file): file is TFile => !!file);
}

export async function captureNote(app: App, settings: PenseaSettings, kind: "灵感卡片" | "概念卡片", text: string, source?: TFile): Promise<TFile> {
  if (!text.trim()) throw new Error("请先输入或选中要保存的内容");
  const dir = kind === "灵感卡片" ? settings.sparksPath : settings.inboxPath;
  const name = flowName(text);
  const path = vaultPath(dir, name + ".md");
  if (app.vault.getAbstractFileByPath(path)) throw new Error("同名笔记已存在：" + path);
  await ensureFolder(app, dir);
  const content = await renderFlowNote(app, settings, kind, path, { title: text.trim().split(/\r?\n/, 1)[0].trim(), capture: text, source });
  return app.vault.create(path, content);
}

type OwnerCheck = (fields: Record<string, unknown>, candidate: TFile) => boolean;

export async function createRelated(app: App, settings: PenseaSettings, kind: FlowKind, path: string, context: Context, belongs: OwnerCheck): Promise<TFile> {
  const existing = app.vault.getAbstractFileByPath(path);
  if (existing) {
    if (existing instanceof TFile && belongs(await noteProperties(app, existing), existing)) return existing;
    throw new Error("同名" + kind + "已存在：" + path);
  }
  const text = await renderFlowNote(app, settings, kind, path, context);
  try {
    return await app.vault.create(path, text);
  } catch (error) {
    const other = app.vault.getAbstractFileByPath(path);
    if (other instanceof TFile && belongs(await noteProperties(app, other), other)) return other;
    throw error;
  }
}

export async function createProjectRecord(app: App, settings: PenseaSettings, project: TFile, kind: "项目复盘" | "会议记录"): Promise<TFile> {
  if (project.path.startsWith(normalizePath(settings.templatesPath) + "/")) throw new Error("请打开实际的项目计划");
  const properties = await noteProperties(app, project);
  if (!projectStatus(properties)) throw new Error("请先打开需要记录的项目计划");
  const dir = project.path.slice(0, Math.max(0, project.path.lastIndexOf("/")));
  const belongs: OwnerCheck = (fields, candidate) => fields.type === kind && hasNoteLink(app, fields.project, candidate.path, project);
  const base = project.basename + (kind === "项目复盘" ? " 复盘" : " 会议 " + localDateStr(new Date()));
  let path = vaultPath(dir, base + ".md");
  if (kind === "项目复盘") {
    // A report can be renamed or moved. Locate it by its owned project relationship.
    const matches = app.vault.getMarkdownFiles().filter(file => {
      if (file.path.startsWith(normalizePath(settings.templatesPath) + "/")) return false;
      const fields = app.metadataCache.getFileCache(file)?.frontmatter;
      return fields && belongs(fields, file);
    });
    if (matches.length > 1) throw new Error("已有多份关联复盘，请从项目的反向链接打开");
    if (matches.length === 1 && belongs(await noteProperties(app, matches[0]), matches[0])) return matches[0];
  } else {
    let number = 2;
    while (app.vault.getAbstractFileByPath(path)) path = vaultPath(dir, base + " " + number++ + ".md");
  }
  return createRelated(app, settings, kind, path, { title: base, project, areas: relatedAreas(app, properties.area, project) }, belongs);
}
