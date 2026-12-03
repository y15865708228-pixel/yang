import { App, TFile } from "obsidian";
import type { PenseaSettings } from "../types";
import { isAuthoredLine } from "../utils/note-body";
import { isWikiContentPage, WikiReadBatch } from "./wiki-path";

type Frequencies = Map<string, number>;
type Segmenter = { segment(value: string): Iterable<{segment: string; isWordLike: boolean}> };
const segmenterType = (Intl as unknown as {Segmenter?: new (lang: string, options: { granularity: string }) => Segmenter}).Segmenter;
const segmenter = segmenterType ? new segmenterType("zh", { granularity: "word" }) : null;
const questionWords = /请问|请告诉我|请|可以|如何|什么|哪些|怎么|为什么|多少|这篇|这里|分别|是否|关于|有关|以及|一下|帮我|笔记里|知识库里|告诉我|有没有|的是|的|呢|吗/g;

function frequencies(text: string): Frequencies {
  const counts = new Map<string, number>();
  function add(term: string) { counts.set(term, (counts.get(term) ?? 0) + 1); }
  const normalized = text.normalize("NFKC").toLowerCase();
  const parts = normalized.match(/[a-z0-9]+(?:[-_.][a-z0-9]+)*|[\u3400-\u9fff\uf900-\ufaff]+|[^\x00-\x7f\u3400-\u9fff\uf900-\ufaff\s]+/g) ?? [];
  for (const part of parts) {
    if (/^[a-z0-9]/.test(part)) {
      add(part);
      if (/[-_.]/.test(part)) for (const word of part.split(/[-_.]/)) add(word);
    } else if (/^[\u3400-\u9fff\uf900-\ufaff]/.test(part)) {
      if (part.length === 1) add(part);
      for (let i = 1; i < part.length; i++) add(part.slice(i - 1, i + 1));
      if (segmenter) for (const word of segmenter.segment(part)) {
        if (word.isWordLike && word.segment.length > 2) add(word.segment);
      }
    }
  }
  return counts;
}

function searchTerms(question: string): string[] {
  return [...frequencies(question.replace(questionWords, " ")).keys()];
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string" && !!item.trim());
}

interface Passage { text: string; terms: Frequencies }
export interface WikiPage {
  file: TFile;
  path: string;
  title: string;
  mtime: number;
  metadata: string;
  revision: number;
  passages: Passage[];
  terms: Frequencies;
  length: number;
  names: string[];
}

const documents = new WeakMap<TFile, WikiPage>();
const revisions = new WeakMap<TFile, number>();

export function invalidateWikiSearchFile(file: TFile) {
  revisions.set(file, (revisions.get(file) ?? 0) + 1);
  documents.delete(file);
}

export function isSearchablePage(path: string, settings: PenseaSettings): boolean {
  return isWikiContentPage(path, settings.wikiPath, settings.templatesPath);
}

function profile(app: App, file: TFile) {
  const cache = app.metadataCache.getFileCache(file);
  const fm = cache?.frontmatter;
  const title = strings(fm?.title)[0] || file.basename;
  const names = [...new Set([title, file.basename, ...strings(fm?.aliases ?? fm?.alias)])];
  const labels = [...strings(fm?.tags ?? fm?.tag), ...strings(fm?.area), ...(cache?.tags ?? []).map(tag => tag.tag)];
  return { title, names, labels, metadata: JSON.stringify([names, labels]) };
}

/** A short follow-up can explicitly name another page ("那石桥呢？"). */
export function namesAnotherPage(app: App, settings: PenseaSettings, question: string, previous: Set<string>): boolean {
  const needle = question.normalize("NFKC").toLowerCase();
  return app.vault.getMarkdownFiles().some(file => !previous.has(file.path) && isSearchablePage(file.path, settings)
    && profile(app, file).names.some(name => name.length >= 2 && needle.includes(name.normalize("NFKC").toLowerCase())));
}

export function pageCurrent(app: App, settings: PenseaSettings, page: WikiPage): boolean {
  return isSearchablePage(page.path, settings) && page.file.path === page.path &&
    app.vault.getAbstractFileByPath(page.path) === page.file && page.mtime === page.file.stat.mtime &&
    page.revision === (revisions.get(page.file) ?? 0) && profile(app, page.file).metadata === page.metadata;
}

function passagesOf(body: string): Passage[] {
  const passages: Passage[] = [];
  let heading = "", lines: string[] = [], length = 0;
  function flush() {
    if (!lines.length) return;
    const text = [heading, ...lines].filter(Boolean).join("\n");
    passages.push({ text, terms: frequencies(text) });
    lines = [];
    length = 0;
  }
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*#{1,6}\s+/.test(line)) {
      flush();
      heading = line.trim().slice(0, 180);
    } else if (isAuthoredLine(line)) {
      const prose = line.trim();
      if (length + prose.length > 460) flush();
      // Overlap long lines so a term on a chunk boundary still identifies its evidence.
      for (let i = 0; i < prose.length; i += 400) {
        const slice = prose.slice(i, i + 460);
        lines.push(slice);
        length += slice.length;
        if (i + 460 >= prose.length) break;
        flush();
      }
    }
  }
  flush();
  return passages;
}

async function readPage(app: App, source: WikiReadBatch, file: TFile): Promise<WikiPage> {
  const fields = profile(app, file);
  const path = file.path, mtime = file.stat.mtime, revision = revisions.get(file) ?? 0;
  const cached = documents.get(file);
  if (cached && cached.path === path && cached.mtime === mtime && cached.metadata === fields.metadata && cached.revision === revision) return cached;
  const passages = passagesOf(await source.read(file));
  const terms = new Map<string, number>();
  function merge(counts: Frequencies, weight: number) {
    for (const [word, count] of counts) terms.set(word, (terms.get(word) ?? 0) + count * weight);
  }
  merge(frequencies(fields.names.join(" ")), 6);
  merge(frequencies(fields.labels.join(" ")), 4);
  for (const passage of passages) merge(passage.terms, 1);
  const length = Math.max(1, [...terms.values()].reduce((sum, freq) => sum + freq, 0));
  const page = { file, path, mtime, revision, passages, terms, length, ...fields };
  documents.set(file, page);
  return page;
}

export interface LocalSearchResult { pages: Map<string, WikiPage>; paths: string[]; terms: string[]; idf: Frequencies }

export async function searchLocalWiki(app: App, settings: PenseaSettings, question: string): Promise<LocalSearchResult> {
  const folder = settings.wikiPath;
  const source = new WikiReadBatch(app, settings);
  const files = app.vault.getMarkdownFiles().filter(file => isSearchablePage(file.path, settings));
  const pages = new Map<string, WikiPage>();
  for (const file of files) {
    const page = await readPage(app, source, file);
    if (page.passages.length) pages.set(page.path, page);
  }
  source.assertCurrent();
  if (folder !== settings.wikiPath || [...pages.values()].some(page => !pageCurrent(app, settings, page))) {
    throw new Error("Wiki 笔记的位置已变化或内容已编辑，请重试");
  }
  const terms = searchTerms(question);
  const idf = new Map<string, number>();
  const indexed = [...pages.values()];
  const total = indexed.length;
  const average = indexed.reduce((sum, page) => sum + page.length, 0) / (total || 1);
  for (const term of terms) {
    const df = indexed.reduce((n, page) => n + Number(page.terms.has(term)), 0);
    idf.set(term, Math.log(1 + (total - df + 0.5) / (df + 0.5)));
  }
  const needle = question.normalize("NFKC").toLowerCase();
  const budget = [...idf.values()].reduce((a, b) => a + b, 0);
  const scored = indexed.map(page => {
    let score = 0, matchedWeight = 0;
    for (const term of terms) {
      const tf = page.terms.get(term) ?? 0;
      if (!tf) continue;
      const weight = idf.get(term)!;
      matchedWeight += weight;
      score += weight * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * page.length / average));
    }
    const named = page.names.some(name => name.length >= 2 && needle.includes(name.normalize("NFKC").toLowerCase()));
    if (!named && (!matchedWeight || matchedWeight < budget * 0.18)) score = 0;
    if (named) score += 7;
    return { page, score };
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score || a.page.path.localeCompare(b.page.path));

  // Each edge contributes at most once per seed. Restrict propagation to one hop and cap hub fanout.
  const graph = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    let neighbors = graph.get(a);
    if (!neighbors) graph.set(a, neighbors = new Set());
    neighbors.add(b);
  };
  for (const [from, to] of Object.entries(app.metadataCache.resolvedLinks ?? {})) {
    if (!pages.has(from)) continue;
    for (const path of Object.keys(to)) {
      if (path !== from && pages.has(path)) { connect(from, path); connect(path, from); }
    }
  }
  const scores = new Map(scored.map(({ page, score }) => [page.path, score]));
  for (const seed of scored.slice(0, 4)) {
    const paths = [...(graph.get(seed.page.path) ?? [])].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || a.localeCompare(b));
    for (const adjacent of paths.slice(0, 4)) scores.set(adjacent, (scores.get(adjacent) ?? 0) + seed.score * 0.32);
  }
  const paths = [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)! || a.localeCompare(b)).slice(0, 24);
  return { pages, paths, terms, idf };
}

export function bestPassage(page: WikiPage, search: LocalSearchResult): string {
  let best = page.passages[0], high = -1;
  for (const passage of page.passages) {
    let score = 0;
    for (const term of search.terms) if (passage.terms.has(term)) score += search.idf.get(term) ?? 0;
    if (score > high) { high = score; best = passage; }
  }
  return best.text;
}
