import { TFile, TFolder } from "obsidian";
import type { App, TAbstractFile } from "obsidian";
import type { ParaWavesSettings, ReviewData, ReviewCard, PenseaPlugin } from "../types";
import { sm2, isDue } from "./sm2";

const SRS_DATA_KEY = "srsData";

function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ─── Flashcard 扫描 ───

interface FlashcardPair {
  front: string;
  back: string;
  lineIndex: number;
}

function cardHash(content: string): string {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 5) - hash) + content.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

function scanFlashcards(body: string): FlashcardPair[] {
  const cards: FlashcardPair[] = [];
  const lines = body.split("\n");
  let inCodeBlock = false;
  let pendingFront: string[] = [];
  let pendingStartLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // 跟踪代码块
    if (trimmed.startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      pendingFront = [];
      continue;
    }
    if (inCodeBlock) continue;

    // 单行 :: 分隔符
    const colonIdx = line.indexOf("::");
    if (colonIdx >= 0) {
      const front = line.slice(0, colonIdx).trim();
      const back = line.slice(colonIdx + 2).trim();
      if (front && back) {
        cards.push({ front, back, lineIndex: i });
      }
      pendingFront = [];
      continue;
    }

    // 多行 ? 分隔符（独立一行）
    if (trimmed === "?") {
      if (pendingFront.length > 0) {
        const backLines: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const nt = lines[j].trim();
          if (nt === "" || nt === "?" || lines[j].includes("::")) break;
          backLines.push(lines[j]);
          j++;
        }
        const front = pendingFront.join("\n").trim();
        const back = backLines.join("\n").trim();
        if (front && back) {
          cards.push({ front, back, lineIndex: pendingStartLine });
        }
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

export async function buildReviewQueue(
  app: App,
  settings: ParaWavesSettings,
  srsData: Record<string, ReviewData>
): Promise<ReviewCard[]> {
  const queue: ReviewCard[] = [];
  // Keep paths aligned with this SRS snapshot if a file moves during the asynchronous scan.
  const files = app.vault.getMarkdownFiles().map(file => ({ file, filePath: file.path }));
  for (const { file, filePath } of files) {
    if (filePath.startsWith(settings.templatesPath)) continue;
    if (filePath.startsWith(".obsidian")) continue;

    const cache = app.metadataCache.getFileCache(file);
    const fm = cache?.frontmatter;
    if (!fm || !fm.stage) continue;

    const content = await app.vault.cachedRead(file);
    const frontmatterEnd = content.indexOf("---", 4);
    const body = frontmatterEnd >= 0 ? content.slice(frontmatterEnd + 3).trim() : content;

    // 扫描闪卡分隔符
    const flashcards = scanFlashcards(body);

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
            stage: fm.stage,
            cardType: "flashcard",
            frontContent: fc.front,
            backContent: fc.back,
            reviewData: review,
          });
        }
      }
    } else {
      // 无闪卡分隔符 — 按文件建卡（向后兼容）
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
        const firstSection = body.split("\n## ")[0];
        queue.push({
          cardId: filePath,
          file,
          filePath,
          title: file.basename,
          stage: fm.stage,
          cardType: "file",
          frontContent: firstSection,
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
