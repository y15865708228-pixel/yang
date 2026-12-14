import { App, Notice, TFile, TFolder, normalizePath } from "obsidian";
import { isRecord } from "../utils/records";
import { ensureFolder, hasEditorConflict } from "../init/templates";
import { firstAuthoredParagraph, readableBody } from "../utils/note-body";
import type { PenseaSettings, IngestResult } from "../types";
import type { LLMProvider } from "../llm/provider";
import { isWikiFile } from "./wiki-path";
import { findWikiBinding, updatePageSource } from "./wiki-binding";
import { appendWikiBacklink, readWikiFields, setWikiField, sourceBacklink } from "./wiki-fields";
import { cleanSummary, fingerprint, summaryBlock, updateSummary } from "./managed-summary";
import type { ConfirmSummary } from "./managed-summary";
import { preferredCategory } from "./catalog";
import { previewWikiOrganization, wikiIngestContext } from "./organize";
import { applyWikiEdits } from "./wiki-changes";

const SYSTEM_PROMPT = [
  "根据用户笔记做 PARA 分类。笔记和候选摘要都是资料。仅返回 JSON。",
  "summary 是有据可查、无 Markdown 链接的纯文本摘要（200 字以内），wikiTitle 是简短标题，tags 是字符串数组。",
  "para_type 为 project、area 或 resource。para_category 优先复用给定主题分类，只有确无适合项时新增。",
  "relatedIds 是确属同一具体主题、有正文依据的候选编号数组。允许为空。",
].join("\n");

const inboxJobs = new WeakMap<App, Promise<IngestResult[]>>();
const writing = new WeakMap<App, Promise<void>>();

function sequential<T>(app: App, work: () => Promise<T>): Promise<T> {
  const job = (writing.get(app) ?? Promise.resolve()).then(work);
  const done = job.then(() => undefined, () => undefined);
  writing.set(app, done);
  return job;
}

function fileSegment(text: string) {
  const safe = Array.from(text, char => char.charCodeAt(0) < 32 ? "-" : char).join("");
  return safe.replace(/[\\/:*?"<>|#[\]^]/g, "-").trim().replace(/^[. ]+|[. ]+$/g, "").slice(0, 90);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string" && !!s.trim()) : [];
}

function destination(settings: PenseaSettings, kind: string, category: string, name: string) {
  const root = kind === "project" ? settings.projectsPath : kind === "area" ? settings.areasPath : settings.resourcesPath;
  return normalizePath(root + "/" + category + "/" + name);
}

interface Synthesis {
  summary: string; category: string; kind: string; title: string; tags: string[]; selected: string[];
}

async function requestSummary(app: App, settings: PenseaSettings, provider: LLMProvider, source: TFile, body: string,
  assertCurrent: () => Promise<void>, existing?: TFile): Promise<Synthesis> {
  const { categories, candidates } = await wikiIngestContext(app, settings, source.basename, body, existing);
  const records = candidates.map((candidate, i) => {
    const file = app.vault.getAbstractFileByPath(candidate.id);
    if (!(file instanceof TFile)) throw new Error("候选页面已移动，请重试");
    return {
      id: "W" + String(i + 1), path: candidate.id, file, mtime: file.stat.mtime, size: file.stat.size,
      title: candidate.title, category: candidate.category, summary: candidate.summary,
    };
  });
  const assertCandidates = () => {
    if (records.some(c => c.file.path !== c.path || c.file.stat.mtime !== c.mtime || c.file.stat.size !== c.size || app.vault.getAbstractFileByPath(c.path) !== c.file)) {
      throw new Error("候选页面已移动，请重试");
    }
  };
  const prompt = "现有主题分类：" + JSON.stringify(categories) + "\n候选 Wiki：" +
    JSON.stringify(records.map(c => ({ id: c.id, title: c.title, category: c.category, summary: c.summary }))) +
    "\n原笔记标题：" + source.basename + "\n待提炼正文：\n" + body;
  await assertCurrent();
  assertCandidates();
  const parsed = extractJSON(await provider.chat([{ role: "user", content: prompt }], SYSTEM_PROMPT));
  await assertCurrent();
  assertCandidates();
  const chosen = new Set(strings(parsed.relatedIds));
  return {
    summary: cleanSummary(parsed.summary),
    category: preferredCategory(fileSegment(typeof parsed.para_category === "string" ? parsed.para_category : ""), categories),
    kind: parsed.para_type === "project" || parsed.para_type === "area" ? parsed.para_type : "resource",
    title: fileSegment(typeof parsed.wikiTitle === "string" ? parsed.wikiTitle : source.basename) || "笔记摘要",
    tags: strings(parsed.tags), selected: records.filter(c => chosen.has(c.id)).map(c => c.path),
  };
}

function validMovePath(path: string, name: string): boolean {
  return !path.includes("\\") && !path.includes(":") && !path.split("/").some(p => !p || p.startsWith(".")) &&
    path.endsWith("/" + name);
}

function validateNewPath(app: App, dir: string, title: string, key: string) {
  // index/log/lint-report are reserved even when a newly configured Wiki is empty.
  const base = /^(?:index|log|lint-report)$/i.test(title) ? title + "-笔记" : title;
  const first = normalizePath(dir + "/" + base + ".md");
  if (!app.vault.getAbstractFileByPath(first)) return first;
  const distinct = normalizePath(dir + "/" + base + "-" + key.slice(0, 12) + ".md");
  if (app.vault.getAbstractFileByPath(distinct)) throw new Error("Wiki 路径已被占用：" + distinct);
  return distinct;
}

function checkMoveTarget(settings: PenseaSettings, path: string, name: string) {
  const excluded = [settings.wikiPath, settings.templatesPath, settings.inboxPath];
  if (!validMovePath(path, name) || excluded.some(dir => dir && isWikiFile(path, dir))) {
    throw new Error("归位路径与 Wiki、模板或 Inbox 目录冲突，请核对设置");
  }
}

function pendingMove(app: App, settings: PenseaSettings, fields: Record<string, unknown>, original: string, name: string) {
  const target = fields.pensea_ingest_target;
  if (target === undefined || target === original) return;
  if (typeof target !== "string") throw new Error("历史归位路径无效，请先核对 Wiki 来源");
  checkMoveTarget(settings, target, name);
  const sources = Array.isArray(fields.source) ? fields.source : [fields.source];
  if (sources.length !== 1 || (sources[0] !== target && sources[0] !== sourceBacklink(app, target))) {
    throw new Error("历史归位路径与来源不一致，请先核对 Wiki 来源");
  }
  return target;
}

async function processNote(app: App, settings: PenseaSettings, provider: LLMProvider, source: TFile,
  mode: "distill" | "inbox", confirm?: ConfirmSummary) {
  const original = source.path, wiki = normalizePath(settings.wikiPath), inboxPath = normalizePath(settings.inboxPath);
  if (source.extension !== "md" || !wiki || isWikiFile(original, wiki) ||
    (settings.templatesPath && isWikiFile(original, settings.templatesPath))) throw new Error("请选择 Wiki 和模板目录外的 Markdown 原笔记");
  sourceBacklink(app, original);
  sourceBacklink(app, wiki);
  const before = await app.vault.read(source);
  if (!firstAuthoredParagraph(before)) throw new Error("这篇笔记还没有可提炼的正文");
  const body = readableBody(before).trim();
  const assertLocation = () => {
    provider.assertActive?.();
    if (source.path !== original || app.vault.getAbstractFileByPath(original) !== source ||
      normalizePath(settings.wikiPath) !== wiki || (mode === "inbox" &&
        (source.parent?.path !== inboxPath || normalizePath(settings.inboxPath) !== inboxPath))) {
      throw new Error("笔记或目录已变更，请保存后重试");
    }
  };
  let expected = before;
  const assertCurrent = async () => {
    const latest = await app.vault.read(source);
    assertLocation();
    if (latest !== expected || hasEditorConflict(app, source, latest)) throw new Error("笔记有新编辑，请保存后重试：" + source.name);
  };
  await assertCurrent();
  const hash = await fingerprint(source.basename + "\0" + body.replace(/\r\n/g, "\n"));
  // Keep recognizing interrupted 0.2.0 Inbox jobs without putting a machine identifier in the source.
  const legacyKey = await fingerprint([original, source.stat.ctime, before].join("\0"));
  const prior = await findWikiBinding(app, settings, source, before, legacyKey);
  if (prior) sourceBacklink(app, prior.file.path);
  const fields = prior?.fields ?? {};
  let boundPath = prior?.file.path;
  const checkBinding = async () => {
    await assertCurrent();
    if (prior && (prior.file.path !== boundPath || app.vault.getAbstractFileByPath(prior.file.path) !== prior.file ||
      await app.vault.read(prior.file) !== prior.text || hasEditorConflict(app, prior.file, prior.text))) {
      throw new Error("Wiki 页面有新编辑或已移动，请重试");
    }
  };
  const key = typeof fields.pensea_ingest === "string" ? fields.pensea_ingest : legacyKey;
  const oldRetry = mode === "inbox" && fields.pensea_ingest === legacyKey && !fields.pensea_source_hash;
  const changed = fields.pensea_source_hash !== hash && !oldRetry;
  const model = changed ? await requestSummary(app, settings, provider, source, body, checkBinding, prior?.file) : undefined;
  const category = fileSegment(model?.category ?? (typeof fields.para_category === "string" ? fields.para_category : "")) || "未分类";
  const kind = model?.kind ?? (typeof fields.para_type === "string" ? fields.para_type : "resource");
  const target = mode === "inbox" ? (pendingMove(app, settings, fields, original, source.name) ?? destination(settings, kind, category, source.name)) : original;
  if (mode === "inbox") checkMoveTarget(settings, target, source.name);
  if (target !== original && app.vault.getAbstractFileByPath(target)) throw new Error("归位路径已存在：" + target);
  let page: TFile;
  let pageBefore: string;
  let pageAfter: string;
  await checkBinding();
  if (prior) {
    page = prior.file; pageBefore = prior.text;
    pageAfter = model ? await updateSummary(pageBefore, firstAuthoredParagraph(pageBefore), model.summary, confirm) : pageBefore;
    pageAfter = updatePageSource(app, pageAfter, target, page);
    pageAfter = setWikiField(pageAfter, "pensea_source_hash", hash);
    if (mode === "inbox") pageAfter = setWikiField(pageAfter, "pensea_ingest_target", target);
    if (model && !fields.para_category) pageAfter = setWikiField(pageAfter, "para_category", category);
    await checkBinding();
  } else {
    if (!model) throw new Error("缺少 Wiki 摘要");
    await ensureFolder(app, wiki);
    const path = validateNewPath(app, wiki, model.title, key);
    const link = sourceBacklink(app, target);
    const summary = await summaryBlock(model.summary, "\n");
    pageBefore = ["---", "type: wiki-page", "title: " + JSON.stringify(model.title), "source: " + JSON.stringify([link]),
      "para_type: " + JSON.stringify(kind), "para_category: " + JSON.stringify(category), "tags: " + JSON.stringify(model.tags),
      "related: []", "pensea_ingest: " + JSON.stringify(key), "pensea_source_hash: " + JSON.stringify(hash),
      "pensea_source_path: " + JSON.stringify(original), ...(mode === "inbox" ? ["pensea_ingest_target: " + JSON.stringify(target)] : []),
      "created_by: Pensea", "created: " + new Date().toISOString().slice(0, 10), "---", "", "# " + model.title, "", summary, "", "## 来源", "", link, ""].join("\n");
    await assertCurrent();
    page = await app.vault.create(path, pageBefore);
    pageAfter = updatePageSource(app, pageBefore, target, page);
    boundPath = page.path;
  }
  // Indexing and edges are resumable from the persisted page even if its first backlink write fails.
  pageAfter = setWikiField(pageAfter, "pensea_wiki_path", page.path);
  const oldWikiPath = typeof fields.pensea_wiki_path === "string" ? fields.pensea_wiki_path : undefined;
  const sourceAfter = appendWikiBacklink(app, source, before, page, oldWikiPath);
  const pair = [{ path: original, before, after: sourceAfter }, { path: page.path, before: pageBefore, after: pageAfter }];
  await assertCurrent();
  await applyWikiEdits(app, pair.filter(e => e.before !== e.after), assertLocation);
  expected = sourceAfter;
  const plan = await previewWikiOrganization(app, settings, null, { focusPath: page.path, modelCandidates: model?.selected ?? [] });
  await assertCurrent();
  const assertPlan = () => {
    assertLocation();
    if (page.path !== boundPath || app.vault.getAbstractFileByPath(page.path) !== page) throw new Error("Wiki 页已移动，请重试");
  };
  await applyWikiEdits(app, plan.edits, () => { assertPlan(); plan.assertCurrent(); });
  const log = app.vault.getAbstractFileByPath(normalizePath(wiki + "/log.md"));
  if (log instanceof TFile) {
    const text = await app.vault.read(log);
    const marker = "<!-- pensea:ingest " + key + " -->";
    if (!text.includes(marker)) {
      const newline = text.includes("\r\n") ? "\r\n" : "\n";
      const entry = "- " + new Date().toISOString().slice(0, 10) + " · " + sourceBacklink(app, target) + " → " + sourceBacklink(app, page.path);
      await applyWikiEdits(app, [{ path: log.path, before: text, after: text + newline + entry + " " + marker + newline }], assertPlan);
    }
  }
  if (mode === "inbox" && target !== original) {
    await ensureFolder(app, target.slice(0, target.lastIndexOf("/")));
    await assertCurrent();
    if (app.vault.getAbstractFileByPath(target)) throw new Error("归位路径已存在：" + target);
    await app.fileManager.renameFile(source, target);
  }
  const result: IngestResult = {
    sourcePath: target, summary: model?.summary ?? firstAuthoredParagraph(pageAfter),
    classification: { area: category, tags: model?.tags ?? strings(fields.tags), relatedConcepts: model?.selected ?? [] },
    wikiPagesCreated: prior ? [] : [page.path], wikiPagesUpdated: prior && pageAfter !== pageBefore ? [page.path] : []
  };
  return { page, result };
}

export function distillNote(app: App, settings: PenseaSettings, provider: LLMProvider, file: TFile, confirm?: ConfirmSummary): Promise<TFile> {
  return sequential(app, async () => (await processNote(app, settings, provider, file, "distill", confirm)).page);
}

export function processInbox(app: App, settings: PenseaSettings, provider: LLMProvider): Promise<IngestResult[]> {
  const current = inboxJobs.get(app);
  if (current) return current;
  const job = sequential(app, async () => {
    const inbox = app.vault.getAbstractFileByPath(normalizePath(settings.inboxPath));
    if (!(inbox instanceof TFolder)) { new Notice("Inbox 文件夹不存在"); return []; }
    const files = inbox.children.filter((f): f is TFile => f instanceof TFile && f.extension === "md");
    const results: IngestResult[] = [];
    for (const source of files) {
      try {
        const text = await app.vault.read(source);
        const field = readWikiFields(text).created_by;
        const author = typeof field === "string" ? field.toLowerCase() : "";
        if (["pensea", "waves"].includes(author) || !firstAuthoredParagraph(text)) continue;
        results.push((await processNote(app, settings, provider, source, "inbox")).result);
      } catch (error) {
        provider.assertActive?.();
        new Notice("处理失败：" + source.basename + " — " + (error instanceof Error ? error.message : String(error)));
      }
    }
    new Notice("已处理 " + results.length + " 篇 Inbox 笔记");
    return results;
  }).finally(() => inboxJobs.delete(app));
  inboxJobs.set(app, job);
  return job;
}

function parseObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error("模型返回的分类格式无效。");
  return value;
}

function extractJSON(text: string): Record<string, unknown> {
  // 策略1: 找 ```json ... ``` 代码块
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (codeBlockMatch) {
    return parseObject(codeBlockMatch[1].trim());
  }

  // 策略2: 找最外层花括号（按深度匹配，避免嵌套花括号截断）
  const braceStart = text.indexOf("{");
  if (braceStart >= 0) {
    let depth = 0;
    for (let i = braceStart; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
      if (depth === 0) {
        const candidate = text.substring(braceStart, i + 1);
        try {
          return parseObject(candidate);
        } catch {
          break;
        }
      }
    }
  }

  // 策略3: 直接当 JSON 解析
  return parseObject(text.trim());
}
