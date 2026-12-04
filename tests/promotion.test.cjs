const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class TFile {
  constructor(filePath, content) {
    this.path = filePath;
    this.basename = path.posix.basename(filePath, ".md");
    this.extension = "md";
    this.stat = { ctime: Date.now() };
    this.content = content;
  }
}
class TFolder { children = []; }

const { parseYaml, stringifyYaml } = require("./mock-flow-yaml.cjs");
function fieldsOf(file) { return parseYaml(file.content.split(/^---\r?$/m)[1] || ""); }
function note(fields) {
  return ["---", ...Object.entries(fields).map(([k, v]) => k + ": " + JSON.stringify(v)), "---", "handwritten"].join("\r\n");
}

const { outputFiles } = buildSync({
  loader: { ".md": "text" },
  stdin: {
    resolveDir: path.join(__dirname, ".."),
    contents: 'export * from "./src/sparks/spark-engine"; export * from "./src/sparks/flow-notes"; export * from "./src/init/note-properties"; export { collectWeeklyStats } from "./src/weekly/weekly-report";',
  },
  write: false, bundle: true, format: "cjs", platform: "node", external: ["obsidian"],
});
const entry = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, () => ({ TFile, TFolder, Modal: class {}, Notice: class {}, parseYaml, stringifyYaml, moment: require("moment"), normalizePath: path.posix.normalize }),
);
const { captureNote, createProjectRecord, projectStatus, promoteSpark, scanSparks, updateSparkStatus, collectWeeklyStats } = entry.exports;

const settings = { templatesPath: "My/Templates", sparksPath: "Sparks", projectsPath: "Work/Projects", dailyPath: "Daily", inboxPath: "Inbox", wikiPath: "Wiki" };
function openVault() {
  const files = new Map();
  const sparks = new TFolder();
  files.set("Sparks", sparks);
  files.set("My/Templates/项目计划.md", new TFile("My/Templates/项目计划.md", "---\ntype: 项目计划\ntags: [项目]\n---\n\n## 自定验收要求\n项目写一次。\n"));
  const vault = {
    async createFolder(key) { if (files.has(key)) throw Error("occupied"); files.set(key, new TFolder()); },
    getAbstractFileByPath: key => files.get(key) ?? null,
    getMarkdownFiles: () => [...files.values()].filter(f => f instanceof TFile),
    read: async file => file.content,
    async create(key, content) {
      if (files.has(key)) throw Error("occupied");
      const file = new TFile(key, content);
      files.set(key, file);
      if (path.posix.dirname(key) === "Sparks") sparks.children.push(file);
      return file;
    },
  };
  const app = {
    vault,
    metadataCache: { getFileCache: () => null },
    fileManager: {
      async processFrontMatter(file, callback) {
        const fields = fieldsOf(file);
        callback(fields);
        file.content = note(fields);
      },
    },
  };
  return app;
}

test("0.1.4 promoted cards and truly abandoned cards stay distinct on the board and in weekly statistics", async () => {
  const app = openVault();
  const legacy = await app.vault.create("Sparks/Promoted.md", note({ spark_status: "❌已放弃", promoted_to: "1-Projects/Promoted" }));
  const abandoned = await app.vault.create("Sparks/Abandoned.md", note({ spark_status: "❌已放弃" }));
  await app.vault.create("Sparks/Empty.md", note({ spark_status: "❌已放弃", promoted_to: "   " }));
  // Cover both the metadata-cache path and the CRLF fallback used before indexing completes.
  app.metadataCache.getFileCache = file => file === abandoned ? { frontmatter: fieldsOf(file) } : null;
  const original = legacy.content;
  const cards = await scanSparks(app, settings);
  assert.deepEqual(cards.map(card => card.status), ["📋已立项", "❌已放弃", "❌已放弃"]);
  const plugin = { loadData: async () => ({}), readPluginData: async () => ({}) };
  const stats = await collectWeeklyStats(app, settings, plugin);
  assert.equal(stats.sparkTransitions["📋已立项"], 1);
  assert.equal(stats.sparkTransitions["❌已放弃"], 2);
  assert.equal(legacy.content, original);

  await updateSparkStatus(app, legacy.path, "❌已放弃");
  assert.equal((await scanSparks(app, settings))[0].status, "❌已放弃");
  assert.equal(fieldsOf(legacy).promoted_to, "1-Projects/Promoted");
});

test("a 0.1.4 spark title containing unescaped quotes stays visible before metadata indexing", async () => {
  const app = openVault();
  const content = '---\nspark_status: ❌已放弃\ntitle: "项目叫作 "Alpha""\npromoted_to: 1-Projects/Alpha\n---\n手写正文\n';
  const source = await app.vault.create("Sparks/Alpha.md", content);
  app.metadataCache.getFileCache = () => ({ frontmatter: {} });
  const [card] = await scanSparks(app, settings);
  assert.equal(card?.title, '项目叫作 "Alpha"');
  assert.equal(card.status, "📋已立项");
  assert.equal(source.content, content);
});

test("stagnation counts local calendar days since the last transition or later note edit; old cards stay intact", async () => {
  const app = openVault();
  const today = new Date();
  function daysAgo(n) {
    return new Date(today.getFullYear(), today.getMonth(), today.getDate() - n, 12);
  }
  function stamp(n) {
    const d = daysAgo(n);
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
  }
  const dates = { spark_status: "🔥孵化中", created: stamp(32), updated: stamp(1) };
  const recent = await app.vault.create("Sparks/已推进.md", note(dates));
  const edited = await app.vault.create("Sparks/补了正文.md", note({ ...dates, updated: stamp(10) }));
  edited.stat.ctime = daysAgo(20).getTime();
  edited.stat.mtime = daysAgo(2).getTime();
  const imported = await app.vault.create("Sparks/刚导入.md", note({ ...dates, updated: "无日期" }));
  imported.stat.mtime = imported.stat.ctime;
  const [r, e, i] = await scanSparks(app, settings);
  assert.deepEqual([r.staleDays, e.staleDays, i.staleDays], [1, 2, 32]);
  imported.stat.mtime = imported.stat.ctime + 60_000;
  assert.equal((await scanSparks(app, settings)).find(s => s.filePath === imported.path).staleDays, 0);
  assert.equal(recent.content, note(dates));
  await updateSparkStatus(app, recent.path, "🔥孵化中");
  assert.equal(fieldsOf(recent).updated, stamp(1));
  await updateSparkStatus(app, recent.path, "✅准备好");
  assert.equal(fieldsOf(recent).updated, stamp(0));
  assert.equal((await scanSparks(app, settings))[0].staleDays, 0);
});

test("promoting records the configured project once, even on simultaneous or stale clicks", async () => {
  const app = openVault();
  const source = await app.vault.create("Sparks/Plan.md", note({ title: "Plan", spark_status: "✅准备好", area: 'Work "A"' }));
  const [card] = await scanSparks(app, settings);
  await Promise.all([promoteSpark(app, settings, card), promoteSpark(app, settings, card)]);
  const project = app.vault.getAbstractFileByPath("Work/Projects/Plan.md");
  assert.ok(project);
  assert.equal(fieldsOf(project).area, undefined); // Legacy free text is not an invented area link.
  assert.deepEqual(fieldsOf(project).source, ["[[Sparks/Plan]]"]);
  assert.match(project.content, /自定验收要求/);
  assert.equal(fieldsOf(source).spark_status, "📋已立项");
  assert.deepEqual(fieldsOf(source).project, ["[[Work/Projects/Plan]]"]);
  assert.ok(source.content.endsWith("handwritten"));
  assert.equal(await promoteSpark(app, settings, card), undefined);
  assert.equal(app.vault.getMarkdownFiles().length, 3);
});

test("a retry completes a partial promotion, preserving edits and refusing an unrelated same-name project", async () => {
  const app = openVault();
  const source = await app.vault.create("Sparks/Plan.md", note({ spark_status: "✅准备好" }));
  const [card] = await scanSparks(app, settings);
  const save = app.fileManager.processFrontMatter;
  app.fileManager.processFrontMatter = async () => { throw Error("fixture write failure"); };
  await assert.rejects(promoteSpark(app, settings, card), /fixture write failure/);
  assert.equal(fieldsOf(source).spark_status, "✅准备好");
  const project = app.vault.getAbstractFileByPath("Work/Projects/Plan.md");
  project.content += "\nhand-edited after creation";
  app.fileManager.processFrontMatter = save;
  assert.equal(await promoteSpark(app, settings, card), project);
  assert.match(project.content, /hand-edited after creation$/);
  assert.equal(fieldsOf(source).spark_status, "📋已立项");

  const other = await app.vault.create("Sparks/Other.md", note({ title: "Plan", spark_status: "✅准备好" }));
  const otherCard = (await scanSparks(app, settings)).find(c => c.filePath === other.path);
  const before = project.content;
  await assert.rejects(promoteSpark(app, settings, otherCard), /同名项目/);
  assert.equal(project.content, before);
  assert.equal(fieldsOf(other).spark_status, "✅准备好");
});

test("selection and board use the same live spark template; only selection links the real source", async () => {
  const app = openVault();
  const prior = await app.vault.create("Inbox/访谈引言.md", "原文");
  const custom = await app.vault.create("My/Templates/灵感卡片.md",
    '---\ntype: 灵感卡片\ncaption: "{{title}}"\nsource: []\n---\n\n## 我自己的捕获栏\n%% pensea:捕获内容 %%\n');
  const selected = ' 他说: "可以" \n其余原文和 {{date}} 均保留。 ';
  const spark = await captureNote(app, settings, "灵感卡片", selected, prior);
  assert.deepEqual(fieldsOf(spark).source, ["[[Inbox/访谈引言]]"]);
  assert.equal(fieldsOf(spark).caption, '他说: "可以"');
  assert.match(spark.content, /## 我自己的捕获栏/);
  assert.ok(spark.content.includes(selected));
  assert.equal(spark.content.split(selected).length, 2);
  assert.equal(prior.content, "原文");

  custom.content = "---\ntype: 灵感卡片\n---\n\n## 不使用插槽\n";
  const quick = await captureNote(app, settings, "灵感卡片", " 直接输入 ");
  assert.match(quick.content, /## 不使用插槽/);
  assert.equal(quick.content.split(" 直接输入 ").length, 2);
  assert.equal(fieldsOf(quick).source, undefined);
});

test("project retrospectives and concept cards keep the whole original chain and reject independent same names", async () => {
  const app = openVault();
  const { vault } = app;
  await vault.create("My/Templates/项目复盘.md", "---\ntype: 项目复盘\nproject: []\n---\n\n## 实际结果\n");
  await vault.create("My/Templates/概念卡片.md", "---\ntype: 概念卡片\nreview_stage: 费曼\nsource: []\n---\n\n## 可复用结论\n%% pensea:捕获内容 %%\n");
  await vault.create("My/Templates/会议记录.md", "---\ntype: 会议记录\nproject: []\n---\n\n## 待办跟进\n");
  const area = await vault.create("Areas/访谈.md", "我的领域");
  const source = await vault.create("Sparks/定义结果.md", note({ type: "灵感卡片", stage: "准备好", area: "[[Areas/访谈.md|访谈]]" }));
  const [spark] = await scanSparks(app, settings);
  assert.equal(spark.status, "✅准备好");
  const project = await promoteSpark(app, settings, spark);
  assert.deepEqual(fieldsOf(project).source, ["[[Sparks/定义结果]]"]);
  assert.deepEqual(fieldsOf(project).area, ["[[Areas/访谈]]"]);
  assert.equal(projectStatus(fieldsOf(project)), "规划");
  assert.equal(projectStatus({ type: "项目计划", stage: "规划", status: "进行中" }), "进行中");
  assert.deepEqual(fieldsOf(source).project, ["[[Work/Projects/定义结果]]"]);

  const [first, second] = await Promise.all([createProjectRecord(app, settings, project, "项目复盘"), createProjectRecord(app, settings, project, "项目复盘")]);
  assert.equal(first, second);
  first.content += "第一次手写的反思";
  assert.equal(await createProjectRecord(app, settings, project, "项目复盘"), first);
  assert.ok(first.content.endsWith("第一次手写的反思"));
  assert.deepEqual(fieldsOf(first).project, ["[[Work/Projects/定义结果]]"]);
  assert.deepEqual(fieldsOf(first).area, ["[[Areas/访谈]]"]);
  assert.equal(projectStatus(fieldsOf(project)), "规划");
  const concept = await captureNote(app, settings, "概念卡片", "先明确需求，再设计验收。", first);
  assert.equal(concept.path, "Inbox/先明确需求，再设计验收。.md");
  assert.equal(fieldsOf(concept).review_stage, "费曼");
  assert.deepEqual(fieldsOf(concept).source, ["[[Work/Projects/定义结果 复盘]]"]);
  assert.match(concept.content, /## 可复用结论/);
  const meeting = await createProjectRecord(app, settings, project, "会议记录");
  assert.deepEqual(fieldsOf(meeting).project, ["[[Work/Projects/定义结果]]"]);
  assert.match(meeting.content, /## 待办跟进/);

  const independent = await vault.create("Other/定义结果.md", note({ type: "项目计划", status: "进行中" }));
  const unrelated = await vault.create("Other/定义结果 复盘.md", note({ type: "项目复盘", project: ["[[Work/Projects/定义结果]]"] }));
  app.metadataCache.getFileCache = file => ({ frontmatter: fieldsOf(file) });
  await assert.rejects(createProjectRecord(app, settings, independent, "项目复盘"), /同名/);
  assert.equal(fieldsOf(unrelated).project[0], "[[Work/Projects/定义结果]]");
  assert.equal(area.content, "我的领域");
});

test("an ambiguous legacy area never creates a false link; legacy promotion origins still permit retry", async () => {
  const app = openVault();
  await app.vault.create("Areas/管理.md", "一");
  await app.vault.create("Archive/管理.md", "二");
  const source = await app.vault.create("Sparks/旧卡.md", note({ type: "灵感卡片", stage: "准备好", area: "管理" }));
  const [card] = await scanSparks(app, settings);
  const partial = await app.vault.create("Work/Projects/旧卡.md", note({ type: "项目计划", status: "进行中", pensea_spark: source.path }));
  assert.equal(await promoteSpark(app, settings, card), partial);
  assert.equal(fieldsOf(partial).pensea_spark, source.path);
  assert.deepEqual(fieldsOf(source).project, ["[[Work/Projects/旧卡]]"]);
});

test("project commands refuse template files and nested templates but accept a similar sibling directory", async () => {
  const app = openVault();
  const { vault } = app;
  const factory = vault.getAbstractFileByPath("My/Templates/项目计划.md");
  const nested = await vault.create("My/Templates/团队/另一份原稿.md", note({ type: "项目计划" }));
  for (const kind of ["项目复盘", "会议记录"]) {
    await vault.create("My/Templates/" + kind + ".md", note({ type: kind }));
  }
  const sibling = await vault.create("My/Templates-old/实际项目.md", note({ type: "项目计划" }));
  const filesBefore = vault.getMarkdownFiles().map(f => f.path);
  for (const file of [factory, nested]) {
    for (const kind of ["项目复盘", "会议记录"]) {
      await assert.rejects(createProjectRecord(app, settings, file, kind), /实际的项目计划/);
    }
  }
  assert.deepEqual(vault.getMarkdownFiles().map(f => f.path), filesBefore);
  for (const kind of ["项目复盘", "会议记录"]) {
    const record = await createProjectRecord(app, settings, sibling, kind);
    assert.ok(record.path.startsWith("My/Templates-old/"));
    assert.deepEqual(fieldsOf(record).project, ["[[My/Templates-old/实际项目]]"]);
  }
});

test("立项链接按真实目标解析别名、已移动项目和旧 promoted_to，跳过模板及失效关联", async () => {
  const app = openVault();
  app.metadataCache.getFileCache = file => ({ frontmatter: fieldsOf(file) });
  const moved = await app.vault.create("归档区/新计划.md", note({ type: "项目计划" }));
  const old = await app.vault.create("Work/Projects/历史项目.md", "旧版项目正文");
  const manual = await app.vault.create("资料/手工关联项目.md", note({ type: "项目计划", source: ["[[访谈资料]]"] }));
  await app.vault.create("Sparks/手工关联.md", note({ spark_status: "📋已立项", project: ["[[资料/手工关联项目]]"] }));
  await app.vault.create("Sparks/新灵感.md", note({ spark_status: "📋已立项",
    project: ["[[已删除]]", "[[归档区/新计划|旧名]]"] }));
  await app.vault.create("Sparks/旧灵感.md", note({ spark_status: "❌已放弃", promoted_to: old.path }));
  await app.vault.create("Sparks/模板链接.md", note({ spark_status: "📋已立项", project: ["[[My/Templates/项目计划]]"] }));
  const paths = Object.fromEntries((await scanSparks(app, settings)).map(s => [s.title, s.projectPath]));
  assert.deepEqual(paths, { 手工关联: manual.path, 新灵感: moved.path, 旧灵感: old.path, 模板链接: undefined });
});

test("立项项目改名后使用唯一反向来源，忽略占用旧路径的项目、模板和歧义", async () => {
  const app = openVault();
  const add = (name, fm) => app.vault.create(name, note(fm));
  const spark = (name, relation) => add("Sparks/" + name + ".md", { spark_status: "📋已立项", ...relation });
  const first = await spark("旧灵感", { promoted_to: "Work/Projects/旧路径" });
  await spark("新灵感", { project: ["[[Work/Projects/旧路径]]"] });
  const conflict = await spark("双重来源", { project: ["[[Work/Projects/旧路径]]"] });
  await spark("原项目已删除", { promoted_to: "Work/Projects/旧路径" });
  const legacy = await add("Archive/重命名计划.md", { type: "项目计划", pensea_spark: first.path });
  const modern = await add("My/Templates-old/新版项目.md", { type: "项目计划", source: ["[[新灵感|原文]]"] });
  await add("My/Templates/嵌套/复制计划.md", { type: "项目计划", pensea_spark: first.path });
  await add("Archive/冒充.md", { type: "会议记录", source: ["[[新灵感]]"] });
  await add("Work/Projects/旧路径.md", { type: "项目计划" });
  await add("Work/Projects/甲.md", { type: "项目计划", pensea_spark: conflict.path });
  await add("Work/Projects/乙.md", { type: "项目计划", source: ["[[双重来源]]"] });
  app.metadataCache.getFileCache = f => ({ frontmatter: fieldsOf(f) });
  const all = app.vault.getMarkdownFiles;
  let enumerations = 0;
  app.vault.getMarkdownFiles = () => { enumerations++; return all(); };
  const cards = await scanSparks(app, settings);
  assert.deepEqual(Object.fromEntries(cards.map(s => [s.title, s.projectPath])), {
    旧灵感: legacy.path, 新灵感: modern.path, 双重来源: undefined, 原项目已删除: undefined,
  });
  assert.equal(enumerations, 1);
});
