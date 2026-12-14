import { replaceSourceLinks } from "./markdown-sections";
import { App, TFile } from "obsidian";
import type { PenseaSettings } from "../types";
import { relationValues } from "../init/note-properties";
import { isGenericName } from "../editor/auto-title";
import { evidenceBody, intersection, makeTopicPage, words, type TopicPage } from "./relations";
import { isWikiContentPage } from "./wiki-path";
import { isBacklinkPath, readWikiFields, setWikiField, sourceBacklink, wikiFieldTarget } from "./wiki-fields";

export interface WikiBinding {
  file: TFile;
  text: string;
  fields: Record<string, unknown>;
}

function rememberedPath(fields: Record<string, unknown>): string | undefined {
  return typeof fields.pensea_source_path === "string" ? fields.pensea_source_path : undefined;
}

function leafName(raw: string): string {
  const link = /^\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/.exec(raw.trim());
  return ((link?.[1] ?? raw).trim().split("/").pop() ?? "").replace(/\.md$/i, "");
}

/** A legacy path alone cannot identify a note after a move or a filename reuse. */
export function matchedSource(page: TopicPage, source: string): boolean {
  const body = evidenceBody(source).slice(0, 60000);
  if (!page.summary.trim() || !body.trim()) return false;
  const tokens = words(body);
  const common = intersection(page.evidence, tokens);
  const other = common.filter(w => !page.labels.has(w));
  const coverage = common.length / Math.max(1, page.evidence.size);
  return other.length >= 2 && ((common.length >= 4 && coverage >= 0.18) ||
    (other.length >= 7 && coverage >= 0.14));
}

export async function findWikiBinding(app: App, settings: PenseaSettings, source: TFile, content: string, legacyKey: string) {
  const links = relationValues(readWikiFields(content).wiki);
  const outgoing = new Set(links.map(link => wikiFieldTarget(app, link, source.path)).filter((f): f is TFile =>
    f instanceof TFile && isWikiContentPage(f.path, settings.wikiPath, settings.templatesPath)));
  const found: WikiBinding[] = [];
  const uncertain: string[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (!isWikiContentPage(file.path, settings.wikiPath, settings.templatesPath)) continue;
    const path = file.path;
    const text = await app.vault.cachedRead(file);
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) throw new Error("Wiki 文件已移动，请重试");
    let fields: Record<string, unknown>;
    let sources: string[];
    try {
      fields = readWikiFields(text);
      sources = relationValues(fields.source);
    } catch {
      if (outgoing.has(file) || text.includes(source.path) || text.includes(sourceBacklink(app, source.path)) || text.includes(legacyKey)) {
        throw new Error("关联 Wiki 的来源属性需要先核对：" + file.basename);
      }
      continue;
    }
    const targets = sources.map(value => wikiFieldTarget(app, value, path));
    const known = sources.length === 1 && targets[0] === source;
    const retry = fields.pensea_ingest === legacyKey || rememberedPath(fields) === source.path;
    const reverse = outgoing.has(file);
    if (known || retry || reverse) {
      if (sources.length > 1 || targets.some(target => target && target !== source)) {
        throw new Error("已有其他来源或多来源 Wiki，请先核对：" + file.basename);
      }
      if (reverse && !known && !retry) {
        // Users can duplicate a note including its wiki property. Only adopt an orphaned single binding.
        const oldPath = rememberedPath(fields);
        if (!oldPath || app.vault.getAbstractFileByPath(oldPath)) throw new Error("无法确定原笔记归属，请先核对：" + file.basename);
      }
      // An old path can now resolve to a different note after a rename. Prefer a surviving reciprocal link.
      if (!reverse || (!known && !retry)) {
        for (const other of app.vault.getMarkdownFiles()) {
          if (other === source || isWikiContentPage(other.path, settings.wikiPath, settings.templatesPath)) continue;
          const otherText = await app.vault.cachedRead(other);
          if (!/^(?:wiki|"wiki"|'wiki')[ \t]*:/m.test(otherText)) continue;
          const backlinks = relationValues(readWikiFields(otherText).wiki);
          if (backlinks.some(value => wikiFieldTarget(app, value, other.path) === file)) {
            throw new Error("多篇原笔记指向同一 Wiki，请核对复制的回链");
          }
        }
      }
      const priorPage = fields.pensea_wiki_path;
      const renamedPage = known && typeof priorPage === "string" && isBacklinkPath(priorPage) &&
        !app.vault.getAbstractFileByPath(priorPage) && links.includes(sourceBacklink(app, priorPage));
      if (!reverse && !renamedPage && fields.pensea_ingest !== legacyKey &&
        (isGenericName(source.basename.normalize("NFKC").trim()) || !matchedSource(makeTopicPage(file, text, ""), content))) {
        throw new Error("旧来源无法确认，请核对原笔记与 Wiki 的双链：" + file.basename);
      }
      found.push({ file, text, fields });
    } else if (targets.includes(source)) {
      throw new Error("已有多来源 Wiki，请先核对：" + file.basename);
    } else if (sources.some((value, i) => !targets[i] && leafName(value) === source.basename)) {
      uncertain.push(file.basename);
    }
  }
  if (found.length > 1) throw new Error("多篇 Wiki 对应这篇原笔记，请先核对");
  if (!found.length && uncertain.length) throw new Error("有同名旧来源，请先在 Wiki「整理」中核实：" + uncertain[0]);
  return found.length ? found[0] : undefined;
}

export function syncSourceLinks(app: App, page: TFile, text: string, previous: Set<string>, link: string): string {
  previous.add(sourceBacklink(app, page.path));
  for (const name of [leafName(link), page.basename]) {
    const short = "[[" + name + "]]";
    const target = app.metadataCache?.getFirstLinkpathDest?.(name, page.path) ?? wikiFieldTarget(app, short, page.path);
    if (target && (target === page || sourceBacklink(app, target.path) === link)) previous.add(short);
  }
  return replaceSourceLinks(text, previous, link);
}

export function updatePageSource(app: App, text: string, sourcePath: string, page: TFile) {
  const fields = readWikiFields(text);
  const values = relationValues(fields.source);
  const link = sourceBacklink(app, sourcePath);
  const oldPath = rememberedPath(fields);
  const previous = new Set(values.map(v => v.trim()));
  if (oldPath && isBacklinkPath(oldPath)) previous.add(sourceBacklink(app, oldPath));
  let result = syncSourceLinks(app, page, text, previous, link);
  result = setWikiField(result, "source", [link]);
  return setWikiField(result, "pensea_source_path", sourcePath);
}
