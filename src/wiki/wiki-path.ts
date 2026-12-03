import { App, normalizePath, TFile } from "obsidian";
import type { PenseaSettings } from "../types";
import { readableBody } from "../utils/note-body";

export function isWikiFile(path: string, wikiPath: string): boolean {
  if (!wikiPath.trim()) return false;
  const folder = normalizePath(wikiPath).replace(/\/+$/, "");
  const file = normalizePath(path);
  return folder.length > 0 && file.startsWith(folder + "/") && !file.split("/").includes("..");
}

export function isWikiContentPage(path: string, wikiPath: string, templatesPath?: string): boolean {
  if (templatesPath && isWikiFile(path, templatesPath)) return false;
  if (!isWikiFile(path, wikiPath) || !path.toLowerCase().endsWith(".md")) return false;
  const folder = normalizePath(wikiPath).replace(/\/+$/, "");
  const relative = normalizePath(path).slice(folder.length + 1);
  return !["index.md", "log.md", "lint-report.md"].includes(relative.toLowerCase());
}

function wikiVisibleText(markdown: string): string {
  // Link destinations and embed attributes can carry private URLs. Search the rendered label instead.
  return readableBody(markdown).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/^ {0,3}\[[^\]\n]+\]:\s*\S+.*$/gm, "")
    .replace(/!?\[\[([^|\]\n]+)(?:\|([^\]\n]*))?\]\]/g, (_, target: string, label?: string) =>
      label ?? target.split("/").pop() ?? target)
    .replace(/!?\[([^\]\n]*)\]\(\s*(?:<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*)\)/g, "$1")
    .replace(/<\/?[a-z][\w-]*(?:\s+[^>\n]*)?\s*\/?>/gi, "");
}

// Vault files can move while an earlier read or network request is pending.
export class WikiReadBatch {
  private readonly originalPaths = new Map<TFile, string>();
  private readonly wikiPath: string;

  constructor(private app: App, private settings: PenseaSettings) {
    this.wikiPath = settings.wikiPath;
  }

  read(file: TFile): Promise<string> {
    if (!this.originalPaths.has(file)) this.originalPaths.set(file, file.path);
    this.assertCurrent([file]);
    return this.app.vault.cachedRead(file).then(wikiVisibleText);
  }

  assertCurrent(files: Iterable<TFile> = this.originalPaths.keys()): void {
    if (this.wikiPath !== this.settings.wikiPath) throw new Error("Wiki 目录已更改，请重试");
    for (const file of files) {
      if (file.path !== this.originalPaths.get(file) || !isWikiFile(file.path, this.wikiPath)
          || this.app.vault.getAbstractFileByPath(file.path) !== file) {
        throw new Error("Wiki 笔记的位置已变化，请重试");
      }
    }
  }
}
