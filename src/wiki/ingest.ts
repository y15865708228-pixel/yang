import { asRecord, isRecord } from "../utils/records";
import { App, Notice, parseYaml, TFile, TFolder, normalizePath } from "obsidian";
import type { PenseaSettings, IngestResult } from "../types";
import type { LLMProvider } from "../llm/provider";
import { ensureFolder, hasEditorConflict } from "../init/templates";
import { firstAuthoredParagraph, readableBody } from "../utils/note-body";
import { isWikiFile } from "./wiki-path";

const SYSTEM_PROMPT = [
  "根据笔记内容做 PARA 分类，返回 JSON。",
  "summary 是不超过200字的摘要，para_type 为 project、area 或 resource，para_category 是简短分类名。",
  "tags 和 relatedConcepts 为字符串数组，wikiTitle 是简短标题。不要返回代码围栏以外的说明。",
].join("\n");

type IngestPage = { file: TFile; target: string; category: string; summary: string; tags: string[]; concepts: string[] };
const running = new WeakMap<App, Promise<IngestResult[]>>();

export function processInbox(app: App, settings: PenseaSettings, provider: LLMProvider): Promise<IngestResult[]> {
  const current = running.get(app);
  if (current) return current;
  const job = processInboxFiles(app, settings, provider).finally(() => running.delete(app));
  running.set(app, job);
  return job;
}

function fileSegment(text: string) {
  const safe = Array.from(text, char => char.charCodeAt(0) < 32 ? "-" : char).join("");
  return safe.replace(/[\\/:*?"<>|#[\]^]/g, "-").trim().replace(/^[. ]+|[. ]+$/g, "").slice(0, 90);
}

function asStrings(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((v): v is string => typeof v === "string" && !!v.trim()) : [];
}

function linkedPath(path: string): string {
  return "[[" + path.replace(/\.md$/i, "") + "]]";
}

async function sourceId(path: string, ctime: number, content: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode([path, ctime, content].join("\0")));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function destination(settings: PenseaSettings, kind: string, category: string, name: string) {
  const root = kind === "project" ? settings.projectsPath : kind === "area" ? settings.areasPath : settings.resourcesPath;
  return normalizePath(root + "/" + category + "/" + name);
}

// If a previous run stopped before moving its source, finish the saved classification.
async function previousPage(app: App, wiki: string, key: string, sourceName: string): Promise<IngestPage | undefined> {
  for (const file of app.vault.getMarkdownFiles()) {
    if (!isWikiFile(file.path, wiki)) continue;
    const cached = app.metadataCache.getFileCache(file)?.frontmatter;
    if (cached && cached.pensea_ingest !== key) continue;
    const text = await app.vault.cachedRead(file);
    const raw = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!raw || !raw[1].includes(key)) continue;
    const fm = asRecord(parseYaml(raw[1]));
    if (fm?.pensea_ingest !== key) continue;
    const category = fileSegment(typeof fm.para_category === "string" ? fm.para_category : "");
    if (!category) throw new Error("已生成的 Wiki 页缺少归位分类，请检查其属性。");
    const target = fm.pensea_ingest_target;
    if (typeof target !== "string" || target.split("/").some(part => !part || part.startsWith(".") || /[\\:]/.test(part)) ||
        target.split("/").pop() !== sourceName || !asStrings(fm.source).includes(linkedPath(target))) {
      throw new Error("已有 Wiki 页的来源或归位路径已更改，请核对 " + file.path);
    }
    return { file, target, category, summary: firstAuthoredParagraph(text),
      tags: asStrings(fm.tags), concepts: asStrings(fm.related) };
  }
}

async function appendOnce(app: App, path: string, marker: string, entry: string) {
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return;
  await app.vault.process(file, text => {
    if (hasEditorConflict(app, file, text)) throw new Error("请先保存 " + file.name + " 的手写内容。");
    return text.includes(marker) ? text : text + "\n" + entry + " " + marker + "\n";
  });
}

function isPendingInboxNote(app: App, file: TFile, content: string): boolean {
  const author = String(app.metadataCache.getFileCache(file)?.frontmatter?.created_by ?? "").toLowerCase();
  return author !== "pensea" && author !== "waves" && !!firstAuthoredParagraph(content);
}

async function processInboxFiles(app: App, settings: PenseaSettings, provider: LLMProvider): Promise<IngestResult[]> {
  const result: IngestResult[] = [];
  const inbox = app.vault.getAbstractFileByPath(normalizePath(settings.inboxPath));
  if (!(inbox instanceof TFolder)) { new Notice("Inbox 文件夹不存在"); return result; }
  const files = inbox.children.filter((f): f is TFile => f instanceof TFile && f.extension === "md");
  if (!files.length) { new Notice("Inbox 为空，没有需要处理的文件"); return result; }
  const wiki = normalizePath(settings.wikiPath);
  for (const file of files) {
    try {
      const original = file.path;
      const content = await app.vault.read(file);
      if (!isPendingInboxNote(app, file, content)) continue;
      const assertIdentity = () => {
        provider.assertActive?.();
        if (file.parent !== inbox || app.vault.getAbstractFileByPath(original) !== file ||
            normalizePath(settings.wikiPath) !== wiki || normalizePath(settings.inboxPath) !== inbox.path ||
            hasEditorConflict(app, file, content)) {
          throw new Error("笔记或目录已变更，请保存后重试。");
        }
      };
      const assertCurrent = async () => {
        const latest = await app.vault.read(file);
        assertIdentity();
        if (latest !== content) throw new Error("笔记内容已修改，请重试。");
      };
      const key = await sourceId(original, file.stat.ctime, content);
      let page = await previousPage(app, wiki, key, file.name);
      const created = !page;
      if (!page) {
        await assertCurrent();
        assertIdentity();
        const reply = await provider.chat([{ role: "user", content: "请分析以下笔记内容：\n\n" + readableBody(content) }], SYSTEM_PROMPT);
        const parsed = extractJSON(reply);
        const category = fileSegment(typeof parsed.para_category === "string" ? parsed.para_category : "") || "未分类";
        const kind = parsed.para_type === "project" || parsed.para_type === "area" ? parsed.para_type : "resource";
        const title = fileSegment(typeof parsed.wikiTitle === "string" && parsed.wikiTitle ? parsed.wikiTitle : file.basename) || "笔记摘要";
        const tags = asStrings(parsed.tags), concepts = asStrings(parsed.relatedConcepts);
        const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
        if (!summary) throw new Error("模型返回了空摘要，请重试。");
        const target = destination(settings, kind, category, file.name);
        if (app.vault.getAbstractFileByPath(target)) throw new Error("归位路径已存在：" + target);
        await assertCurrent();
        await ensureFolder(app, wiki);
        // A handwritten Wiki page or another source can already use the suggested title.
        let path = normalizePath(wiki + "/" + title + ".md");
        if (app.vault.getAbstractFileByPath(path)) path = normalizePath(wiki + "/" + title + "-" + key.slice(0, 12) + ".md");
        const link = linkedPath(target);
        const related = concepts.flatMap(label => {
          const note = app.metadataCache.getFirstLinkpathDest(label, original);
          return note instanceof TFile ? [linkedPath(note.path)] : [];
        });
        const body = ["---","type: wiki-page","title: " + JSON.stringify(title),"source: " + JSON.stringify([link]),
          "para_type: " + kind,"para_category: " + JSON.stringify(category),"tags: " + JSON.stringify(tags),
          "related: " + JSON.stringify(related),"pensea_ingest: " + JSON.stringify(key),
          "pensea_ingest_target: " + JSON.stringify(target),"created_by: Pensea",
          "created: " + new Date().toISOString().slice(0, 10),"---","","# " + title,"",summary,"","## 来源","",link,""].join("\n");
        page = { file: await app.vault.create(path, body), target, category, tags, concepts, summary };
      }
      const target = page.target;
      const sourceLink = linkedPath(target);
      const wikiLink = linkedPath(page.file.path);
      const marker = "<!-- pensea:ingest " + key + " -->";
      await ensureFolder(app, target.slice(0, target.lastIndexOf("/")));
      await assertCurrent();
      if (app.vault.getAbstractFileByPath(target)) throw new Error("归位路径已存在：" + target);
      await appendOnce(app, wiki + "/index.md", marker, "- " + wikiLink + " — " + page.category);
      await appendOnce(app, wiki + "/log.md", marker, "- " + new Date().toISOString().slice(0, 10) + " · " + sourceLink + " → " + wikiLink);
      await assertCurrent();
      assertIdentity();
      await app.fileManager.renameFile(file, target);
      result.push({ sourcePath: target, summary: page.summary, classification: { area: page.category, tags: page.tags, relatedConcepts: page.concepts },
        wikiPagesCreated: created ? [page.file.path] : [], wikiPagesUpdated: [] });
    } catch (error) {
      provider.assertActive?.();
      new Notice("处理失败：" + file.basename + " — " + (error instanceof Error ? error.message : String(error)));
    }
  }
  new Notice("已处理 " + result.length + " 篇 Inbox 笔记");
  return result;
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
