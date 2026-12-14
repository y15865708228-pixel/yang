import { splitNote } from "../init/note-properties";

interface BodyLine { start: number; end: number; text: string }

/** Positions in the original text. Examples, metadata and handwritten comments stay opaque. */
export function wikiBodyLines(note: string, maskExamples = false) {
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
    let masked = "", pos = 0;
    for (const token of text.matchAll(tokens)) {
      const value = token[0];
      if (maskExamples) {
        // Match source links by offset, keeping inline examples and comments byte-for-byte.
        masked += comment || inline ? " ".repeat(token.index - pos) : text.slice(pos, token.index);
        masked += " ".repeat(value.length);
        pos = token.index + value.length;
      }
      if (comment) { if (value === comment) comment = ""; }
      else if (inline) { if (value === inline) inline = ""; }
      else if (value.startsWith("\x60")) inline = value;
      else if (value === "%%" || value === "<!--") { hidden = true; comment = value === "%%" ? "%%" : "-->"; }
    }
    if (maskExamples) {
      if (!comment && !inline) masked += text.slice(pos);
      visible.push({ start, end: offset, text: masked });
    } else if (!hidden) visible.push({ start, end: offset, text });
  }
  return { visible, canAppend: !fence && !comment };
}

export function replaceSourceLinks(note: string, previous: ReadonlySet<string>, link: string): string {
  const targets = new Set([...previous].map(value => {
    const path = /^\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/.exec(value)?.[1] ?? value;
    return path.trim().replace(/\.md$/i, "");
  }));
  let sources = false;
  let result = "", cursor = 0;
  for (const line of wikiBodyLines(note, true).visible) {
    if (/^ {0,3}#{1,6}\s/.test(line.text)) { sources = /^ {0,3}##\s+来源\s*$/.test(line.text); continue; }
    if (!sources || /^\s*>/.test(line.text)) continue;
    const raw = line.text.replace(/^\s*(?:[-*+]\s+)?/, "").trimEnd();
    if (!raw.startsWith("[[") && previous.has(raw)) {
      const start = line.start + line.text.indexOf(raw);
      result += note.slice(cursor, start) + link;
      cursor = start + raw.length;
      continue;
    }
    for (const match of line.text.matchAll(/\[\[([^[\]|#]+)(?:\|[^[\]]*)?\]\]/g)) {
      if (!targets.has(match[1].trim().replace(/\.md$/i, ""))) continue;
      const start = line.start + match.index;
      const end = start + 2 + match[1].length;
      if (note[start - 1] === "!" || note[start - 1] === "\\" || note.slice(start + 2, end) !== match[1]) continue;
      // Only the target changes. The alias, including its original Markdown, stays in the source text.
      result += note.slice(cursor, start) + link.slice(0, -2);
      cursor = end;
    }
  }
  return result + note.slice(cursor);
}
