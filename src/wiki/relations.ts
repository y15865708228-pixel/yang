import { wikiBodyLines } from "./markdown-sections";
import type { App, TFile } from "obsidian";
import { isAuthoredLine, readableBody } from "../utils/note-body";
import { frequencies } from "./local-search";
import type { CatalogPage } from "./catalog";
import { readWikiFields, setWikiField, wikiFieldTarget } from "./wiki-fields";

export interface TopicPage extends CatalogPage {
  original: string;
  fields: Record<string, unknown>;
  summary: string;
  evidence: Set<string>;
  labels: Set<string>;
}

const generic = new Set("内容 项目 资源 概念 说明 笔记 设计 指南 手册 规范 方案 记录 介绍 详细 方法 主要 管理 模块 产品 运营 平台 整理 实务 研究 学习 研究 知识 实现 通过 包括 相关 功能 以及 进行 提供 用户 系统 分析 使用 支持 其中 这些 对于 一个 分别 多个 方面 工具 参考 可以 本文 信息 采用 形成 围绕 来源 技术 构建 核心 开发 基于 提升 涵盖 明确 标准 计划 工作 流程 企业 目标 内容页".split(" "));
export const words = (text: string) => new Set([...frequencies(text).keys()].filter(word => word.length >= 2 && !generic.has(word)));

export function evidenceBody(note: string): string {
  let level = 0;
  return readableBody(note).split(/\r?\n/).filter(line => {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading && level && heading[1].length <= level) level = 0;
    if (heading && /^(?:来源|相关词条|Sources?|Related)$/i.test(heading[2])) level = heading[1].length;
    return !level && isAuthoredLine(line);
  }).join("\n").replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_: string, path: string, alias?: string) => alias ?? path.split("/").pop() ?? "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, "").trim();
}

export function intersection(first: Set<string>, second: Set<string>): string[] {
  return [...first].filter(word => second.has(word));
}
export interface Pair { left: TopicPage; right: TopicPage; score: number; strong: boolean }
export function topicPairs(pages: TopicPage[], focus?: string): Pair[] {
  const df = new Map<string, number>();
  const byLabel = new Map<string, TopicPage[]>();
  for (const p of pages) {
    for (const word of p.evidence) df.set(word, (df.get(word) ?? 0) + 1);
    for (const word of p.labels) {
      const peers = byLabel.get(word) ?? [];
      peers.push(p); byLabel.set(word, peers);
    }
  }
  const pairs: Pair[] = [];
  for (const left of pages) {
    if (focus && left.file.path !== focus) continue;
    const candidates = new Set<TopicPage>();
    for (const label of left.labels) {
      const list = byLabel.get(label) ?? [];
      if (list.length <= Math.max(8, Math.ceil(pages.length * 0.16))) for (const right of list) candidates.add(right);
    }
    for (const right of candidates) {
      if (right === left || (!focus && left.file.path >= right.file.path)) continue;
      const sharedLabels = intersection(left.labels, right.labels);
      const shared = intersection(left.evidence, right.evidence);
      const evidence = shared.filter(w => !sharedLabels.includes(w) && (df.get(w) ?? 0) <= Math.max(5, pages.length * 0.18));
      const specific = sharedLabels.filter(w => left.evidence.has(w) && right.evidence.has(w));
      const overlap = evidence.reduce((n, w) => n + Math.log(1 + pages.length / (df.get(w) ?? 1)), 0);
      const fraction = shared.length / Math.max(1, Math.min(left.evidence.size, right.evidence.size));
      if (!sharedLabels.length || (!specific.length && evidence.length < 3) || evidence.length < 2) continue;
      const titleOverlap = intersection(words(left.title), words(right.title));
      const exactTags = tagsOf(left.fields).filter(tag => tag.length >= 3 && tagsOf(right.fields).includes(tag)
        && left.summary.includes(tag) && right.summary.includes(tag));
      const distinctTopic = titleOverlap.length > 0 || new Set(exactTags).size >= 2;
      const strong = distinctTopic && (specific.length > 0 || sharedLabels.length >= 2) && evidence.length >= 3 &&
        (fraction >= 0.09 || evidence.length >= 7);
      pairs.push({ left, right, score: overlap + specific.length * 3 + fraction * 10, strong });
    }
  }
  return pairs.sort((a, b) => b.score - a.score || a.left.file.path.localeCompare(b.left.file.path) || a.right.file.path.localeCompare(b.right.file.path));
}

export function tagsOf(fields: Record<string, unknown>): string[] {
  const tags = fields.tags;
  return (Array.isArray(tags) ? tags : [tags]).filter((v): v is string => typeof v === "string");
}

export function makeTopicPage(file: TFile, original: string, link: string): TopicPage {
  const fields = readWikiFields(original);
  const category = typeof fields.para_category === "string" ? fields.para_category.trim() : "";
  const title = typeof fields.title === "string" && fields.title.trim() ? fields.title.trim() : file.basename;
  const body = evidenceBody(original).slice(0, 12000);
  const identity = typeof fields.pensea_ingest === "string" ? "ingest:" + fields.pensea_ingest :
    typeof fields.title === "string" && fields.title.trim() ? JSON.stringify([fields.title, fields.created_at ?? fields.created ?? ""]) :
      "ctime:" + file.stat.ctime;
  return {
    file, original, fields, title, category, link, identity, summary: body.slice(0, 480), evidence: words(body),
    labels: words([title, file.basename, ...tagsOf(fields)].join(" "))
  };
}

const start = "<!-- pensea:related -->", end = "<!-- /pensea:related -->";
function range(text: string) {
  const { visible, canAppend } = wikiBodyLines(text);
  if (!canAppend) return false;
  const starts = visible.filter(line => line.text === start), ends = visible.filter(line => line.text === end);
  if (!starts.length && !ends.length) return null;
  if (starts.length !== 1 || ends.length !== 1 || starts[0].start >= ends[0].start) return false;
  const a = starts[0].start, b = ends[0].start;
  return { a, b, body: text.slice(a + start.length, b) };
}

function strings(value: unknown): string[] | null {
  return value == null ? [] : typeof value === "string" ? [value] :
    Array.isArray(value) && value.every((v): v is string => typeof v === "string") ? value : null;
}

function hasTarget(app: App, owner: TopicPage, values: string[], target: TopicPage): boolean {
  return values.some(value => value === target.link || (value.startsWith("[[") && wikiFieldTarget(app, value, owner.file.path) === target.file));
}

export function canAddRelation(app: App, page: TopicPage, peer: TopicPage): boolean {
  const old = range(page.original);
  if (old === false) return false;
  const recorded = strings(page.fields.pensea_related_paths);
  const related = strings(page.fields.related);
  if (!recorded || !related) return false;
  if (!recorded.includes(peer.file.path)) {
    try {
      if (!hasTarget(app, page, related, peer)) setWikiField(page.original, "related", [...related, peer.link]);
      setWikiField(page.original, "pensea_related_paths", [...recorded, peer.file.path]);
      return true;
    } catch {
      // A handwritten property comment or unsupported YAML shape is preserved on both sides.
      return false;
    }
  }
  // Deleting an automatic link from either visible surface is a local user decision.
  return !!old && old.body.includes(peer.link) && hasTarget(app, page, related, peer);
}

export function addRelations(app: App, page: TopicPage, note: string, peers: TopicPage[]): string {
  if (!peers.length) return note;
  const fm = readWikiFields(note);
  const related = strings(fm.related), history = strings(fm.pensea_related_paths);
  const old = range(note);
  if (!related || !history || old === false) return note;
  // Remember a link only on its first addition, so later manual removal stays removed.
  const fresh = peers.filter(peer => !history.includes(peer.file.path));
  if (!fresh.length) return note;
  const nl = note.includes("\r\n") ? "\r\n" : "\n";
  const body = old ? old.body : nl;
  const toAppend = fresh.filter(p => !body.includes(p.link)).map(p => "- " + p.link);
  let text = note;
  if (toAppend.length) {
    const addition = toAppend.join(nl) + nl;
    if (old) {
      text = text.slice(0, old.b) + (body.endsWith(nl) ? "" : nl) + addition + text.slice(old.b);
    } else {
      // A handwritten section keeps both its content and its heading.
      const { visible } = wikiBodyLines(text);
      const existing = visible.find(line => /^## 相关词条[ \t]*$/.test(line.text));
      const block = start + nl + addition + end + nl;
      if (existing) {
        const next = visible.find(line => line.start > existing.start && /^#{1,2}\s/.test(line.text));
        const insert = next?.start ?? text.length;
        text = text.slice(0, insert) + nl + block + nl + text.slice(insert);
      } else text += nl + nl + "## 相关词条" + nl + nl + block;
    }
  }
  const additions = fresh.filter(p => !hasTarget(app, page, related, p)).map(p => p.link);
  if (additions.length) text = setWikiField(text, "related", [...related, ...additions]);
  return setWikiField(text, "pensea_related_paths", [...history, ...fresh.map(p => p.file.path)]);
}
