import { App, MarkdownView, TFile, TFolder, moment, normalizePath } from "obsidian";
import type { ParaWavesSettings } from "../types";

export type JournalTemplateName = "日记" | "每周回顾";

export function vaultPath(dir: string, name: string): string {
  return normalizePath([dir, name].filter(Boolean).join("/"));
}

function* openBuffers(app: App, file: TFile): Generator<string> {
  const workspace = app.workspace;
  const active = workspace?.activeEditor;
  if (active?.file === file && active.editor) yield active.editor.getValue();
  for (const { view } of workspace?.getLeavesOfType?.("markdown") ?? []) {
    if (view instanceof MarkdownView && view.file === file && view.getMode() === "source") {
      if (view.editor !== active?.editor) yield view.editor.getValue();
    }
  }
}

export function openSource(app: App, file: TFile): string | undefined {
  return openBuffers(app, file).next().value;
}

export function hasEditorConflict(app: App, file: TFile, disk: string): boolean {
  for (const draft of openBuffers(app, file)) {
    if (draft.replace(/\r\n/g, "\n") !== disk.replace(/\r\n/g, "\n")) return true;
  }
  return false;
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

export function normalizedStock(source: string): string {
  return source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n$/, "");
}

export const DEFAULT_DAILY = [
  "---", "type: 日记", "date: {{date}}", 'weather: ""', 'mood: ""', "tags:", "  - 日记",
  "created: {{date}}", "---", "", "{{日记导航}}", "", "## 今日三件事", "",
  "{{昨日未完成}}", "- [ ] ", "", "## 记录", "", "***", "",
  "> [!quote] 感恩", "> ", "", "**明日**", "- ", "",
].join("\n");

export const DEFAULT_WEEKLY = [
  "---", "type: 每周回顾", 'week: "{{周次}}"', "date: {{date}}", "tags:", "  - 周回顾",
  "created: {{date}}", "---", "", "# {{title}}", "", "{{周报统计}}", "",
  "## 本周完成", "", "- ", "", "> [!abstract] 本周学到", "> ", "",
  "## 下周重点", "", "1. ", "", "| 精力 | 情绪 | 备注 |", "|:----:|:----:|:-----|",
  "| /10  | /10  |      |", "",
].join("\n");

export const defaultJournalTemplates: Record<JournalTemplateName, string> = {
  "日记": DEFAULT_DAILY,
  "每周回顾": DEFAULT_WEEKLY,
};

// The byte content shipped by earlier versions identifies untouched templates even in renamed folders.
export const legacyJournalTemplates: Record<JournalTemplateName, string> = {
  "每周回顾": `---
type: 每周回顾
week: "{{date:GGGG-WW}}"
date: {{date}}
tags:
  - 周回顾
created: {{date}}
---

## 本周完成

-\x20

***

> [!abstract] 本周学到
>\x20

***

## Sparks 变化

| 灵感 | 之前 | 现在 | 决定 |
|:-----|:-----|:-----|:-----|
|      |      |      |      |

***

**下周重点**
1.\x20
2.\x20

***

| 精力 | 情绪 | 备注 |
|:----:|:----:|:-----|
| /10  | /10  |      |
`,

  "日记": `---
type: 日记
date: {{date}}
weather: ""
mood: ""
tags:
  - 日记
created: {{date}}
---

**今日三件事**
- [ ]\x20
- [ ]\x20
- [ ]\x20

***

## 记录

***

> [!quote] 感恩
>\x20

**明日**
-\x20
`,
};

export async function readVaultTemplate(app: App, settings: ParaWavesSettings, name: JournalTemplateName): Promise<string> {
  const file = app.vault.getAbstractFileByPath(vaultPath(settings.templatesPath ?? "Templates", name + ".md"));
  if (!file) return defaultJournalTemplates[name];
  if (!(file instanceof TFile)) throw new Error("模板路径已被目录占用：" + file.path);
  const text = await readNote(app, file);
  return normalizedStock(text) === normalizedStock(legacyJournalTemplates[name])
    ? defaultJournalTemplates[name] : text;
}

export function renderTemplate(source: string, date: string, values: Record<string, string>): string {
  return source.replace(/{{([^{}]+)}}/g, (original, key: string) => {
    if (key === "date") return date;
    if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
    if (key.startsWith("date:")) return moment(date, "YYYY-MM-DD", true).format(key.slice(5));
    return original;
  });
}
