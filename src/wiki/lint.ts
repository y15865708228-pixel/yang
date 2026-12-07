import { App, Notice } from "obsidian";
import type { LintIssue, PenseaSettings } from "../types";
import type { LLMProvider } from "../llm/provider";
import { collectHealthGraph } from "./health-graph";
import { checkSemantic } from "./health-semantic";
import { hardIssueCount, writeHealthReport } from "./health-report";

const pending = new WeakMap<App, Map<string, Promise<LintIssue[]>>>();

/** No provider means a fully local check. AI is used only for an explicit semantic check. */
export function lintWiki(app: App, settings: PenseaSettings, provider?: LLMProvider | null): Promise<LintIssue[]> {
  let jobs = pending.get(app);
  if (!jobs) pending.set(app, jobs = new Map<string, Promise<LintIssue[]>>());
  const key = JSON.stringify([settings.wikiPath, Boolean(provider)]);
  const active = jobs.get(key);
  if (active) return active;
  const folder = settings.wikiPath;
  const job = Promise.allSettled([...jobs.values()]).then(async () => {
    if (settings.wikiPath !== folder) throw new Error("Wiki 目录已更改，请重试。");
    const graph = collectHealthGraph(app, settings);
    const semantic = provider ? await checkSemantic(app, settings, graph, provider) : undefined;
    // Structural links can change while a semantic request or report write is pending.
    const finalGraph = semantic ? collectHealthGraph(app, settings) : graph;
    await writeHealthReport(app, folder, finalGraph.pages.length, finalGraph.issues, semantic, () => {
      if (settings.wikiPath !== folder) throw new Error("Wiki 目录已更改，请重试。");
      finalGraph.assertCurrent();
      semantic?.assertCurrent();
    });
    const issues = [...finalGraph.issues, ...(semantic?.issues ?? [])];
    new Notice("Wiki 体检报告已更新，" + hardIssueCount(issues) + " 项需要修复。" +
      (semantic?.failed ? "其中 " + semantic.failed + " 对语义检查未完成。" : ""));
    return issues;
  }).finally(() => jobs.delete(key));
  jobs.set(key, job);
  return job;
}
