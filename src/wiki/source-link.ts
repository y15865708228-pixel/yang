import { App, Notice, TFile, type ObsidianProtocolData } from "obsidian";
import type { PenseaSettings } from "../types";
import { isWikiContentPage } from "./wiki-path";

export const WIKI_SOURCE_ACTION = "pensea-wiki-source";

export function wikiSourceLink(app: App, file: TFile): string {
  const target = file.path.replace(/\.md$/i, "");
  if (!/[[\]|#^]/.test(target)) return "[[" + target + "]]";

  // Obsidian can interpret even an encoded # in an internal Markdown link as a heading.
  const uri = "obsidian://" + WIKI_SOURCE_ACTION + "?vault=" + encodeURIComponent(app.vault.getName()) +
    "&file=" + encodeURIComponent(file.path);
  const label = file.basename.replace(/[\\[\]]/g, "\\$&");
  return "[" + label + "](<" + uri + ">)";
}

export async function openWikiSource(app: App, settings: PenseaSettings, params: ObsidianProtocolData): Promise<void> {
  const path = params.file;
  if (params.vault !== app.vault.getName()) { new Notice("请在原笔记库中打开这条引用。"); return; }
  if (typeof path !== "string" || path.includes("\\") || Array.from(path).some(char => char.charCodeAt(0) < 32) ||
      path.split("/").some(part => !part || part === "." || part === "..") ||
      !isWikiContentPage(path, settings.wikiPath, settings.templatesPath)) {
    new Notice("这条引用不在当前 Wiki 内容目录内。");
    return;
  }
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || file.path !== path) { new Notice("引用的笔记已移动或删除。"); return; }
  try {
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(file);
    app.workspace.setActiveLeaf(leaf, { focus: true });
  } catch { new Notice("打开引用笔记失败，请重试。"); }
}
