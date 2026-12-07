const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class FileSystemAdapter {
  constructor(root) { this.root = root; }
  getBasePath() { return this.root; }
}
class TFile {
  constructor(name, text) { this.path = name; this.text = text; }
}

const bundle = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, ".."), contents:
    'export * from "./src/wiki/organize-backup"; export * from "./src/wiki/wiki-changes";' },
  bundle: true, write: false, platform: "node", format: "cjs", loader: { ".md": "text" },
  supported: { "dynamic-import": false }, external: ["obsidian"],
}).outputFiles[0].text;

function harness(home, vaultRoot, desktop = true, modern = true) {
  const obsidian = { TFile, FileSystemAdapter, Modal: class {}, MarkdownView: class {},
    Platform: { isDesktop: desktop, isDesktopApp: desktop }, normalizePath: path.posix.normalize, requireApiVersion: () => modern };
  const entry = { exports: {} };
  compileFunction(bundle, ["module", "exports", "require"])(entry, entry.exports, name =>
    name === "obsidian" ? obsidian : name === "os" ? {platform: () => "linux", homedir: () => home} : require(name));
  const files = new Map();
  const app = { vault: { adapter: new FileSystemAdapter(vaultRoot),
    getAbstractFileByPath: name => files.get(name) ?? null,
    read: async file => file.text,
    process: async (file, fn) => { file.text = fn(file.text); },
    create: async (name, text) => { files.set(name, new TFile(name, text)); },
  }, fileManager: { trashFile: async file => files.delete(file.path) } };
  const change = (name, before, after) => {
    if (before !== null) files.set(name, new TFile(name, before));
    return { path: name, before, after };
  };
  return { ...entry.exports, app, change, files };
}

function deviceStore() {
  const data = new Map();
  const db = { close() {}, transaction() {
    const tx = { objectStore() { return {
      get(key) { return { result: data.get(key) }; },
      put(value, key) { data.set(key, value); return { result: key }; },
    }; } };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  }};
  return { data, open() {
    const req = { result: db };
    queueMicrotask(() => req.onsuccess());
    return req;
  }};
}

test("desktop stores validated preimages outside the vault and restores the exact source bytes", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pensea-backup-test-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const vault = path.join(tmp, "vault");
  await fs.mkdir(vault);
  const h = harness(path.join(tmp, "home"), vault);
  const before = "手写说明\r\n初稿\r\n";
  const changes = [h.change("目录.md", before, "第二稿\n"), h.change("新页.md", null, "新建\n")];
  let saved;
  await h.applyWikiEdits(h.app, changes, undefined, async () => { saved = await h.saveOrganizationBackup(h.app, changes); });
  assert.equal(path.relative(vault, saved).split(path.sep)[0], "..");
  const stored = JSON.parse(await fs.readFile(saved, "utf8"));
  assert.equal(stored.entries[0].original, before);
  assert.deepEqual(await fs.readdir(vault), []);
  const snapshot = await h.latestOrganizationBackup(h.app);
  h.files.get("目录.md").text = "整理后的编辑";
  await assert.rejects(h.restoreOrganizationBackup(h.app, snapshot), /新编辑/);
  assert.equal(h.files.get("新页.md").text, "新建\n");
  h.files.get("目录.md").text = changes[0].after;
  assert.equal(await h.restoreOrganizationBackup(h.app, snapshot), 2);
  assert.equal(h.files.get("目录.md").text, before);
  assert.equal(h.files.has("新页.md"), false);
  assert.equal(await h.restoreOrganizationBackup(h.app, snapshot), 0);
});

test("device recovery keeps just the latest compact patch and validates it before writing", async t => {
  const idb = deviceStore();
  const previous = global.window;
  global.window = { indexedDB: idb };
  t.after(() => { if (previous === undefined) delete global.window; else global.window = previous; });
  const h = harness("", "device vault", false);
  const tail = "\n同一篇手写笔记".repeat(200);
  for (const [from, to] of [["前", "中"], ["中", "后"]]) {
    const change = h.change("笔记.md", "开头" + from + tail, "开头" + to + tail);
    await h.applyWikiEdits(h.app, [change], undefined, () => h.saveOrganizationBackup(h.app, [change]));
  }
  assert.equal(idb.data.size, 1);
  const snapshot = await h.latestOrganizationBackup(h.app);
  assert.equal(snapshot.entries[0].original, "中");
  await assert.rejects(h.restoreOrganizationBackup(h.app, { ...snapshot, entries: [
    { ...snapshot.entries[0], original: "损坏" },
  ] }), /校验失败/);
  assert.equal(await h.restoreOrganizationBackup(h.app, snapshot), 1);
  assert.equal(h.files.get("笔记.md").text, "开头中" + tail);
});

test("backup failure writes nothing; a concurrent edit midway through a batch survives rollback", async () => {
  const h = harness("", "copy");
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
  const h = harness("", "old-version", true, false);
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
