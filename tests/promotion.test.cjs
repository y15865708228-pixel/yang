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

// The fixtures use only flat scalar properties. Obsidian supplies the YAML parser at runtime.
function parseYaml(text) {
  const fields = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([\w_]+): *(.*)$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    fields[key] = value.startsWith('"') ? JSON.parse(value) : value;
  }
  return fields;
}
function fieldsOf(file) { return parseYaml(file.content.split(/^---\r?$/m)[1] || ""); }
function note(fields) {
  return ["---", ...Object.entries(fields).map(([k, v]) => k + ": " + JSON.stringify(v)), "---", "handwritten"].join("\r\n");
}

const { outputFiles } = buildSync({
  stdin: {
    resolveDir: path.join(__dirname, ".."),
    contents: 'export * from "./src/sparks/spark-engine"; export { collectWeeklyStats } from "./src/weekly/weekly-report";',
  },
  write: false, bundle: true, format: "cjs", platform: "node", external: ["obsidian"],
});
const entry = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, () => ({ TFile, TFolder, parseYaml, normalizePath: path.posix.normalize }),
);
const { promoteSpark, scanSparks, updateSparkStatus, collectWeeklyStats } = entry.exports;

const settings = { sparksPath: "Sparks", projectsPath: "Work/Projects", dailyPath: "Daily", inboxPath: "Inbox", wikiPath: "Wiki" };
function openVault() {
  const files = new Map();
  const sparks = new TFolder();
  files.set("Sparks", sparks);
  const vault = {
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
  assert.equal(fieldsOf(project).area, 'Work "A"');
  assert.equal(fieldsOf(project).pensea_spark, source.path);
  assert.equal(fieldsOf(source).spark_status, "📋已立项");
  assert.equal(fieldsOf(source).promoted_to, "Work/Projects/Plan");
  assert.ok(source.content.endsWith("handwritten"));
  assert.equal(await promoteSpark(app, settings, card), undefined);
  assert.equal(app.vault.getMarkdownFiles().length, 2);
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
