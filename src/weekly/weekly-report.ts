import { App, Notice, normalizePath, TFile, TFolder } from "obsidian";
import type { PenseaSettings, WeeklyStats, SparkStatus, PenseaPlugin } from "../types";
import { scanSparks } from "../sparks/spark-engine";
import { getSRSData } from "../srs/review-scheduler";
import { isWikiContentPage } from "../wiki/wiki-path";
import { reportIssueCount } from "../wiki/health-report";
import { getScaffoldNotePaths } from "../init/scaffolder";
import { ensureFolder, hasEditorConflict, hasTemplateSlot, readNote, readVaultTemplate, renderTemplate } from "../init/templates";
import { journalTasks, taskTextSignature } from "../daily/tasks";

// 收集本周统计数据
export async function collectWeeklyStats(
  app: App,
  settings: PenseaSettings,
  plugin: PenseaPlugin,
  now = new Date()
): Promise<WeeklyStats> {
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const weekLabel = `${now.getFullYear()}-W${getWeekNumber(now)}`;
  const todayStr = localDateStr(now);
  const weekAgoStr = localDateStr(weekAgo);

  // 1. 新建笔记数
  const allFiles = app.vault.getMarkdownFiles();
  const scaffold = await getScaffoldNotePaths(app, settings, plugin);
  const ownReport = normalizePath(`${settings.dailyPath}/每周回顾 ${weekLabel}.md`);
  const newNotes = allFiles.filter((f) => {
    return f.stat.ctime >= weekAgo.getTime() && f.stat.ctime <= now.getTime() &&
      f.path !== ownReport && !scaffold.has(f.path);
  }).length;

  // 2. Inbox 剩余
  const inboxPath = normalizePath(settings.inboxPath);
  const inboxFolder = app.vault.getAbstractFileByPath(inboxPath);
  let inboxRemaining = 0;
  if (inboxFolder instanceof TFolder) {
    for (const child of inboxFolder.children) {
      if (child instanceof TFile && child.extension === "md") inboxRemaining++;
    }
  }

  // 3. Sparks 统计
  const sparks = await scanSparks(app, settings);
  const sparkTransitions: Record<SparkStatus, number> = {
    "🫧待孵化": 0,
    "🔥孵化中": 0,
    "✅准备好": 0,
    "📋已立项": 0,
    "❌已放弃": 0,
  };
  for (const s of sparks) {
    sparkTransitions[s.status]++;
  }

  // 4. 复习统计
  const srsData = await getSRSData(plugin);
  let reviewsCompleted = 0;
  let reviewsDue = 0;
  for (const review of Object.values(srsData)) {
    if (review.lastReview >= weekAgoStr) reviewsCompleted++;
    if (review.nextReview <= todayStr) reviewsDue++;
  }

  // 5. Wiki 页面总数
  const wikiFiles = allFiles.filter((f) => isWikiContentPage(f.path, settings.wikiPath, settings.templatesPath));
  const wikiPagesTotal = wikiFiles.length;

  // 6. Lint 问题数（从最近的 lint-report 读取）
  let lintIssues = 0;
  const lintPath = normalizePath(`${settings.wikiPath}/lint-report.md`);
  const lintFile = app.vault.getAbstractFileByPath(lintPath);
  if (lintFile && lintFile instanceof TFile) {
    lintIssues = reportIssueCount(await app.vault.read(lintFile));
  }

  // 7. 本周未完成任务
  const pendingTasks = await collectPendingTasks(app, settings, weekAgo, now);

  return {
    weekLabel,
    newNotes,
    inboxRemaining,
    sparkTransitions,
    reviewsCompleted,
    reviewsDue,
    wikiPagesTotal,
    lintIssues,
    pendingTasks,
  };
}

// 生成本周回顾笔记
export async function generateWeeklyReport(
  app: App,
  settings: PenseaSettings,
  stats: WeeklyStats
): Promise<string> {
  const today = localDateStr(new Date());
  const fileName = `每周回顾 ${stats.weekLabel}`;
  const dailyPath = normalizePath(settings.dailyPath);
  const filePath = normalizePath(`${dailyPath}/${fileName}.md`);
  const lines = [
    "## 本周概览",
    "",
    "| 指标 | 数值 |",
    "|---|---|",
    `| 新建笔记 | ${stats.newNotes} |`,
    `| Inbox 剩余 | ${stats.inboxRemaining} |`,
    `| Wiki 页面总数 | ${stats.wikiPagesTotal} |`,
    `| 复习完成 | ${stats.reviewsCompleted} |`,
    `| 待复习 | ${stats.reviewsDue} |`,
    `| Wiki 需要修复 | ${stats.lintIssues} |`,
    "",
    "## Sparks 灵感池",
    "",
    "| 状态 | 数量 |",
    "|---|---|",
    ...Object.entries(stats.sparkTransitions).map(
      ([status, count]) => `| ${status} | ${count} |`
    ),
    "",
  ];

  // 未完成任务
  if (stats.pendingTasks.length > 0) {
    lines.push("## 未完成任务");
    lines.push("");
    for (const t of stats.pendingTasks) {
      const source = normalizePath(`${dailyPath}/${t.from}`);
      lines.push(`- [ ] ${t.text}（[[${source}|${t.from}]]）`);
    }
    lines.push("");
  }

  // 0.1.5's placeholder was its own section. The new template puts this slot inside 自动统计.
  async function statisticsBlock(legacyHeadings: boolean) {
    const statistics = (legacyHeadings ? lines : lines.map(line => line.replace(/^## /, ""))).join("\n").trimEnd();
    const digest = await statisticsDigest(statistics);
    return { digest, block: `<!-- pensea:weekly ${digest} -->\n${statistics}\n<!-- /pensea:weekly -->` };
  }
  const { vault } = app;
  let report = vault.getAbstractFileByPath(filePath);
  if (!report) {
    await ensureFolder(app, dailyPath);
    // 0.1.3 always generated in Daily, even when a different directory was configured.
    const legacy = dailyPath !== "Daily" ? vault.getAbstractFileByPath(`Daily/${fileName}.md`) : null;
    let initial: string;
    if (legacy instanceof TFile) initial = await readNote(app, legacy);
    else {
      const template = await readVaultTemplate(app, settings, "每周回顾");
      const { block } = await statisticsBlock(template.includes("{{周报统计}}"));
      initial = renderTemplate(template, today, { title: fileName, 周次: stats.weekLabel, 周报统计: block });
    }
    try {
      report = await vault.create(filePath, initial);
      if (!(legacy instanceof TFile)) {
        new Notice(`周报已生成: ${fileName}`);
        return filePath;
      }
    } catch (error) {
      report = vault.getAbstractFileByPath(filePath);
      if (!(report instanceof TFile)) throw error;
    }
  }
  if (!(report instanceof TFile)) throw new Error(`周报路径已被目录占用：${filePath}`);

  const file = report;
  const changedBlock = new Error("Statistics changed concurrently");
  for (;;) {
    const previous = await vault.read(file);
    const last = lastStatisticsBlock(previous);
    // 0.1.3 mixed tables, tasks and handwriting with no ownership markers.
    if (!last && hasUnmarkedStatistics(previous)) {
      new Notice("已保留旧周报的原有统计和手写内容。");
      return filePath;
    }
    // An intentionally empty or fully handwritten template owns the whole layout.
    if (!last && !hasTemplateSlot(await readVaultTemplate(app, settings, "每周回顾"), "周报统计")) return filePath;
    if (last && await statisticsDigest(last[2]) !== last[1]) {
      new Notice("周报统计区有手动修改，已保留原文。");
      return filePath;
    }
    const { digest, block } = await statisticsBlock(last ? last[2].startsWith("## 本周概览") : true);
    if (last?.[1] === digest) return filePath;
    try {
      await vault.process(file, current => {
        if (file.path !== filePath || vault.getAbstractFileByPath(filePath) !== file) {
          throw new Error("周报位置已变更，请重试。");
        }
        if (hasEditorConflict(app, file, current)) {
          throw new Error("周报还有未保存的编辑，请保存后再生成。");
        }
        const latest = lastStatisticsBlock(current);
        if (latest?.[0] !== last?.[0]) throw changedBlock;
        if (!latest && hasUnmarkedStatistics(current)) throw changedBlock;
        if (latest) {
          return current.slice(0, latest.index) + block + current.slice(latest.index + latest[0].length);
        }
        // A handwritten report without pre-existing statistics retains all its original sections.
        return current + "\n\n" + block + "\n";
      });
      break;
    } catch (error) {
      if (error !== changedBlock) throw error;
    }
  }

  new Notice(`周报已生成: ${fileName}`);
  return filePath;
}

function hasUnmarkedStatistics(text: string): boolean {
  return /^ {0,3}##[ \t]+(?:本周概览|Sparks 灵感池|未完成任务|自动统计)[ \t]*\r?$/m.test(text);
}

function lastStatisticsBlock(text: string) {
  const matches = Array.from(text.matchAll(/^<!-- pensea:weekly ([a-f0-9]{64}) -->\r?\n([\s\S]*?)\r?\n<!-- \/pensea:weekly -->(?=\r?$)/gm));
  return matches[matches.length - 1];
}

async function statisticsDigest(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text.replace(/\r\n/g, "\n"));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

type JournalTask = ReturnType<typeof journalTasks>[number];
type TaskHistory = { done: boolean; text: string; from: string };
type TaskOccurrence = { task: JournalTask; history: TaskHistory };

// Old journals copied yesterday's plain text without a source marker. Only match an
// unambiguous continuation across adjoining days in the same section.
function legacyContinuation(task: JournalTask, today: JournalTask[], yesterday: TaskOccurrence[]) {
  const matches = (other: JournalTask) => other.text === task.text && other.section === task.section;
  if (today.filter(matches).length !== 1) return undefined;
  const prior = yesterday.filter(row => matches(row.task) && !row.task.done && !row.history.done);
  return prior.length === 1 ? prior[0].history : undefined;
}

function explicitSource(task: JournalTask, days: Map<string, TaskOccurrence[]>) {
  const [date, ordinal] = task.origin!.split("/");
  const original = days.get(date) ?? [];
  const row = original.find(r => r.task.index === Number(ordinal));
  const matches = (candidate: TaskOccurrence) => task.originSignature
    ? taskTextSignature(candidate.task.text) === task.originSignature
    : candidate.task.text === task.text;
  if (row && matches(row)) return row.history;
  // Inserting a task above the original should not complete an unrelated task.
  const byText = original.filter(matches);
  return byText.length === 1 ? byText[0].history : undefined;
}

async function collectPendingTasks(
  app: App,
  settings: PenseaSettings,
  weekAgo: Date,
  now: Date
): Promise<{ text: string; from: string }[]> {
  const days = new Map<string, TaskOccurrence[]>();
  const markedChains = new Map<string, TaskHistory>();
  const histories = new Set<TaskHistory>();
  let yesterday: TaskOccurrence[] = [];
  const end = localDateStr(now);
  const cursor = new Date(weekAgo.getFullYear(), weekAgo.getMonth(), weekAgo.getDate(), 12);
  for (; localDateStr(cursor) <= end; cursor.setDate(cursor.getDate() + 1)) {
    const date = localDateStr(cursor);
    const file = app.vault.getAbstractFileByPath(normalizePath(`${settings.dailyPath}/${date}.md`));
    const tasks = file instanceof TFile ? journalTasks(await readNote(app, file)) : [];
    const rows: TaskOccurrence[] = [];
    for (const task of tasks) {
      const originKey = task.origin && `${task.origin}:${task.originSignature ?? ""}`;
      const prior = originKey
        ? markedChains.get(originKey) ?? explicitSource(task, days)
        : legacyContinuation(task, tasks, yesterday);
      const history = prior ?? { done: false, text: task.text, from: date };
      history.done ||= task.done;
      history.text = task.text;
      history.from = date;
      if (originKey) markedChains.set(originKey, history);
      histories.add(history);
      rows.push({ task, history });
    }
    days.set(date, rows);
    yesterday = rows;
  }
  return [...histories].filter(h => !h.done).map(({ text, from }) => ({ text, from }));
}

function getWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
