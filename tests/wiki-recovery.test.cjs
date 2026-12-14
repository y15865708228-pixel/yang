const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class TFile {
  constructor(name, text) { this.path = name; this.text = text; }
}

const bundle = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, ".."), contents:
    'export * from "./src/wiki/organize-backup"; export * from "./src/wiki/wiki-changes";' },
  bundle: true, write: false, platform: "node", format: "cjs", loader: { ".md": "text" },
  supported: { "dynamic-import": false }, external: ["obsidian"],
}).outputFiles[0].text;

function harness(vaultName = "copy", modern = true) {
  const obsidian = { TFile, Modal: class {}, MarkdownView: class {},
    normalizePath: path.posix.normalize, requireApiVersion: () => modern };
  const entry = { exports: {} };
  compileFunction(bundle, ["module", "exports", "require"])(entry, entry.exports, name => {
    assert.equal(name, "obsidian");
    return obsidian;
  });
  const data = { srsData: { card: 2 }, llm: { model: "test" } };
  const plugin = {
    async readPluginData() { return structuredClone(data); },
    async updatePluginData(update) {
      const next = structuredClone(data);
      if (await update(next) === false) return;
      for (const key of Object.keys(data)) delete data[key];
      Object.assign(data, structuredClone(next));
    },
  };
  const files = new Map();
  const app = { vault: { getName: () => vaultName,
    getAbstractFileByPath: name => files.get(name) ?? null,
    read: async file => file.text,
    process: async (file, fn) => { file.text = fn(file.text); },
    create: async (name, text) => { files.set(name, new TFile(name, text)); },
  }, fileManager: { trashFile: async file => files.delete(file.path) } };
  const change = (name, before, after) => {
    if (before !== null) files.set(name, new TFile(name, before));
    return { path: name, before, after };
  };
  return { ...entry.exports, app, change, files, plugin, data };
}

test("plugin storage restores exact bytes, preserves settings, and protects newer edits", async () => {
  const h = harness();
  const before = "手写说明\r\n初稿\r\n";
  const changes = [h.change("目录.md", before, "第二稿\n"), h.change("新页.md", null, "新建\n")];
  assert.equal(await h.latestOrganizationBackup(h.app, h.plugin), null);
  await h.applyWikiEdits(h.app, changes, undefined, () => h.saveOrganizationBackup(h.app, h.plugin, changes));
  assert.deepEqual(h.data.srsData, { card: 2 });
  assert.deepEqual(h.data.llm, { model: "test" });
  const snapshot = await h.latestOrganizationBackup(h.app, h.plugin);
  assert.equal(snapshot.entries[0].suffix, 1);
  assert.equal(snapshot.entries[0].original, before.slice(0, -1));
  await assert.rejects(h.restoreOrganizationBackup(harness("other").app, snapshot), /其他笔记库/);
  h.files.get("目录.md").text = "整理后的编辑";
  await assert.rejects(h.restoreOrganizationBackup(h.app, snapshot), /新编辑/);
  assert.equal(h.files.get("新页.md").text, "新建\n");
  h.files.get("目录.md").text = changes[0].after;
  assert.equal(await h.restoreOrganizationBackup(h.app, snapshot), 2);
  assert.equal(h.files.get("目录.md").text, before);
  assert.equal(h.files.has("新页.md"), false);
  assert.equal(await h.restoreOrganizationBackup(h.app, snapshot), 0);
});

test("only the latest compact diff survives a reload on either platform", async () => {
  const h = harness();
  const tail = "\n同一篇手写笔记".repeat(200);
  for (const [from, to] of [["前", "中"], ["中", "后"]]) {
    const change = h.change("笔记.md", "开头" + from + tail, "开头" + to + tail);
    await h.applyWikiEdits(h.app, [change], undefined, () => h.saveOrganizationBackup(h.app, h.plugin, [change]));
  }
  const reloaded = harness();
  Object.assign(reloaded.data, JSON.parse(JSON.stringify(h.data)));
  assert.deepEqual(Object.keys(h.data).sort(), ["llm", "srsData", "wikiRecovery"]);
  assert.ok(!JSON.stringify(h.data).includes("同一篇手写笔记"));
  const snapshot = await reloaded.latestOrganizationBackup(reloaded.app, reloaded.plugin);
  assert.equal(snapshot.entries[0].original, "中");
  await assert.rejects(h.restoreOrganizationBackup(h.app, { ...snapshot, entries: [
    { ...snapshot.entries[0], original: "损坏" },
  ] }), /校验失败/);
  assert.equal(await h.restoreOrganizationBackup(h.app, snapshot), 1);
  assert.equal(h.files.get("笔记.md").text, "开头中" + tail);
});

test("backup failure writes nothing; a concurrent edit midway through a batch survives rollback", async () => {
  const h = harness();
  const changes = [h.change("甲.md", "一", "二"), h.change("乙.md", "一", "二")];
  await assert.rejects(h.applyWikiEdits(h.app, changes, undefined, async () => { throw Error("disk full"); }), /disk full/);
  assert.equal(h.files.get("甲.md").text, "一");
  const process = h.app.vault.process;
  h.app.vault.process = async (file, fn) => {
    if (file.path === "乙.md") file.text = "用户正在修改";
    await process(file, fn);
  };
  await assert.rejects(h.applyWikiEdits(h.app, changes), /重新预览/);
  assert.equal(h.files.get("甲.md").text, "一");
  assert.equal(h.files.get("乙.md").text, "用户正在修改");
});

test("older Obsidian preserves a generated file throughout restore, including edits made during a deletion prompt", async () => {
  const h = harness("old-version", false);
  const item = h.change("整理建的索引.md", "# 自动索引", null);
  let prompted = 0;
  h.app.fileManager.promptForDeletion = async () => { prompted++; return true; };
  await assert.rejects(h.applyWikiEdits(h.app, [item]), /移入回收站/);
  assert.equal(prompted, 0);
  h.app.workspace = { activeEditor: { file: h.files.get(item.path), editor: { getValue: () => "用户新草稿" } } };
  await assert.rejects(h.applyWikiEdits(h.app, [item]), /未保存/);
  delete h.app.workspace;
  assert.equal(h.files.get(item.path).text, item.before);
  const old = h.change("另一篇笔记.md", "整理过", "恢复目标");
  const hash = h.contentHash;
  const snapshot = { vault: "old-version", entries: [
    { path: old.path, beforeHash: await hash(old.after), afterHash: await hash(old.before), original: old.after, prefix: 0, suffix: 0 },
    { path: item.path, beforeHash: null, afterHash: await hash(item.before), original: "", prefix: 0, suffix: 0 },
  ] };
  await assert.rejects(h.restoreOrganizationBackup(h.app, snapshot), /移入回收站/);
  assert.equal(h.files.get(old.path).text, old.before);
  h.files.delete(item.path);
  assert.equal(await h.restoreOrganizationBackup(h.app, snapshot), 1);
  assert.equal(h.files.get(old.path).text, old.after);
});

test("a rejected or unverifiable snapshot prevents any vault edit", async () => {
  for (const broken of ["throw", "lost"]) {
    const h = harness();
    const changes = [h.change("甲.md", "正文", "更改")];
    h.plugin.updatePluginData = async () => { if (broken === "throw") throw Error("quota"); };
    await assert.rejects(h.applyWikiEdits(h.app, changes, undefined,
      () => h.saveOrganizationBackup(h.app, h.plugin, changes)), /quota|校验失败/);
    assert.equal(h.files.get("甲.md").text, "正文");
  }
});

test("recovery refuses foreign, malformed and out-of-vault snapshots", async () => {
  const h = harness();
  const changes = [h.change("甲.md", "正文", "更改")];
  await h.saveOrganizationBackup(h.app, h.plugin, changes);
  const snapshot = await h.latestOrganizationBackup(h.app, h.plugin);
  for (const invalid of [
    { ...snapshot, vault: "another" },
    { ...snapshot, entries: [{ ...snapshot.entries[0], path: "../甲.md" }] },
    { ...snapshot, entries: [{ ...snapshot.entries[0], afterHash: "broken" }] },
  ]) {
    h.data.wikiRecovery = invalid;
    await assert.rejects(h.latestOrganizationBackup(h.app, h.plugin), /快照/);
  }
});

test("cancel during snapshot save preserves the previous undo point and unrelated data", async () => {
  const h = harness();
  const initial = [h.change("初.md", "A", "B")];
  await h.applyWikiEdits(h.app, initial, undefined, () => h.saveOrganizationBackup(h.app, h.plugin, initial));
  const original = structuredClone(h.data.wikiRecovery);
  const changes = [h.change("新.md", "一", "二")];
  let open = true;
  await assert.rejects(h.applyWikiEdits(h.app, changes, () => {
    if (!open) throw Error("已关闭");
  }, async () => {
    const undo = await h.saveOrganizationBackup(h.app, h.plugin, changes);
    h.data.srsData.card++;
    open = false;
    return undo;
  }), /已关闭/);
  assert.deepEqual(h.data.wikiRecovery, original);
  assert.equal(h.data.srsData.card, 3);
  assert.equal(h.files.get("新.md").text, "一");
  assert.equal(await h.restoreOrganizationBackup(h.app, h.data.wikiRecovery), 1);
  assert.equal(h.files.get("初.md").text, "A");
});
