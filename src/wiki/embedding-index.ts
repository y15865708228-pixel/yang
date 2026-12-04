import { App, Notice, TFile } from "obsidian";
import type { PenseaSettings, PenseaPlugin } from "../types";
import { embeddingServiceIdentity, type LLMProvider } from "../llm/provider";
import { isWikiContentPage, WikiReadBatch } from "./wiki-path";

interface Entry {
  vector: number[];
  title: string;
  mtime: number;
  contentHash: string;
  inputHash: string;
}
type Index = Record<string, Entry>;
interface Meta { version: number; space: string; dimension: number }
const pending = new WeakMap<PenseaPlugin, Promise<unknown>>();
const revisions = new WeakMap<PenseaPlugin, number>();

export function invalidateEmbeddingWork(plugin: PenseaPlugin) {
  revisions.set(plugin, (revisions.get(plugin) ?? 0) + 1);
}

function space(settings: PenseaSettings): string {
  return JSON.stringify([settings.wikiPath, settings.templatesPath, embeddingServiceIdentity(settings.llm), "visible-prefix-800"]);
}

function valid(vector: unknown, dimension: number): vector is number[] {
  return dimension > 0 && Array.isArray(vector) && vector.length === dimension && vector.every(Number.isFinite)
    && vector.some(x => x !== 0);
}

export function cosineSimilarity(a: number[], b: number[]) {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]; normA += a[i] ** 2; normB += b[i] ** 2;
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

interface Page {
  file: TFile;
  path: string;
  text: string;
  title: string;
  mtime: number;
  contentHash: string;
  inputHash: string;
}

async function snapshot(app: App, source: WikiReadBatch, file: TFile): Promise<Page> {
  const path = file.path;
  const mtime = file.stat.mtime;
  const content = await source.read(file);
  const text = content.slice(0, 800).trim() || file.basename;
  const title = String(app.metadataCache.getFileCache(file)?.frontmatter?.title || file.basename);
  const inputHash = await digest(text);
  return { file, path, mtime, title, text, inputHash, contentHash: text === content ? inputHash : await digest(content) };
}

function synchronize(app: App, settings: PenseaSettings, provider: LLMProvider, plugin: PenseaPlugin,
                     rebuild: boolean, dirtyPaths?: ReadonlySet<string>): Promise<number> {
  const signature = space(settings);
  const revision = revisions.get(plugin);
  const assertConfig = () => {
    if (space(plugin.settings) !== signature || revisions.get(plugin) !== revision) {
      throw new Error("Wiki 目录已更改或向量配置已变化，请重试");
    }
  };
  const previous = pending.get(plugin) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(async () => {
    assertConfig();
    const source = new WikiReadBatch(app, settings);
    const data = await plugin.readPluginData();
    const storedMeta = data?.embeddingIndexMeta as Meta | undefined;
    const compatible = storedMeta?.version === 2 && storedMeta.space === signature;
    const old = (compatible && data?.embeddingIndex || {}) as Index;
    let dimension = compatible && !rebuild ? storedMeta.dimension : 0;
    const files = app.vault.getMarkdownFiles().filter(f => isWikiContentPage(f.path, settings.wikiPath, settings.templatesPath));
    const index = Object.create(null) as Index;
    const checked: Page[] = [], changed: Page[] = [];
    let needsSave = !compatible || rebuild || files.length !== Object.keys(old).length;
    for (const file of files) {
      const entry = old[file.path];
      const usable = !rebuild && entry && valid(entry.vector, dimension);
      if (usable && dirtyPaths && !dirtyPaths.has(file.path) && entry.mtime === file.stat.mtime) {
        index[file.path] = entry;
        continue;
      }
      const page = await snapshot(app, source, file);
      checked.push(page);
      if (usable && entry.inputHash === page.inputHash) {
        const {file: _file, path: _path, text: _text, ...info} = page;
        index[page.path] = { ...info, vector: entry.vector };
        if (entry.mtime !== page.mtime || entry.contentHash !== page.contentHash || entry.title !== page.title) needsSave = true;
      } else {
        changed.push(page);
        needsSave = true;
      }
    }
    if (!needsSave) return 0;

    const assertFresh = async (pages: Page[]) => {
      assertConfig();
      source.assertCurrent();
      for (const page of pages) {
        if (page.file.stat.mtime !== page.mtime || (await snapshot(app, source, page.file)).contentHash !== page.contentHash) {
          throw new Error("Wiki 正文已变化，请更新索引");
        }
      }
      source.assertCurrent();
      assertConfig();
    };

    for (let start = 0; start < changed.length; start += 10) {
      const batch = changed.slice(start, start + 10);
      await assertFresh(batch);
      const vectors = await provider.embed(batch.map(page => page.text), "document", () => { assertConfig(); source.assertCurrent(); });
      assertConfig();
      source.assertCurrent();
      if (vectors.length !== batch.length) throw new Error("向量服务返回的条数与请求不符");
      dimension ||= vectors[0]?.length ?? 0;
      for (const [i,page] of batch.entries()) {
        if (!valid(vectors[i], dimension)) throw new Error("向量无效或维度已变化，请重建索引");
        index[page.path] = {
          title: page.title, mtime: page.mtime, contentHash: page.contentHash,
          inputHash: page.inputHash, vector: vectors[i],
        };
      }
    }
    await plugin.updatePluginData(async current => {
      await assertFresh(checked);
      current.embeddingIndex = index;
      current.embeddingIndexMeta = { version: 2, space: signature, dimension: files.length ? dimension : 0 };
    });
    return changed.length;
  });
  pending.set(plugin, task);
  return task;
}

export async function buildEmbeddingIndex(app: App, settings: PenseaSettings, provider: LLMProvider, plugin: PenseaPlugin) {
  const count = await synchronize(app, settings, provider, plugin, true);
  new Notice(`Wiki 向量索引已重建，共 ${count} 页`);
  return count;
}

export function updateEmbeddingIndex(app: App, settings: PenseaSettings, provider: LLMProvider, plugin: PenseaPlugin,
                                     dirtyPaths?: ReadonlySet<string>) {
  return synchronize(app, settings, provider, plugin, false, dirtyPaths);
}

export async function semanticSearch(query: string, provider: LLMProvider, plugin: PenseaPlugin, topK = 8, beforeSend?: () => void) {
  const signature = space(plugin.settings);
  const revision = revisions.get(plugin);
  const data = await plugin.readPluginData();
  const meta = data?.embeddingIndexMeta as Meta | undefined;
  if (meta?.version !== 2 || meta.space !== signature) return [];
  const index = (data?.embeddingIndex ?? {}) as Index;
  const entries = Object.entries(index).filter(([path, entry]) =>
    isWikiContentPage(path, plugin.settings.wikiPath, plugin.settings.templatesPath) && entry && valid(entry.vector, meta.dimension));
  if (!entries.length) return [];
  const check = () => {
    beforeSend?.();
    if (signature !== space(plugin.settings) || revisions.get(plugin) !== revision) throw new Error("向量配置已变化");
  };
  check();
  const [vector] = await provider.embed([query], "query", check);
  if (signature !== space(plugin.settings) || revisions.get(plugin) !== revision) return [];
  if (!valid(vector, meta.dimension)) throw new Error("查询向量维度与索引不符");
  return entries.map(([path, entry]) => ({ path, title: entry.title, score: cosineSimilarity(entry.vector, vector) }))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, topK);
}
