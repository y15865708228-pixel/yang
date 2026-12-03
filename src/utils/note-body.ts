const frontmatter = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** Remove Markdown comments and empty wikilinks while retaining line breaks and literal code. */
export function withoutHiddenMarkdown(text: string, omitPlaceholders = false): string {
  let fence = "";
  let commentEnd = "";
  const parts = text.split(/(\r?\n)/);
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const unquoted = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const mark = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(unquoted);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
      continue;
    }
    if (!commentEnd && mark) {
      fence = mark[1];
      continue;
    }
    if (!commentEnd && /^(?: {4}|\t)/.test(unquoted)) continue;
    const token = /%%|<!--|\x60+|!?\[\[\s*(?:\|[^\]\r\n]*)?\]\]/g;
    let pos = 0, visible = "";
    while (pos < line.length) {
      if (commentEnd) {
        const end = line.indexOf(commentEnd, pos);
        if (end < 0) break;
        pos = end + commentEnd.length;
        commentEnd = "";
      } else {
        token.lastIndex = pos;
        const next = token.exec(line);
        if (!next) { visible += line.slice(pos); break; }
        visible += line.slice(pos, next.index);
        pos = token.lastIndex;
        if (next[0] === "%%" || next[0] === "<!--") {
          commentEnd = next[0] === "%%" ? "%%" : "-->";
        } else if (next[0].startsWith("\x60")) {
          const closing = /(\x60+)/g;
          closing.lastIndex = pos;
          let run;
          while ((run = closing.exec(line))) {
            if (run[0].length === next[0].length) { pos = closing.lastIndex; break; }
          }
          visible += line.slice(next.index, pos);
        }
      }
    }
    const placeholder = /^(?:[-+*]\s+\[[ xX]\]|问题\s*::\s*答案)$/;
    parts[i] = omitPlaceholders && placeholder.test(visible.trim()) ? "" : visible;
  }
  return parts.join("");
}

/** Body suitable for ingest. The vault file itself is never changed. */
export function readableBody(markdown: string): string {
  return withoutHiddenMarkdown(markdown.replace(frontmatter, ""), true);
}

export function isAuthoredLine(line: string): boolean {
  const text = line.trim().replace(/^(?:>[ \t]*)+/, "").trim();
  if (!text || /^#{1,6}(?:\s|$)/.test(text)) return false;
  if (/^(?:[-+*]|\d+[.)])(?:\s+\[[ xX]\])?\s*$/.test(text)) return false;
  if (/^(?:[-=_*]{3,}|\x60{3,}.*|~{3,}.*|\[![\w-]+\][+-]?(?:\s.*)?|问题\s*::\s*答案)$/.test(text)) return false;
  if (/^<<\s*\[\[.*?\]\]\s*\|\s*\[\[.*?\]\]\s*>>$/.test(text)) return false;
  return !/^[\s|:–-]+$/.test(text);
}

/** Skip structural headings and prompts, then show the author's first real paragraph. */
export function firstAuthoredParagraph(markdown: string): string {
  const lines: string[] = [];
  for (const line of readableBody(markdown).split(/\r?\n/)) {
    if (isAuthoredLine(line)) lines.push(line);
    else if (lines.length) break;
  }
  return lines.join("\n").trim();
}
