import { App, TFile } from "obsidian";
import { parseProperties, relationValues, resolveNoteLink, splitNote } from "../init/note-properties";

export function readWikiFields(text: string): Record<string, unknown> {
  return parseProperties(splitNote(text).yaml);
}

/** Change a single property without reserializing the user's YAML, comments or body. */
export function setWikiField(text: string, key: string, value: string | string[]): string {
  if (!/^[a-z_]+$/.test(key)) throw new Error("属性名称无效");
  const fields = readWikiFields(text);
  if (JSON.stringify(fields[key]) === JSON.stringify(value)) return text;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const property = key + ": " + JSON.stringify(value);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const header = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(^(?:---|\.\.\.)[ \t]*(?:\r?\n|$))/m.exec(text);
  if (!header || header.index !== 0) return bom + ["---", property, "---", ""].join(newline) + text.slice(bom.length);
  const lines: string[] = header[2].match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const keyPattern = new RegExp("^" + key + "[ \\t]*:");
  const i = lines.findIndex(line => keyPattern.test(line));
  if (i < 0) {
    if (key in fields) throw new Error("属性写法需手动核对：" + key);
    lines.push(property + newline);
  } else {
    let j = i + 1;
    while (j < lines.length && /^(?:[ \t]+[^ \t\r\n]|-[ \t])/.test(lines[j])) j++;
    const old = lines.slice(i, j).join("");
    // A trailing comment or a nested YAML structure may contain handwritten data.
    if (/(?:^|[ \t])#(?![^"\n]*"\s*$)/m.test(old) || lines.slice(j).some(line => keyPattern.test(line))) {
      throw new Error("属性含手写批注或重复键，请先核对：" + key);
    }
    lines.splice(i, j - i, property + newline);
  }
  const result = header[1] + lines.join("") + header[3] + text.slice(header[0].length);
  if (JSON.stringify(readWikiFields(result)[key]) !== JSON.stringify(value)) throw new Error("笔记属性更新校验失败：" + key);
  return result;
}

export function isBacklinkPath(path: string): boolean {
  return !!path && !/[[\]|#^\\]/.test(path) && !path.split("/").some(part => !part || part === "." || part === "..");
}

export function sourceBacklink(_app: App, filePath: string): string {
  if (!isBacklinkPath(filePath)) throw new Error("该路径含双链保留字符。请先调整笔记或目录名称：" + filePath);
  return "[[" + filePath.replace(/\.md$/i, "") + "]]";
}

export function wikiFieldTarget(app: App, entry: string, origin: string): TFile | undefined {
  const reference = entry.trim();
  const wikilink = /^\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/.exec(reference);
  const target = (wikilink?.[1] ?? reference).trim().replace(/\.md$/i, "");
  if (!isBacklinkPath(target) || /^[a-z][\w+.-]*:/i.test(target)) return;
  if (!target.includes("/")) return resolveNoteLink(app, entry, origin);
  const exact = app.vault.getAbstractFileByPath(target + ".md");
  if (exact instanceof TFile) return exact;
  const parent = origin.slice(0, Math.max(0, origin.lastIndexOf("/")));
  const relative = parent && app.vault.getAbstractFileByPath(parent + "/" + target + ".md");
  return relative instanceof TFile ? relative : undefined;
}

export function appendWikiBacklink(app: App, source: TFile, text: string, page: TFile, previousPath?: string): string {
  const values = relationValues(readWikiFields(text).wiki);
  if (previousPath && isBacklinkPath(previousPath) && previousPath !== page.path && !app.vault.getAbstractFileByPath(previousPath)) {
    const stale = sourceBacklink(app, previousPath);
    const next = values.filter(value => value.trim() !== stale);
    if (next.length !== values.length) {
      if (!next.some(entry => wikiFieldTarget(app, entry, source.path) === page)) next.push(sourceBacklink(app, page.path));
      return setWikiField(text, "wiki", next);
    }
  }
  const link = sourceBacklink(app, page.path);
  if (values.some(value => value === link || wikiFieldTarget(app, value, source.path) === page)) return text;
  return setWikiField(text, "wiki", [...values, link]);
}
