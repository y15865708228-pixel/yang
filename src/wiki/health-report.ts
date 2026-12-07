import { App, TFile, normalizePath } from "obsidian";
import type { LintIssue } from "../types";
import { ensureFolder, hasEditorConflict } from "../init/templates";
import type { SemanticCheck } from "./health-semantic";

type Section = "structure" | "semantic";

async function digest(body: string) {
  const bytes = new TextEncoder().encode(body.replace(/\r\n/g, "\n"));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), n => n.toString(16).padStart(2, "0")).join("");
}

function literal(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/([\\`*_[\]|])/g, "\\$1");
}

function findings(issues: LintIssue[]): string {
  if (!issues.length) return "未发现问题。";
  const names: Record<LintIssue["type"], string> = {
    orphan: "参考页", "missing-link": "断链", stale: "疑似过时", contradiction: "疑似矛盾", "data-gap": "待补充",
  };
  return issues.map(issue => "- " + names[issue.type] + " · [[" + issue.page.replace(/\.md$/i, "") + "]] — " +
    literal(issue.description) + " " + literal(issue.suggestion)).join("\n");
}

async function replaceSection(source: string, name: Section, body: string, newline: string): Promise<string> {
  const start = "<!-- pensea:health:" + name;
  const end = "<!-- /pensea:health:" + name + " -->";
  const matches = [...source.matchAll(new RegExp("^" + start + " ([0-9a-f]{64}) -->\\r?\\n([\\s\\S]*?)\\r?\\n" + end + "(?=\\r?$)", "gm"))];
  const section = start + " " + await digest(body) + " -->" + newline + body.replace(/\n/g, newline) + newline + end;
  if (!matches.length && !source.includes(start) && !source.includes(end)) return source + newline + newline + section + newline;
  const match = matches[0];
  if (matches.length !== 1 || source.split(start).length !== 2 || source.split(end).length !== 2) {
    throw new Error("体检报告的自动区标记不完整，请检查后重试；原文已保留。");
  }
  let replacement = section;
  if (await digest(match[2]) !== match[1]) {
    // Move ownership to a fresh block while retaining every byte inside the manually edited block.
    replacement += newline + newline + "## 已保存的旧检查与批注" + newline + newline + match[2];
  }
  return source.slice(0, match.index) + replacement + source.slice(match.index + match[0].length);
}

const frontmatter = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(^(?:---|\.\.\.)[ \t]*\r?$)/m;

function withCount(source: string, count: number, infoCount: number, newline: string): string {
  const header = frontmatter.exec(source);
  if (!header || header.index !== 0) {
    if (/^\uFEFF?---[ \t]*\r?\n/.test(source)) throw new Error("体检报告的属性区未闭合，请检查后重试。");
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    return bom + ["---", "type: lint-report", "report_schema: 2", "issues_count: " + count, "info_count: " + infoCount, "---", ""].join(newline) + source.slice(bom.length);
  }
  let region = header[2];
  for (const [key, value] of Object.entries({ issues_count: count, info_count: infoCount, report_schema: 2 })) {
    const matches = [...region.matchAll(new RegExp("^" + key + "[ \\t]*:", "gm"))];
    const numeric = new RegExp("^(" + key + ":[ \\t]*)\\d+([ \\t]*(?:#.*)?)(?=\\r?$)", "m");
    if (matches.length > 1 || (matches.length && !numeric.test(region))) {
      throw new Error("体检报告属性存在冲突，请核对 " + key + " 后重试。");
    }
    region = matches.length ? region.replace(numeric, (_matched: string, prefix: string, rest: string) => prefix + value + rest) :
      region + key + ": " + value + newline;
  }
  return header[1] + region + header[3] + source.slice(header[0].length);
}

export function hardIssueCount(issues: LintIssue[]): number {
  return issues.filter(issue => issue.type === "missing-link").length;
}

/** Read the just-written count without waiting for Obsidian's asynchronous metadata refresh. */
export function reportIssueCount(text: string): number {
  const header = frontmatter.exec(text);
  if (!header || header.index !== 0) return 0;
  if (!/^report_schema:[ \t]*2[ \t]*(?:#.*)?\r?$/m.test(header[2])) {
    // Version 0.2.0 combined suggestions and actual broken links in issues_count.
    const generated = /^<!-- pensea:health:structure [a-f\d]{64} -->\r?\n([\s\S]*?)^<!-- \/pensea:health:structure -->\r?$/m.exec(text);
    return generated ? [...generated[1].matchAll(/^- 断链 · \[\[/gm)].length : 0;
  }
  const count = /^issues_count:[ \t]*(\d+)[ \t]*(?:#.*)?\r?$/m.exec(header[2]);
  return count ? Number(count[1]) : 0;
}

export async function writeHealthReport(
  app: App, folder: string, pages: number, structural: LintIssue[], semantic: SemanticCheck | undefined,
  checkSnapshot: () => void,
): Promise<void> {
  const date = new Date().toISOString();
  const attempted = semantic ? semantic.selected - semantic.failed : 0;
  const status = !semantic ? "本次仅检查结构。历史语义结果单列，不计入本次问题数。" :
    "本次语义检查：相关候选 " + semantic.possible + " 对，完成 " + attempted + " 对，失败 " + semantic.failed +
    " 对。未覆盖 " + (semantic.possible - semantic.selected) + " 对。";
  const broken = structural.filter(issue => issue.type === "missing-link");
  const references = structural.filter(issue => issue.type === "orphan");
  const structure = ["## 需要修复（" + broken.length + "）", "", date + " · 检查 " + pages + " 个 Wiki 内容页。", "",
    findings(broken), "", "## 待关联参考页（" + references.length + "）", "",
    references.length ? findings(references) : "所有页面均有关联。", "", status];
  // A failed pair is unknown. Keep the last completed semantic section and show confirmed findings from this attempt separately.
  if (semantic?.failed) structure.push("", "## AI 待核对（部分结果）", "语义检查未完成。", ...(semantic.issues.length ? [findings(semantic.issues)] : []));
  const semanticText = semantic && !semantic.failed ? ["## AI 待核对", "", date + " · 已核对 " +
    attempted + " 对；候选共 " + semantic.possible + " 对。", "",
    attempted ? findings(semantic.issues) : "没有可比较的相关正文。"].join("\n") : null;
  async function render(previous: string) {
    const newline = previous.includes("\r\n") ? "\r\n" : "\n";
    let text = withCount(previous, broken.length, references.length, newline);
    let archive = "";
    if (!previous.includes("pensea:health:") && previous.trim() !== "# Wiki 体检报告") {
      // Earlier reports have no ownership markers. Keep the entire old body verbatim below the current result.
      const header = frontmatter.exec(text)!;
      archive = text.slice(header[0].length);
      text = header[0] + newline + "# Wiki 体检报告";
    }
    text = await replaceSection(text, "structure", structure.join("\n"), newline);
    if (semanticText) text = await replaceSection(text, "semantic", semanticText, newline);
    if (archive.trim()) text += newline + "## 升级前的报告与批注" + newline + archive;
    return text;
  }
  checkSnapshot();
  const path = normalizePath(folder + "/lint-report.md");
  let file = app.vault.getAbstractFileByPath(path);
  if (!file) {
    const initial = await render("# Wiki 体检报告\n");
    await ensureFolder(app, folder);
    checkSnapshot();
    try { await app.vault.create(path, initial); return; }
    catch (error) {
      file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw error;
    }
  }
  if (!(file instanceof TFile)) throw new Error("报告位置已被目录占用。");
  const report = file;
  const before = await app.vault.read(report);
  const updated = await render(before);
  await app.vault.process(report, current => {
    checkSnapshot();
    if (report.path !== path || app.vault.getAbstractFileByPath(path) !== report ||
      current !== before || hasEditorConflict(app, report, current)) {
      throw new Error("体检报告有新编辑或已移动，请保存后再检查；原文已保留。");
    }
    return updated;
  });
}
