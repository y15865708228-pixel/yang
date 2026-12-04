import { withoutHiddenMarkdown } from "../utils/note-body";

export interface JournalTask {
  text: string;
  done: boolean;
  section: string;
  line: number;
  index: number;
  origin?: string;
  originSignature?: string;
}

/** FNV-1a 64, represented as two unsigned words for older JS targets. */
export function taskTextSignature(text: string): string {
  let high = 0xcbf29ce4, low = 0x84222325;
  for (const byte of new TextEncoder().encode(text.trim().normalize("NFC"))) {
    low = (low ^ byte) >>> 0;
    const product = low * 0x1b3;
    high = (high * 0x1b3 + low * 0x100 + Math.floor(product / 0x100000000)) >>> 0;
    low = product >>> 0;
  }
  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
}

/** Ignore examples and metadata without changing the original journal or its line numbers. */
export function* journalLines(source: string): Generator<[number, string]> {
  // Comments in a YAML scalar are data and must never hide the Markdown after the header.
  const header = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
  const offset = header ? (header[0].match(/\n/g) ?? []).length : 0;
  const lines = withoutHiddenMarkdown(source.slice(header?.[0].length ?? 0)).split(/\r?\n/);
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mark = /^ {0,3}(\x60{3,}|~{3,})/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !line.trim().slice(mark[1].length).trim()) fence = "";
      continue;
    }
    if (mark) { fence = mark[1]; continue; }
    yield [i + offset, line];
  }
}

export function journalTasks(source: string): JournalTask[] {
  const tasks: JournalTask[] = [];
  const originalLines = source.split(/\r?\n/);
  const headings: string[] = [];
  let label = "";
  for (const [lineIndex, line] of journalLines(source)) {
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      headings.length = heading[1].length - 1;
      headings.push(heading[2]);
      label = "";
      continue;
    }
    const bold = /^ {0,3}\*\*(.+?)\*\*[:：]?\s*$/.exec(line);
    if (bold) { label = bold[1]; continue; }
    const task = /^ {0,3}[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/.exec(line);
    if (!task) continue;
    const marker = /\s+<!-- pensea:carry (\d{4}-\d{2}-\d{2}\/[1-9]\d*)(?: ([a-f0-9]{16}))? -->\s*$/.exec(originalLines[lineIndex]);
    const text = task[2].trim();
    if (text) tasks.push({
      text, done: task[1] !== " ", origin: marker?.[1], originSignature: marker?.[2], index: tasks.length + 1,
      section: [...headings, label].filter(Boolean).join(" / "), line: lineIndex,
    });
  }
  return tasks;
}
