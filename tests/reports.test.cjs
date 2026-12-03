const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class TFolder { children = []; }
class MarkdownView {}
class TFile {
  constructor(filePath, content) {
    this.path = filePath;
    this.name = path.posix.basename(filePath);
    this.basename = this.name.slice(0, -3);
    this.extension = "md";
    this.stat = { ctime: Date.now() };
    this.content = content;
  }
}
const { outputFiles } = buildSync({
  loader: { ".md": "text" },
  stdin: {
    resolveDir: path.join(__dirname, ".."),
    contents: 'export * from "./src/daily/monthly-archiver"; export { generateDailyTemplate } from "./src/daily/daily-note"; export * from "./src/weekly/weekly-report"; export { scaffoldVault } from "./src/init/scaffolder"; export { DEFAULT_SETTINGS } from "./src/types";',
  },
  write: false, bundle: true, format: "cjs", platform: "node", external: ["obsidian"],
});
const entry = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, () => ({ TFile, TFolder, MarkdownView, Modal: class {}, Notice: class {}, normalizePath: path.posix.normalize }),
);
const { archiveMonthlyDaily, generateDailyTemplate, generateWeeklyReport, collectWeeklyStats, scaffoldVault, DEFAULT_SETTINGS } = entry.exports;

function openVault() {
  const items = new Map();
  const vault = {
    getAbstractFileByPath: key => items.get(key) ?? null,
    getMarkdownFiles: () => [...items.values()].filter(f => f instanceof TFile),
    async createFolder(key) {
      const folder = new TFolder();
      items.set(key, folder);
      return folder;
    },
    async create(key, content) {
      if (items.has(key)) throw new Error("File exists");
      const file = new TFile(key, content);
      items.set(key, file);
      items.get(path.posix.dirname(key))?.children.push(file);
      return file;
    },
    async read(file) { return file.content; },
    async process(file, update) { return file.content = update(file.content); },
  };
  return { vault, metadataCache: { getFileCache: () => null } };
}

function inMemoryPlugin() {
  const data = {};
  return { readPluginData: async () => data, updatePluginData: async update => { update(data); } };
}

async function installTemplate(app, name) {
  const content = fs.readFileSync(path.join(__dirname, "../src/init/stock-templates", name + ".md"), "utf8");
  return app.vault.create("Templates/" + name + ".md", content);
}

test("monthly archive retains original journals, legacy summaries and late edits across reruns", async () => {
  const app = openVault();
  const { vault } = app;
  const settings = { dailyPath: "Journal", archivePath: "History" };
  const now = new Date();
  const priorMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const month = `${priorMonth.getFullYear()}-${String(priorMonth.getMonth() + 1).padStart(2, "0")}`;
  await vault.createFolder("Journal");
  await vault.createFolder("History/Daily");
  const original = "---\r\ntype: 日记\r\n---\r\n\r\n## Log\r\n原始记录\r\n## 自定义\r\n![[附件.png]]\r\n";
  const first = await vault.create(`Journal/${month}-01.md`, original);
  await vault.create(`Journal/${month}-会议纪要.md`, "不是日记");
  await vault.create(`Journal/${month}-32.md`, "非法日期");
  const oldSummary = "---\r\ntotal_tasks: 88\r\ndone_tasks: 81\r\npending_tasks: 7\r\n---\r\n# 历史月报\r\n作者补注，原样保留。\r\n";
  const summary = await vault.create(`History/Daily/${month}.md`, oldSummary);
  await archiveMonthlyDaily(app, settings);
  const firstArchive = summary.content;
  assert.ok(firstArchive.startsWith(oldSummary));
  assert.ok(firstArchive.includes(original));
  assert.doesNotMatch(firstArchive, /不是日记|非法日期/);
  assert.equal(first.content, original);
  await archiveMonthlyDaily(app, settings);
  assert.equal(summary.content, firstArchive);

  const second = await vault.create(`Journal/${month}-02.md`, "## Log\n补写第二天\n- [ ] 跟进");
  first.content += "\r\n第一天新增内容";
  await archiveMonthlyDaily(app, settings);
  assert.ok(summary.content.startsWith(firstArchive));
  assert.ok(summary.content.includes(first.content));
  assert.ok(summary.content.includes(second.content));
  const afterLateEntry = summary.content;
  await archiveMonthlyDaily(app, settings);
  assert.equal(summary.content, afterLateEntry);
});

test("monthly tasks count each current source once and protect edited or incomplete historical totals", async () => {
  const app = openVault();
  const { vault } = app;
  const settings = { dailyPath: "Journal", archivePath: "History" };
  const now = new Date();
  const priorMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const month = `${priorMonth.getFullYear()}-${String(priorMonth.getMonth() + 1).padStart(2, "0")}`;
  const folder = await vault.createFolder("Journal");
  const first = await vault.create(`Journal/${month}-01.md`, "- [x] 一\n- [ ] 二");
  await archiveMonthlyDaily(app, settings);
  const report = vault.getAbstractFileByPath(`History/Daily/${month}.md`);
  assert.match(report.content, /total_tasks: 2\ndone_tasks: 1\npending_tasks: 1/);
  assert.match(report.content, /完成 1\/2 项任务（50%）/);

  first.content = "- [x] 一\n- [x] 二";
  const second = await vault.create(`Journal/${month}-02.md`, "- [ ] 三");
  await archiveMonthlyDaily(app, settings);
  assert.match(report.content, /total_tasks: 3\ndone_tasks: 2\npending_tasks: 1/);
  assert.match(report.content, /完成 2\/3 项任务（67%）/);
  const updated = report.content;
  await archiveMonthlyDaily(app, settings);
  assert.equal(report.content, updated);

  folder.children = [second];
  second.content += "\n- [ ] 四";
  await archiveMonthlyDaily(app, settings);
  assert.match(report.content, /total_tasks: 3\ndone_tasks: 2\npending_tasks: 1/);
  folder.children.push(first);
  report.content = report.content.replace("done_tasks: 2", "done_tasks: 20 # 手工核对");
  await archiveMonthlyDaily(app, settings);
  assert.match(report.content, /done_tasks: 20 # 手工核对/);
  assert.match(report.content, /完成 2\/3 项任务（67%）/);
});

test("weekly updates preserve the legacy report, handwritten sections and edits inside statistics", async () => {
  const app = openVault();
  await installTemplate(app, "每周回顾");
  const { vault } = app;
  await vault.createFolder("Daily");
  const oldContent = "---\r\ntype: 每周回顾\r\n---\r\n## 本周完成\r\n已签合同\r\n## 下周计划\r\n周三寄样\r\n";
  const prior = await vault.create("Daily/每周回顾 2026-W8.md", oldContent);
  const settings = { dailyPath: "Journal" };
  const stats = {
    weekLabel: "2026-W8", newNotes: 8, inboxRemaining: 2, wikiPagesTotal: 0, lintIssues: 0,
    reviewsCompleted: 1, reviewsDue: 0, sparkTransitions: {}, pendingTasks: [],
  };
  const filePath = await generateWeeklyReport(app, settings, stats);
  assert.equal(filePath, "Journal/每周回顾 2026-W8.md");
  const report = vault.getAbstractFileByPath(filePath);
  assert.ok(report.content.startsWith(oldContent));
  assert.equal(prior.content, oldContent);
  const snapshot = report.content;
  await generateWeeklyReport(app, settings, stats);
  assert.equal(report.content, snapshot);

  report.content += "\n## 自己的批注\n保留新文字\n";
  stats.newNotes = 9;
  await generateWeeklyReport(app, settings, stats);
  assert.ok(report.content.startsWith(oldContent));
  assert.ok(report.content.includes("保留新文字"));
  assert.ok(report.content.includes("| 新建笔记 | 9 |"));
  assert.equal(report.content.split("<!-- pensea:weekly ").length - 1, 1);

  report.content = report.content.replace("| Inbox 剩余 | 2 |", "| Inbox 剩余 | 2 | 已手动核对");
  stats.newNotes = 10;
  const edited = report.content;
  await generateWeeklyReport(app, settings, stats);
  assert.equal(report.content, edited);
  assert.equal(report.content.split("## 本周概览").length - 1, 1);
  const regenerated = report.content;
  await generateWeeklyReport(app, settings, stats);
  assert.equal(report.content, regenerated);
});

test("an unmarked 0.1.3 weekly report keeps its tables, checked tasks and handwriting; a new week generates once", async () => {
  const app = openVault(), { vault } = app;
  await installTemplate(app, "每周回顾");
  const settings = { ...DEFAULT_SETTINGS, dailyPath: "Daily" };
  await vault.createFolder("Daily");
  const original = [
    "---", "type: 每周回顾", 'week: "2026-W8"', "date: 2026-02-21",
    "tags:", "  - 周回顾", "created: 2026-02-21", "---", "",
    "# 每周回顾 2026-W8", "", "## 本周概览", "",
    "| 指标 | 数值 |", "|---|---|", "| 新建笔记 | 8 |", "| Inbox 剩余 | 2 |",
    "| Wiki 页面总数 | 3 |", "| 复习完成 | 1 |", "| 待复习 | 0 |", "| Lint 问题 | 0 |", "",
    "## Sparks 灵感池", "", "| 状态 | 数量 |", "|---|---|", "| 待孵化 | 2 |", "",
    "## 未完成任务", "", "- [x] 签合同（[[2026-02-20]]）", "",
    "## 本周完成", "", "合同已签，纸质件归入档案。", "",
    "## 下周计划", "", "1. 周三寄样", "2. ", "3. ", "",
  ].join("\r\n");
  const prior = await vault.create("Daily/每周回顾 2026-W8.md", original);
  const stats = {
    ...await collectWeeklyStats(app, settings, inMemoryPlugin()),
    weekLabel: "2026-W8", newNotes: 15, pendingTasks: [{ text: "签合同", from: "2026-02-20" }],
  };
  await generateWeeklyReport(app, settings, stats);
  await generateWeeklyReport(app, settings, { ...stats, newNotes: 16 });
  assert.equal(prior.content, original);

  const movedSettings = { ...settings, dailyPath: "自选日记" };
  const copiedPath = await generateWeeklyReport(app, movedSettings, stats);
  assert.equal(vault.getAbstractFileByPath(copiedPath).content, original);
  assert.equal(prior.content, original);

  const nextWeek = { ...stats, weekLabel: "2026-W9" };
  const newPath = await generateWeeklyReport(app, movedSettings, nextWeek);
  await generateWeeklyReport(app, movedSettings, { ...nextWeek, newNotes: 16 });
  const next = vault.getAbstractFileByPath(newPath).content;
  assert.deepEqual(next.match(/^## .+$/gm), ["## 这周推进了什么", "## 下周先做哪件", "## 自动统计"]);
  for (const heading of ["本周概览", "Sparks 灵感池", "未完成任务", "<!-- pensea:weekly "]) {
    assert.equal(next.split(heading).length - 1, 1);
  }
  assert.match(next, /\| 新建笔记 \| 16 \|/);
  assert.match(next, /- \[ \] 签合同/);
});

test("reports exclude initializer output and this week's own report, while counting real user files", async () => {
  const app = openVault(), plugin = inMemoryPlugin();
  const settings = { ...DEFAULT_SETTINGS, templatesPath: "资料/自用模板" };
  await scaffoldVault(app, settings, plugin);
  const stats = () => collectWeeklyStats(app, settings, plugin);
  assert.equal((await stats()).newNotes, 0);
  await generateWeeklyReport(app, settings, await stats());
  assert.equal((await stats()).newNotes, 0);
  await app.vault.create("资料/自用模板/客户提纲.md", "我自己写的模板，也是一篇笔记。");
  assert.equal((await stats()).newNotes, 1);

  const other = openVault(), oldPlugin = inMemoryPlugin();
  await other.vault.create("Home.md", "我的原有主页");
  await scaffoldVault(other, DEFAULT_SETTINGS, oldPlugin);
  // Previously initialized vaults have no ledger. Only paths with identifiable factory content are excluded.
  assert.equal((await collectWeeklyStats(other, DEFAULT_SETTINGS, oldPlugin)).newNotes, 1);
});

test("carry chains use dated sources and final completion, keeping independent, reopened, and ambiguous tasks", async () => {
  const app = openVault(), plugin = inMemoryPlugin();
  await installTemplate(app, "每周回顾");
  const settings = { ...DEFAULT_SETTINGS, dailyPath: "日记" };
  await app.vault.createFolder("日记");
  async function day(date, lines) { await app.vault.create("日记/2026-12-" + date + ".md", lines.join("\n")); }
  // Create out of order to ensure the scan follows diary dates.
  await day("03", [
    "## 项目甲", "- [x] 三天连续", "- [x] 改版 <!-- pensea:carry 2026-12-01/2 -->",
    "- [ ] 复查 <!-- pensea:carry 2026-12-01/4 -->", "- [ ] 测水压",
    "## 项目乙", "- [ ] 发报价",
  ]);
  await day("01", [
    "## 项目甲", "- [ ] 三天连续", "- [ ] 上方新插入", "- [ ] 改版", "- [ ] 复查", "- [ ] 发报价",
    "- [ ] 同日同名", "- [ ] 同日同名", "- [x] 测水压",
    "~~~md", "- [ ] 示例任务", "~~~",
  ]);
  await day("02", [
    "## 项目甲", "- [ ] 三天连续", "- [ ] 改版 <!-- pensea:carry 2026-12-01/2 -->",
    "- [ ] 复查 <!-- pensea:carry 2026-12-01/4 -->",
  ]);
  const stats = await collectWeeklyStats(app, settings, plugin, new Date(2026, 11, 3, 15));
  const pending = stats.pendingTasks;
  assert.ok(!pending.some(t => ["三天连续", "改版", "示例任务"].includes(t.text)));
  assert.deepEqual(pending.filter(t => t.text === "复查"), [{ text: "复查", from: "2026-12-03" }]);
  assert.deepEqual(pending.filter(t => t.text === "发报价").map(t => t.from), ["2026-12-01", "2026-12-03"]);
  assert.equal(pending.filter(t => t.text === "同日同名").length, 2);
  assert.equal(pending.find(t => t.text === "测水压").from, "2026-12-03");
  assert.ok(pending.some(t => t.text === "上方新插入"));
  const reportPath = await generateWeeklyReport(app, settings, stats);
  const report = app.vault.getAbstractFileByPath(reportPath).content;
  assert.match(report, /复查（\[\[日记\/2026-12-03\|2026-12-03\]\]）/);
  assert.doesNotMatch(report, /pensea:carry/);
});

test("editing the wording on a carried task and completing it clears the original even after moving its source line", async () => {
  const app = openVault(), plugin = inMemoryPlugin();
  await installTemplate(app, "日记");
  const settings = { ...DEFAULT_SETTINGS, dailyPath: "Daily" };
  await app.vault.createFolder("Daily");
  const original = await app.vault.create("Daily/2026-12-01.md", "## 今日任务\n- [ ] 整理合同初稿");
  const carried = await generateDailyTemplate(app, settings, "2026-12-02");
  assert.match(carried, /整理合同初稿 <!-- pensea:carry 2026-12-01\/1 [a-f0-9]{16} -->/);
  const rewritten = carried.replace("- [ ] 整理合同初稿", "- [x] 已将合同终稿寄给客户");
  await app.vault.create("Daily/2026-12-02.md", rewritten);
  original.content = original.content.replace("- [ ] 整理合同初稿", "- [ ] 归档报价单\n- [ ] 整理合同初稿");
  const { pendingTasks } = await collectWeeklyStats(app, settings, plugin, new Date(2026, 11, 3, 15));
  assert.deepEqual(pendingTasks, [{ text: "归档报价单", from: "2026-12-01" }]);
});

test("weekly templates own their layout, including empty templates, with no duplicate summary on rerun", async () => {
  const app = openVault(), plugin = inMemoryPlugin();
  const settings = { ...DEFAULT_SETTINGS, dailyPath: "周记", templatesPath: "我的模板" };
  await app.vault.createFolder(settings.templatesPath);
  const template = await app.vault.create("我的模板/每周回顾.md", "我的 {{title}}\n## 回想\n{{周报统计}}\n## 写给下周\n");
  const stats = await collectWeeklyStats(app, settings, plugin);
  let target = await generateWeeklyReport(app, settings, stats);
  const file = app.vault.getAbstractFileByPath(target);
  assert.match(file.content, /^我的 每周回顾 .*\n## 回想\n<!-- pensea:weekly /);
  assert.match(file.content, /## 写给下周\n$/);
  assert.doesNotMatch(file.content, /## 本周完成|## 下周计划|## 下周重点/);
  file.content += "手写约定\r\n";
  stats.newNotes++;
  await generateWeeklyReport(app, settings, stats);
  assert.equal(file.content.split("## 本周概览").length, 2);
  assert.ok(file.content.endsWith("手写约定\r\n"));

  for (const [index, custom] of ["# 只想写两句话\n## 我想记住的事\n", ""].entries()) {
    template.content = custom;
    const week = { ...stats, weekLabel: "2026-W" + (index + 15) };
    target = await generateWeeklyReport(app, settings, week);
    await generateWeeklyReport(app, settings, week);
    assert.equal(app.vault.getAbstractFileByPath(target).content, custom);
    assert.equal(template.content, custom);
  }
});

test("a report with editor-only handwriting is protected inside the atomic write", async () => {
  const app = openVault(), settings = { ...DEFAULT_SETTINGS }, plugin = inMemoryPlugin();
  await installTemplate(app, "每周回顾");
  const stats = await collectWeeklyStats(app, settings, plugin);
  const target = await generateWeeklyReport(app, settings, stats);
  const file = app.vault.getAbstractFileByPath(target);
  const original = file.content, draft = original + "\n来不及保存的判断";
  const primary = Object.assign(new MarkdownView(), { file, editor: { getValue: () => original }, getMode: () => "source" });
  const other = Object.assign(new MarkdownView(), { file, editor: { getValue: () => draft }, getMode: () => "source" });
  app.workspace = { activeEditor: primary, getLeavesOfType: () => [{ view: primary }, { view: other }] };
  await assert.rejects(generateWeeklyReport(app, settings, { ...stats, newNotes: 51 }), /未保存/);
  assert.equal(file.content, original);
  assert.equal(other.editor.getValue(), draft);
});

test("Chinese default journal and old personal headings share real tasks and index only authored journal text", async () => {
  const app = openVault(), {vault} = app, settings = { ...DEFAULT_SETTINGS, dailyPath: "日志" };
  await vault.createFolder("日志");
  const template = await installTemplate(app, "日记");
  const end = new Date();
  end.setDate(0);
  const month = end.getFullYear() + "-" + String(end.getMonth() + 1).padStart(2, "0");
  const day = n => month + "-" + String(n).padStart(2, "0");
  const makeNote = (n, body) => vault.create("日志/" + day(n) + ".md", body);
  await makeNote(1, "## Tasks\n- [ ] 确认交货日\n- [ ] %% 空占位 %%\n- [ ] [[]]\n## Log\n已收到合同。\n");
  const today = await generateDailyTemplate(app, settings, day(2));
  await makeNote(2, today);
  assert.deepEqual(today.match(/^## .+$/gm), ["## 今日待办", "## 今日记录", "## 今日回看"]);
  assert.equal(today.split("确认交货日").length - 1, 1);
  assert.doesNotMatch(today, /空占位|%% pensea:/);
  assert.equal(today.split("<< [[").length - 1, 1);
  template.content = "\uFEFF---\r\ntype: 日记\r\n---\r\n\r\n## 今日回看\r\n%% 第一行 %%\r\n## 今日待办\r\n## 今日记录\r\n";
  const third = await generateDailyTemplate(app, settings, day(3));
  assert.match(third, /## 今日待办\r\n- \[ \] 确认交货日/);
  await makeNote(3, third + "\r\n### 上午\r\n签妥补充条款。");
  await makeNote(4, "## 记录\n补写会议结论。");
  await archiveMonthlyDaily(app, settings);
  const archive = vault.getAbstractFileByPath(settings.archivePath + "/Daily/" + month + ".md").content;
  const index = archive.split("\n").find(line => line.startsWith("日志索引："));
  assert.ok(index.includes(day(1) + "#Log") && index.includes(day(3) + "#今日记录") && index.includes(day(4) + "#记录"));
  assert.ok(!index.includes(day(2)));
  assert.ok(archive.includes(today));
});
