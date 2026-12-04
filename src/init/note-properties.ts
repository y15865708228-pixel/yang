import { App, TFile, normalizePath, parseYaml } from "obsidian";
import { isRecord } from "../utils/records";
import { readNote } from "./templates";

export type NoteProperties = Record<string, unknown>;
const header = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

export function splitNote(text: string): { yaml: string; body: string } {
  const match = header.exec(text);
  if (!match && /^\uFEFF?---[ \t]*(?:\r?\n|$)/.test(text)) {
    throw new Error("笔记属性缺少结束分隔线");
  }
  return match ? { yaml: match[1] ?? "", body: text.slice(match[0].length) } : { yaml: "", body: text };
}

export function parseProperties(yaml: string): NoteProperties {
  if (!yaml.trim()) return {};
  const fields: unknown = parseYaml(yaml);
  if (fields == null) return {};
  if (!isRecord(fields)) throw new Error("笔记属性需要使用键值格式");
  return fields;
}

export async function noteProperties(app: App, file: TFile): Promise<NoteProperties> {
  return parseProperties(splitNote(await readNote(app, file)).yaml);
}

export function noteLink(file: TFile): string {
  return "[[" + file.path.replace(/\.md$/i, "") + "]]";
}

// Absolute vault paths are unambiguous. Resolve legacy bare names only when their
// folder context or unique basename identifies one file.
export function resolveNoteLink(app: App, raw: string, originPath: string,
  byBasename?: ReadonlyMap<string, TFile[]>): TFile | undefined {
  const reference = raw.trim();
  const wiki = /^\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/.exec(reference);
  if (!reference || (!wiki && /^(?:[a-z][\w+.-]*:|#)/i.test(reference))) return;
  const target = (wiki ? wiki[1] : reference).replace(/\.md$/i, "");
  const directPath = normalizePath(target + ".md");
  const directory = originPath.slice(0, Math.max(0, originPath.lastIndexOf("/")));
  const local = app.vault.getAbstractFileByPath(normalizePath([directory, directPath].filter(Boolean).join("/")));
  if (target.includes("/") || target.includes("\\")) {
    const direct = app.vault.getAbstractFileByPath(directPath);
    if (direct instanceof TFile) return direct;
    if (local instanceof TFile) return local;
    return app.metadataCache?.getFirstLinkpathDest?.(target, originPath) ?? undefined;
  }
  if (local instanceof TFile) return local;
  const matches = byBasename ? (byBasename.get(target) ?? []) : app.vault.getMarkdownFiles().filter(file => file.basename === target);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return;
  return app.metadataCache?.getFirstLinkpathDest?.(target, originPath) ?? undefined;
}

export function relationValues(value: unknown): string[] {
  if (value == null || value === "") return [];
  const values = Array.isArray(value) ? value : [value];
  if (!values.every(item => typeof item === "string")) throw new Error("链接属性需要使用笔记双链或双链列表");
  return values.filter(text => text.trim());
}

export function hasNoteLink(app: App, value: unknown, originPath: string, target: TFile): boolean {
  const entries = Array.isArray(value) ? value : [value];
  return entries.some(raw => typeof raw === "string" && resolveNoteLink(app, raw, originPath) === target);
}

export function addNoteLinks(app: App, fields: NoteProperties, key: string, origin: string, files: TFile[]) {
  if (!files.length) return;
  const values = relationValues(fields[key]);
  for (const file of files) {
    if (!hasNoteLink(app, values, origin, file)) values.push(noteLink(file));
  }
  fields[key] = values;
}

export function projectStatus(fields: NoteProperties): string | undefined {
  if (fields.type !== "项目计划") return;
  const values = ["规划", "进行中", "暂停", "已完成", "已取消"];
  for (const field of [fields.project_status, fields.status, fields.stage]) {
    if (typeof field === "string" && values.includes(field)) return field;
  }
  return "规划";
}
