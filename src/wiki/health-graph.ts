import { App, CachedMetadata, TFile, normalizePath, parseLinktext, resolveSubpath } from "obsidian";
import type { LintIssue, PenseaSettings } from "../types";
import { isWikiContentPage } from "./wiki-path";

export interface HealthGraph {
  pages: TFile[];
  neighbors: Map<string, Set<string>>;
  issues: LintIssue[];
  assertCurrent: () => void;
}

function cachedReferences(cache: CachedMetadata, external: boolean): Set<string> {
  const propertyLinks = (cache.frontmatterLinks ?? []).filter(ref => !external || !/^wiki(?:\.|\[|$)/.test(ref.key));
  const refs = new Set<string>([...(cache.links ?? []), ...(cache.embeds ?? []),
    ...propertyLinks, ...(cache.referenceLinks ?? [])].map(ref => ref.link));
  // Obsidian < 1.4 exposes frontmatter but has no frontmatterLinks cache.
  if (!cache.frontmatterLinks && cache.frontmatter) {
    const extract = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(extract);
      else if (typeof value === "string") {
        for (const match of value.matchAll(/!?\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) refs.add(match[1]);
      } else if (value && typeof value === "object") Object.values(value).forEach(extract);
    };
    for (const [name, value] of Object.entries(cache.frontmatter)) {
      if (!external || name !== "wiki") extract(value);
    }
  }
  return refs;
}

function indexPending(): never {
  throw new Error("Obsidian 仍在解析笔记链接，请稍后重试。");
}

/** Resolve cached link occurrences relative to their source, including headings, blocks and property links. */
export function collectHealthGraph(app: App, settings: PenseaSettings): HealthGraph {
  const folder = normalizePath(settings.wikiPath).replace(/\/+$/, "");
  if (!folder || folder === "/") throw new Error("请先配置 Wiki 目录。");
  const files = app.vault.getMarkdownFiles();
  const pages = files.filter(file => isWikiContentPage(file.path, folder, settings.templatesPath)).sort((a, b) => a.path.localeCompare(b.path));
  const members = new Set(pages.map(file => file.path));
  const maintenance = new Set(files.filter(file => file.path.startsWith(folder + "/") &&
    !isWikiContentPage(file.path, folder, settings.templatesPath)).map(file => file.path));
  const referenced = new Set<string>();
  const neighbors = new Map(pages.map(file => [file.path, new Set<string>()]));
  const issues: LintIssue[] = [];
  const mc = app.metadataCache;

  function recordEdge(from: string, to: string) {
    if (from === to || !members.has(to)) return;
    referenced.add(to);
    if (members.has(from)) {
      neighbors.get(from)!.add(to);
      neighbors.get(to)!.add(from);
    }
  }

  // Wiki-to-Wiki edges and non-Markdown sources can use the resolved aggregate directly.
  // External Markdown must distinguish authored links from the generated wiki property below.
  for (const [from, targets] of Object.entries(mc.resolvedLinks ?? {})) {
    if (maintenance.has(from) || (!members.has(from) && from.toLowerCase().endsWith(".md")) ||
      !app.vault.getAbstractFileByPath(from)) continue;
    for (const [to, count] of Object.entries(targets)) if (count > 0) recordEdge(from, to);
  }
  for (const file of files) {
    if (maintenance.has(file.path)) continue;
    const cache = mc.getFileCache(file);
    if (!cache) indexPending();
    const inWiki = members.has(file.path);
    const refs = cachedReferences(cache, !inWiki);
    // The unresolved index also covers references without an individual occurrence on older hosts.
    const targetPaths = new Set([...refs].map(ref => parseLinktext(ref).path));
    for (const link of Object.keys(inWiki ? mc.unresolvedLinks?.[file.path] ?? {} : {})) {
      if (!targetPaths.has(link)) refs.add(link);
    }
    for (const ref of refs) {
      if (!ref || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("//")) continue;
      const { path, subpath } = parseLinktext(ref);
      if (!path && !subpath) continue;
      const target = path ? mc.getFirstLinkpathDest(path, file.path) : file;
      if (target) recordEdge(file.path, target.path);
      if (!members.has(file.path)) continue;
      let description: string;
      if (!target) description = "目标文件不存在：" + ref;
      else if (subpath && target.extension === "md") {
        const targetCache = mc.getFileCache(target);
        if (!targetCache) indexPending();
        if (resolveSubpath(targetCache, subpath)) continue;
        description = (subpath.startsWith("#^") ? "目标块不存在：" : "目标标题不存在：") + ref;
      } else continue;
      issues.push({ type: "missing-link", severity: "warning", page: file.path, description, suggestion: "核对链接目标。" });
    }
  }
  for (const file of pages) {
    if (!referenced.has(file.path)) issues.push({ type: "orphan", severity: "info", page: file.path,
      description: "尚无其他内容笔记引用此页。", suggestion: "独立速查页可直接保留。" });
  }
  const sourceVersions = new Map(files.filter(file => !maintenance.has(file.path))
    .map(file => [file, { path: file.path, time: file.stat.mtime, size: file.stat.size }]));
  function assertCurrent() {
    const current = app.vault.getMarkdownFiles().filter(file =>
      !(file.path.startsWith(folder + "/") && !isWikiContentPage(file.path, folder, settings.templatesPath)));
    if (current.length !== sourceVersions.size || current.some(file => {
      const saved = sourceVersions.get(file);
      return !saved || saved.path !== file.path || saved.time !== file.stat.mtime || saved.size !== file.stat.size;
    })) throw new Error("笔记在生成体检报告期间发生了变化，请重新检查。");
  }
  return { pages, neighbors, issues, assertCurrent };
}
