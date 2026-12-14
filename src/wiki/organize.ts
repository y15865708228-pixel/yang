import { App, TFile, normalizePath } from "obsidian";
import { isGenericName } from "../editor/auto-title";
import { relationValues } from "../init/note-properties";
import type { LLMProvider } from "../llm/provider";
import type { PenseaSettings } from "../types";
import { isRecord } from "../utils/records";
import { buildCatalog, textHash } from "./catalog";
import { addRelations, canAddRelation, intersection, makeTopicPage, topicPairs, words } from "./relations";
import type { Pair, TopicPage } from "./relations";
import { matchedSource, syncSourceLinks } from "./wiki-binding";
import { appendWikiBacklink, isBacklinkPath, readWikiFields, setWikiField, sourceBacklink, wikiFieldTarget } from "./wiki-fields";
import { isWikiContentPage, isWikiFile } from "./wiki-path";

export interface WikiOrganizationPlan {
  wikiPath: string;
  edits: { path: string; before: string | null; after: string }[];
  categories: number;
  relations: number;
  repairedSources: number;
  restoredSources: number;
  unresolvedSources: number;
  details: string[];
  assertCurrent(): void;
}
interface SinglePage { focusPath: string; modelCandidates?: string[] }
type State = { file: TFile; path: string; mtime: number; size: number };

function inputState(file: TFile): State {
  return { file, path: file.path, mtime: file.stat.mtime, size: file.stat.size };
}

function verified(app: App, item: State): void {
  if (app.vault.getAbstractFileByPath(item.path) !== item.file || item.file.path !== item.path ||
    item.file.stat.mtime !== item.mtime || item.file.stat.size !== item.size) throw new Error("笔记已变化，请重新预览。");
}

async function scan(app: App, settings: PenseaSettings, errors: string[], states: State[]) {
  const files = app.vault.getMarkdownFiles();
  const pages: TopicPage[] = [];
  for (const file of files) {
    if (!isWikiContentPage(file.path, settings.wikiPath, settings.templatesPath)) continue;
    const state = inputState(file);
    const note = await app.vault.read(file);
    verified(app, state); states.push(state);
    try { pages.push(makeTopicPage(file, note, isBacklinkPath(file.path) ? sourceBacklink(app, file.path) : "")); }
    catch { errors.push("内容页属性或路径需核对 · " + file.path); }
  }
  return { files, pages };
}

export async function wikiIngestContext(app: App, settings: PenseaSettings, title: string, body: string, exclude?: TFile) {
  const states: State[] = [];
  const { pages } = await scan(app, settings, [], states);
  const query = words(title + " " + body.slice(0, 2400));
  const titleTerms = words(title);
  const candidates = pages.filter(p => p.link && p.file !== exclude).map(p => ({
    p, score:
      intersection(p.labels, titleTerms).length * 4 +
      intersection(p.evidence, query).length / Math.sqrt(Math.max(1, p.evidence.size))
  })).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.p.file.path.localeCompare(b.p.file.path)).slice(0, 8);
  for (const state of states) verified(app, state);
  return {
    categories: [...new Set(pages.map(p => p.category).filter(Boolean))].sort(),
    candidates: candidates.map(({ p }) => ({ id: p.file.path, title: p.title, category: p.category, summary: p.summary.slice(0, 240) }))
  };
}

function originOf(page: TopicPage) {
  const field: unknown = page.fields.source;
  const single: unknown = Array.isArray(field) && field.length === 1 ? field[0] : field;
  if (typeof single !== "string" || !single.trim()) return null;
  const raw = single.trim(), wikilink = /^\[\[([^|\]]+)(?:\|[^\]]+)?\]\]$/.exec(raw);
  const ref = wikilink?.[1] ?? raw;
  if (/^(?:[a-z][a-z0-9+.-]*:|\[|\/|\.\.)/i.test(ref) || ref.includes("\\") || ref.split("/").some(s => s === ".." || s === ".")) return null;
  return { ref, path: normalizePath(ref.replace(/\.md$/i, "") + ".md"), raw };
}

interface PendingText { before: string | null; after: string }
async function planSources(app: App, settings: PenseaSettings, pages: TopicPage[], files: TFile[], texts: Map<string, PendingText>, states: State[], plan: WikiOrganizationPlan) {
  const eligible = files.filter(f => !isWikiFile(f.path, settings.wikiPath) && !(settings.templatesPath && isWikiFile(f.path, settings.templatesPath)));
  const lookup = new Map<string, TFile[]>();
  // If the original was renamed, its wiki property can still disambiguate a reused path.
  const owners = new Map<TFile, Set<TFile>>();
  for (const file of eligible) {
    const wiki: unknown = app.metadataCache.getFileCache?.(file)?.frontmatter?.wiki;
    for (const value of Array.isArray(wiki) ? wiki : [wiki]) {
      if (typeof value !== "string") continue;
      const target = wikiFieldTarget(app, value, file.path);
      if (!target) continue;
      const notes = owners.get(target) ?? new Set<TFile>();
      notes.add(file);
      owners.set(target, notes);
    }
    const key = file.basename.normalize("NFKC").toLowerCase();
    const bucket = lookup.get(key) ?? []; bucket.push(file); lookup.set(key, bucket);
  }
  const proposals = pages.flatMap(page => {
    const orig = originOf(page);
    if (!orig) return [];
    if (!page.link) {
      plan.details.push("路径含双链保留字符 · " + page.file.path);
      plan.unresolvedSources++;
      return [];
    }
    const name = (orig.path.split("/").pop() ?? "").slice(0, -3).normalize("NFKC").trim();
    // A new Untitled note can reuse an old Inbox path exactly.
    if (isGenericName(name)) {
      plan.unresolvedSources++; plan.details.push("泛用文件名，来源待核对 · " + page.title);
      return [];
    }
    const direct = orig.raw.startsWith("[[") ? wikiFieldTarget(app, orig.raw, page.file.path) : app.vault.getAbstractFileByPath(orig.path);
    const list = lookup.get(name.toLowerCase());
    const exists = direct instanceof TFile && eligible.includes(direct);
    // A broken or external link written by a user never enters the automatic repair queue.
    const oldInbox = !exists && !orig.raw.startsWith("[[") && [settings.inboxPath, "0-Inbox"].some(folder => folder && orig.path.startsWith(normalizePath(folder) + "/")) &&
      typeof page.fields.created_by === "string" && ["waves", "pensea"].includes(page.fields.created_by.toLowerCase());
    if (!exists && (!oldInbox || list?.length !== 1)) {
      plan.unresolvedSources++; plan.details.push("来源待核对 · " + page.title);
      return [];
    }
    const file = exists ? direct : list?.[0];
    return file ? [{ page, orig, file, exists }] : [];
  });
  const claims = new Map<string, number>();
  for (const item of proposals) claims.set(item.file.path, (claims.get(item.file.path) ?? 0) + 1);
  for (const { page, file, orig, exists } of proposals) {
    if ((claims.get(file.path) ?? 0) > 1) { plan.unresolvedSources++; plan.details.push("同一原文有多个候选 Wiki · " + page.title); continue; }
    const linked = owners.get(page.file);
    if (linked && (linked.size > 1 || !linked.has(file))) {
      plan.unresolvedSources++; plan.details.push("其他原文已指向此 Wiki · " + page.title); continue;
    }
    const state = inputState(file);
    const before = await app.vault.read(file); verified(app, state); states.push(state);
    const entry = texts.get(page.file.path);
    let next = entry?.after ?? page.original;
    try {
      const reciprocal = orig.raw.startsWith("[[") && relationValues(readWikiFields(before).wiki)
        .some(value => wikiFieldTarget(app, value, file.path) === page.file);
      if (!reciprocal && !matchedSource(page, before)) {
        plan.unresolvedSources++; plan.details.push("仅同名，正文依据不足 · " + page.title); continue;
      }
      const link = sourceBacklink(app, file.path);
      if (!orig.raw.startsWith("[[")) next = setWikiField(next, "source", [link]);
      const previous = new Set([orig.raw]);
      // A previous run may already have corrected the property but left the old body link.
      for (const folder of [settings.inboxPath, "0-Inbox"]) {
        if (!folder) continue;
        const old = normalizePath(folder + "/" + file.basename + ".md");
        if (!app.vault.getAbstractFileByPath(old)) previous.add("[[" + old + "]]");
      }
      next = syncSourceLinks(app, page.file, next, previous, link);
      const back = appendWikiBacklink(app, file, before, page.file);
      if (back !== before || next !== (entry?.after ?? page.original)) {
        if (back !== before) texts.set(file.path, { before, after: back });
        if (next !== (entry?.after ?? page.original)) texts.set(page.file.path, { before: page.original, after: next });
        plan.repairedSources++;
        if (!exists) plan.restoredSources++;
        plan.details.push((exists ? "补齐来源链 · " : "修复旧来源 · ") + page.file.path + " ↔ " + file.path);
      }
      page.parent = file.parent?.name;
    } catch {
      plan.unresolvedSources++; plan.details.push("原文属性需核对 · " + file.path);
    }
  }
}

const reviewMark = /^<!-- pensea:topic-review ([a-f0-9]{64}) ([^\r\n ]+) -->(?=\r?$)/m;
function getGroups(encoded?: string): Map<string, string> {
  const groups = new Map<string, string>();
  if (!encoded) return groups;
  try {
    const obj: unknown = JSON.parse(decodeURIComponent(encoded));
    if (isRecord(obj)) for (const [from, to] of Object.entries(obj)) if (typeof to === "string") groups.set(from, to);
  } catch { return groups; }
  return groups;
}

async function reviewPairs(provider: LLMProvider, pairs: Pair[], categories: string[], assertFresh: () => void) {
  const approved = new Set<Pair>(), groups = new Map<string, string>();
  for (let off = 0; off < Math.max(1, pairs.length); off += 10) {
    const batch = pairs.slice(off, off + 10);
    const compact = (p: TopicPage) => ({ title: p.title, category: p.category, excerpt: p.summary.slice(0, 240) });
    const cards = batch.map((p, i) => ({ id: i + 1, left: compact(p.left), right: compact(p.right) }));
    assertFresh(); provider.assertActive?.();
    const answer = await provider.chat([{ role: "user", content: JSON.stringify({ pairs: cards, categories: off === 0 ? categories : [] }) }],
      "复核明确属于同一具体主题的笔记对。只根据所给摘录，泛标签或品牌不足。返回 JSON {pairs:[{id,a,b}],groups:[{from,to}]}。a、b 分别逐字摘录左右证据。仅将明显同义的分类合并到清单内已有的较通用名字。不确定留空。");
    assertFresh(); provider.assertActive?.();
    const value: unknown = JSON.parse(answer.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    if (!isRecord(value) || !Array.isArray(value.pairs)) throw new Error("无法解析 AI 关联复核");
    for (const item of value.pairs) {
      if (!isRecord(item) || typeof item.id !== "number" || !Number.isInteger(item.id)) continue;
      const pair = batch[item.id - 1];
      if (pair && typeof item.a === "string" && typeof item.b === "string" && item.a.trim().length >= 4 && item.b.trim().length >= 4 &&
        pair.left.summary.slice(0, 240).includes(item.a) && pair.right.summary.slice(0, 240).includes(item.b)) approved.add(pair);
    }
    if (off === 0 && Array.isArray(value.groups)) for (const item of value.groups) {
      if (isRecord(item) && typeof item.from === "string" && typeof item.to === "string" && item.from !== item.to &&
        categories.includes(item.from) && categories.includes(item.to)) groups.set(item.from, item.to);
    }
  }
  return { approved, groups };
}

export async function previewWikiOrganization(app: App, settings: PenseaSettings, provider?: LLMProvider | null, single?: SinglePage, checkPreview?: () => void): Promise<WikiOrganizationPlan> {
  const details: string[] = [], states: State[] = [];
  const folder = normalizePath(settings.wikiPath), templates = settings.templatesPath, inbox = settings.inboxPath;
  if (!folder.trim() || folder === "/") throw new Error("请先配置 Wiki 目录。");
  const { files, pages } = await scan(app, settings, details, states);
  const filePaths = new Set(files.map(f => f.path));
  const assertCurrent = () => {
    checkPreview?.();
    if (normalizePath(settings.wikiPath) !== folder || settings.templatesPath !== templates || settings.inboxPath !== inbox) throw new Error("目录设置已更改，请重新预览。");
    const current = app.vault.getMarkdownFiles();
    if (current.length !== filePaths.size || current.some(f => !filePaths.has(f.path))) throw new Error("库内文件有变化，请重新预览。");
    for (const state of states) verified(app, state);
  };
  const plan: WikiOrganizationPlan = { wikiPath: folder, edits: [], categories: 0, relations: 0, repairedSources: 0, restoredSources: 0, unresolvedSources: 0, details, assertCurrent };
  const texts = new Map<string, PendingText>();
  const indexPath = normalizePath(folder + "/index.md"), file = app.vault.getAbstractFileByPath(indexPath);
  if (file && !(file instanceof TFile)) throw new Error("Wiki 索引路径被文件夹占用。");
  if (file) states.push(inputState(file));
  const initial = file ? await app.vault.read(file) : null;
  let index = initial;
  const mark = reviewMark.exec(index ?? "");
  let groups = getGroups(mark?.[2]);
  if (!single) await planSources(app, settings, pages, files, texts, states, plan);

  const pairs = topicPairs(pages.filter(page => !!page.link), single?.focusPath);
  let active = pairs.filter(p => p.strong);
  if (single?.modelCandidates) active = pairs.filter(p => p.strong || single.modelCandidates?.includes(p.right.file.path));
  if (provider && !single && pages.length) {
    const fingerprint = await textHash(JSON.stringify(pages.map(p => [p.file.path, p.title, p.category, p.summary, [...p.labels]]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))));
    if (mark?.[1] !== fingerprint) {
      try {
        const review = await reviewPairs(provider, pairs, [...new Set(pages.map(p => p.category).filter(Boolean))], assertCurrent);
        active = pairs.filter(p => review.approved.has(p) || p.strong);
        groups = review.groups;
        const next = "<!-- pensea:topic-review " + fingerprint + " " + encodeURIComponent(JSON.stringify(Object.fromEntries(groups))) + " -->";
        if (mark && index !== null) index = index.slice(0, mark.index) + next + index.slice(mark.index + mark[0].length);
        else index = (index ?? "# Wiki 索引") + "\n\n" + next + "\n";
      } catch { provider.assertActive?.(); assertCurrent(); details.push("AI 复核未完成，本次仅使用本地高置信关联。"); }
    }
  }
  const added = new Map<string, TopicPage[]>();
  const sets = new Map<TopicPage, TopicPage>();
  function component(page: TopicPage): TopicPage {
    let root = page;
    while (sets.has(root)) root = sets.get(root)!;
    return root;
  }
  // Give every strongly evidenced member a way into its topic before adding extra links within it.
  const extra: Pair[] = [];
  for (const pair of active) {
    const a = component(pair.left), b = component(pair.right);
    if (a === b) extra.push(pair);
    else if (select(pair)) sets.set(b, a);
  }
  for (const pair of extra) select(pair);
  function select({ left, right }: Pair): boolean {
    if (!canAddRelation(app, left, right) || !canAddRelation(app, right, left)) return false;
    const l = added.get(left.file.path) ?? [], r = added.get(right.file.path) ?? [];
    function room(page: TopicPage, peer: TopicPage, selected: TopicPage[]) {
      const saved = page.fields.pensea_related_paths;
      const linked = new Set(Array.isArray(saved) ? saved.filter((v): v is string => typeof v === "string" && filePaths.has(v)) : []);
      for (const p of selected) linked.add(p.file.path);
      return linked.has(peer.file.path) || linked.size < 3;
    }
    if (!room(left, right, l) || !room(right, left, r)) return false;
    l.push(right); r.push(left); added.set(left.file.path, l); added.set(right.file.path, r);
    const already = (p: TopicPage, id: string) => Array.isArray(p.fields.pensea_related_paths) && p.fields.pensea_related_paths.includes(id);
    if (!already(left, right.file.path) || !already(right, left.file.path)) {
      plan.relations++; details.push("主题关联 · " + left.title + " ↔ " + right.title);
    }
    return true;
  }
  for (const page of pages) {
    const current = texts.get(page.file.path)?.after ?? page.original;
    const next = addRelations(app, page, current, added.get(page.file.path) ?? []);
    if (next !== current) texts.set(page.file.path, { before: page.original, after: next });
  }
  const catalog = await buildCatalog(index, pages, groups);
  plan.categories = catalog.categories; details.push(...catalog.pending);
  if (catalog.text !== initial) {
    details.unshift("更新主题目录 · " + catalog.categories + " 个分类，" + pages.length + " 篇内容页");
    texts.set(indexPath, { before: initial, after: catalog.text });
  }
  assertCurrent();
  plan.edits = [...texts].map(([path, { before, after }]) => ({ path, before, after }));
  return plan;
}
