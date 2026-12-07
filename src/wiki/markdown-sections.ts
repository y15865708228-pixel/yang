import { splitNote } from "../init/note-properties";

interface BodyLine { start: number; end: number; text: string }

/** Positions in the original text. Examples, metadata and handwritten comments stay opaque. */
export function wikiBodyLines(note: string) {
  const body = splitNote(note).body;
  const visible: BodyLine[] = [];
  let offset = note.length - body.length;
  let fence = "", comment = "";
  for (const match of body.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const raw = match[0];
    const text = raw.replace(/\r?\n$/, "");
    const start = offset;
    offset += raw.length;
    const mark = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
      continue;
    }
    if (!comment && mark) { fence = mark[1]; continue; }
    if (!comment && /^(?: {4}|\t)/.test(text)) continue;
    // The plugin owns only an entire marker line in ordinary Markdown.
    if (!comment && /^<!-- \/?pensea:related -->$/.test(text)) {
      visible.push({ start, end: offset, text });
      continue;
    }
    let hidden = !!comment;
    const tokens = /%%|<!--|-->|\x60+/g;
    let inline = "";
    for (const token of text.matchAll(tokens)) {
      const value = token[0];
      if (comment) { if (value === comment) comment = ""; }
      else if (inline) { if (value === inline) inline = ""; }
      else if (value.startsWith("\x60")) inline = value;
      else if (value === "%%" || value === "<!--") { hidden = true; comment = value === "%%" ? "%%" : "-->"; }
    }
    if (!hidden) visible.push({ start, end: offset, text });
  }
  return { visible, canAppend: !fence && !comment };
}

export function replaceSourceLinks(note: string, previous: ReadonlySet<string>, link: string): string {
  let sources = false;
  let result = "", cursor = 0;
  for (const line of wikiBodyLines(note).visible) {
    if (/^#{1,2}\s/.test(line.text)) { sources = /^## 来源\s*$/.test(line.text); continue; }
    if (!sources) continue;
    const row = /^([ \t]*(?:[-*][ \t]+)?)(.*?)([ \t]*)$/.exec(line.text);
    if (row && previous.has(row[2])) {
      result += note.slice(cursor, line.start) + row[1] + link + row[3];
      cursor = line.start + line.text.length;
    }
  }
  return result + note.slice(cursor);
}
