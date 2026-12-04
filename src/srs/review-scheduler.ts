import { asRecord } from "../utils/records";
import { parseYaml, TFile, TFolder } from "obsidian";
import type { App, TAbstractFile } from "obsidian";
import type { PenseaSettings, ReviewData, ReviewCard, PenseaPlugin } from "../types";
import { sm2, isDue } from "./sm2";
import { firstAuthoredParagraph } from "../utils/note-body";

const SRS_DATA_KEY = "srsData";

function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ─── Flashcard 扫描 ───

interface FlashcardPair {
  front: string;
  back: string;
  lineIndex: number;
  historyOnly: boolean;
}

function cardHash(content: string): string {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 5) - hash) + content.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

// Preserve offsets into the source (and hence existing card IDs) while hiding delimiters in examples.
function flashcardMasks(lines: string[]): string[] {
  let fence = "";
  let commentEnd = "";
  return lines.map(line => {
    const body = line.replace(/^(?: {0,3}>[ \t]?)+/, "").trimEnd();
    if (fence) {
      const closer = body.trim();
      if (closer.startsWith(fence) && /^(?:\x60+|~+)$/.test(closer)) fence = "";
      return "";
    }
    if (!commentEnd) {
      if (/^(?: {4}|\t)/.test(body)) return "";
      const start = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(\x60{3,}|~{3,})(.*)$/.exec(body);
      if (start && (start[1][0] !== "\x60" || !start[2].includes("\x60"))) {
        fence = start[1];
        return "";
      }
    }

    let mask = "";
    let position = 0;
    const markers = /%%|<!--|\x60+/g;
    while (position < line.length) {
      if (commentEnd) {
        const end = line.indexOf(commentEnd, position);
        if (end < 0) return mask;
        const after = end + commentEnd.length;
        mask += " ".repeat(after - position);
        commentEnd = "";
        position = after;
        continue;
      }

      markers.lastIndex = position;
      const marker = markers.exec(line);
      if (!marker) return mask + line.slice(position);
      mask += line.slice(position, marker.index);
      position = markers.lastIndex;
      if (marker[0][0] === "\x60") {
        const end = line.slice(position).match(new RegExp("(?:^|[^\x60])\x60{" + marker[0].length + "}(?!\x60)"));
        if (end) position += end.index! + end[0].length;
        // Keep inline code available as a question or answer, but hide its own :: delimiter.
        mask += line.slice(marker.index, position).replace(/:/g, " ");
      } else {
        commentEnd = marker[0] === "%%" ? "%%" : "-->";
        mask += " ".repeat(marker[0].length);
      }
    }
    return mask;
  });
}

function scanFlashcards(body: string): FlashcardPair[] {
  const cards: FlashcardPair[] = [];
  const lines = body.split("\n");
  const masks = flashcardMasks(lines);
  let pendingFront: string[] = [];
  let pendingStartLine = -1;

  function add(front: string, back: string, lineIndex: number) {
    const question = firstAuthoredParagraph(front);
    const answer = firstAuthoredParagraph(back);
    const historyOnly = !question || !answer || (question === "问题" && answer === "答案");
    cards.push({ front, back, lineIndex, historyOnly });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = masks[i].trim();

    // 单行 :: 分隔符
    const colonIdx = masks[i].indexOf("::");
    if (colonIdx >= 0) {
      const front = line.slice(0, colonIdx).trim();
      const back = line.slice(colonIdx + 2).trim();
      if (front && back) add(front, back, i);
      pendingFront = [];
      continue;
    }

    // 多行 ? 分隔符（独立一行）
    if (trimmed === "?") {
      if (pendingFront.length > 0) {
        const backLines: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const nt = masks[j].trim();
          if (nt === "" || nt === "?" || masks[j].includes("::")) break;
          backLines.push(lines[j]);
          j++;
        }
        const front = pendingFront.join("\n").trim();
        const back = backLines.join("\n").trim();
        if (front && back) add(front, back, pendingStartLine);
        pendingFront = [];
        i = j - 1;
      }
      continue;
    }

    // 累积待定正面内容
    if (trimmed !== "") {
      if (pendingFront.length === 0) pendingStartLine = i;
      pendingFront.push(line);
    } else {
      pendingFront = [];
    }
  }

  return cards;
}

// ─── 复习数据持久化 ───

export function getSRSData(plugin: PenseaPlugin): Promise<Record<string, ReviewData>> {
  return plugin.readPluginData().then((d) => (d?.[SRS_DATA_KEY] as Record<string, ReviewData>) ?? {});
}

interface ReviewMove { file: TFile; from: string; to: string; }

export function createReviewRenameHandler(plugin: PenseaPlugin) {
  const lastMove = new WeakMap<TFile, ReviewMove>();
  return async (entry: TAbstractFile, oldPath: string) => {
    const moves = new Map<string, ReviewMove>();
    function collect(item: TAbstractFile, from: string, to: string) {
      if (item instanceof TFolder) {
        // During the folder notification, child.path may still point to the old location.
        for (const child of item.children) collect(child, from + "/" + child.name, to + "/" + child.name);
      } else if (item instanceof TFile) {
        const previous = lastMove.get(item);
        if (previous?.from === from && previous.to === to) return;
        const move = { file: item, from, to };
        lastMove.set(item, move);
        moves.set(from, move);
      }
    }
    if (entry.path === oldPath) return;
    collect(entry, oldPath, entry.path);
    if (!moves.size) return;
    try {
      await moveReviewHistory(plugin, moves);
    } catch (error) {
      for (const move of moves.values()) {
        if (lastMove.get(move.file) === move) lastMove.delete(move.file);
      }
      throw error;
    }
  };
}

function moveReviewHistory(plugin: PenseaPlugin, moves: Map<string, ReviewMove>): Promise<void> {
  const destinations = new Set(Array.from(moves.values(), move => move.to));
  return plugin.updatePluginData(data => {
    const reviews = data[SRS_DATA_KEY] as Record<string, ReviewData> | undefined;
    if (!reviews) return false;
    const moved: Record<string, ReviewData> = {};
    let changed = false;
    for (const [id, review] of Object.entries(reviews)) {
      const filePath = review?.filePath;
      if (typeof filePath !== "string") continue;
      if (id !== filePath && !id.startsWith(filePath + "#")) continue;
      const move = moves.get(filePath);
      if (move) {
        // The full path is the boundary: note and directory names can contain '#'.
        moved[move.to + id.slice(filePath.length)] = { ...review, filePath: move.to };
      } else if (destinations.has(filePath)) {
        // Even destination-only cards belong to the former occupant of this path.
        const conflicts = (data.srsRenameConflicts ??= []) as { cardId: string; review: ReviewData }[];
        conflicts.push({ cardId: id, review });
      } else {
        continue;
      }
      delete reviews[id];
      changed = true;
    }
    if (!changed) return false;
    Object.assign(reviews, moved);
  });
}

// ─── 构建复习队列 ───

interface ReviewSource {
  stage: string;
  cards: FlashcardPair[];
  snapshots?: { target: string; cards: FlashcardPair[] }[];
  preview?: string;
}

// The dashboard also asks for the queue. Keep parsed cards, never ratings or due dates.
const reviewSources = new WeakMap<TFile, {
  mtime: number; size: number; hasWholeNoteHistory: boolean; source: Promise<ReviewSource>;
}>();

export function invalidateReviewSource(file: TAbstractFile) {
  if (file instanceof TFile) reviewSources.delete(file);
}

function readReviewSource(app: App, file: TFile, hasWholeNoteHistory: boolean): Promise<ReviewSource> {
  const { mtime, size } = file.stat ?? {};
  const cached = reviewSources.get(file);
  if (cached && cached.mtime === mtime && cached.size === size &&
      hasWholeNoteHistory === cached.hasWholeNoteHistory) return cached.source;

  const source = app.vault.cachedRead(file).then(text => parseReviewSource(text, hasWholeNoteHistory));
  if (Number.isFinite(mtime) && Number.isFinite(size)) {
    const entry = { mtime, size, hasWholeNoteHistory, source };
    reviewSources.set(file, entry);
    source.catch(() => {
      if (reviewSources.get(file) === entry) reviewSources.delete(file);
    });
  }
  return source;
}

const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function parseReviewSource(content: string, hasWholeNoteHistory: boolean): ReviewSource {
  const header = frontmatter.exec(content);
  const body = header ? content.slice(header[0].length) : content;
  let stage = "";
  let monthlyArchive = false;
  if (header) {
    try {
      const properties = asRecord(parseYaml(header[1]));
      monthlyArchive = properties?.type === "月度汇总";
      for (const value of [properties?.review_stage, properties?.stage]) {
        const candidate = typeof value === "string" ? value.trim() : "";
        if (candidate === "复习" || candidate === "费曼") { stage = candidate; break; }
      }
    } catch {
      stage = ""; // Grade independently authored flashcards even when the frontmatter is malformed.
    }
  }
  const source: ReviewSource = { stage, cards: [] };
  if (body.includes("::") || /^\s*\?\s*$/m.test(body)) {
    let authored = body;
    if (monthlyArchive && body.includes("<!-- pensea:daily-end ")) {
      const snapshots: NonNullable<ReviewSource["snapshots"]> = [];
      // Only complete sections emitted by the monthly archiver are copies of a journal.
      const section = /^## (\d{4}-\d{2}-\d{2})\r?\n原日记：\[\[([^\]|\r\n]+)(?:\|[^\]\r\n]*)?\]\]\r?\n\r?\n([\s\S]*?)^<!-- pensea:daily-end \1 -->\r?$/gm;
      authored = body.replace(section, (_, _date: string, target: string, journal: string) => {
        snapshots.push({ target, cards: scanFlashcards(journal.replace(frontmatter, "")) });
        return "\n";
      });
      if (snapshots.length) source.snapshots = snapshots.reverse();
    }
    source.cards = scanFlashcards(authored);
  }
  if (stage === "复习" || stage === "费曼" || hasWholeNoteHistory) {
    const preview = firstAuthoredParagraph(body.replace(/^[ \t]*\?[ \t]*\r?$/gm, ""));
    if (preview || hasWholeNoteHistory) source.preview = preview;
  }
  return source;
}

export async function buildReviewQueue(
  app: App,
  settings: PenseaSettings,
  srsData: Record<string, ReviewData>
): Promise<ReviewCard[]> {
  const queue: ReviewCard[] = [];
  // Keep paths aligned with this SRS snapshot if a file moves during the asynchronous scan.
  const files = app.vault.getMarkdownFiles().map(file => ({ file, filePath: file.path }));
  const paths = new Set(files.map(({ filePath }) => filePath));
  const templatesRoot = settings.templatesPath.replace(/[\\/]+/g, "/").replace(/^\/|\/$/g, "");
  for (const { file, filePath } of files) {
    if (templatesRoot && filePath.startsWith(templatesRoot + "/")) continue;
    if (filePath.startsWith(app.vault.configDir + "/")) continue;

    const source = await readReviewSource(app, file, !!srsData[filePath]);
    const { stage, preview } = source;
    let flashcards = source.cards;
    if (source.snapshots) {
      const byFront = new Map(flashcards.map(card => [card.front, card]));
      const newerSnapshots = new Set<string>();
      // Read newest first so the answer to a previously scored question stays current.
      for (const { target, cards } of source.snapshots) {
        const original = paths.has(target.endsWith(".md") ? target : target + ".md")
          || app.metadataCache.getFirstLinkpathDest?.(target, filePath) instanceof TFile;
        const newCardsAllowed = !original && !newerSnapshots.has(target);
        newerSnapshots.add(target);
        for (const card of cards) {
          // Existing grades belong to their file; a new card belongs to the original journal.
          if (!newCardsAllowed && !srsData[filePath + "#" + cardHash(card.front)]) continue;
          if (!byFront.has(card.front)) byFront.set(card.front, card);
        }
      }
      flashcards = [...byFront.values()];
    }
    // Older versions could score a heading or an empty-link pair. Keep its exact ID when a grade exists.
    flashcards = flashcards.filter(card => !card.historyOnly || srsData[filePath + "#" + cardHash(card.front)]);

    if (flashcards.length > 0) {
      // 按行建卡
      for (const fc of flashcards) {
        const cardId = `${filePath}#${cardHash(fc.front)}`;
        let review = srsData[cardId];
        if (!review) {
          review = {
            filePath,
            easeFactor: settings.defaultEaseFactor,
            interval: settings.defaultInterval,
            repetitions: 0,
            nextReview: localDateStr(new Date()),
            lastReview: "",
          };
        }
        if (isDue(review)) {
          queue.push({
            cardId,
            file,
            filePath,
            title: file.basename,
            stage: stage || "闪卡",
            cardType: "flashcard",
            frontContent: fc.front,
            backContent: fc.back,
            reviewData: review,
          });
        }
      }
    }
    // Retain an old whole-note rating even when the note now also contains flashcards.
    if (preview !== undefined && (srsData[filePath] || !flashcards.length)) {
      let review = srsData[filePath];
      if (!review) {
        review = {
          filePath,
          easeFactor: settings.defaultEaseFactor,
          interval: settings.defaultInterval,
          repetitions: 0,
          nextReview: localDateStr(new Date()),
          lastReview: "",
        };
      }
      if (isDue(review)) {
        queue.push({
          cardId: filePath,
          file,
          filePath,
          title: file.basename,
          stage: stage || "复习",
          cardType: "file",
          frontContent: preview,
          reviewData: review,
        });
      }
    }
  }

  return queue;
}

// ─── 应用复习结果 ───

export async function applyReview(
  plugin: PenseaPlugin,
  cardId: string,
  filePath: string,
  quality: number
): Promise<void> {
  await plugin.updatePluginData(data => {
    const reviews = (data[SRS_DATA_KEY] ?? {}) as Record<string, ReviewData>;
    const review = reviews[cardId] ?? {
      filePath,
      easeFactor: 2.5,
      interval: 1,
      repetitions: 0,
      nextReview: localDateStr(new Date()),
      lastReview: "",
    };
    reviews[cardId] = sm2(review, quality as 1 | 2 | 3 | 4);
    data[SRS_DATA_KEY] = reviews;
  });
}
