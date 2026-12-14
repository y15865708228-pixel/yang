globalThis.window = globalThis;
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class TFile {
  constructor(name) {
    this.path = "Inbox/" + name + ".md";
    this.basename = name;
    this.extension = "md";
    this.parent = { path: "Inbox" };
    this.content = name + " 这段笔记包含足够多的正文，通常会触发自动命名。";
  }
}
const obsidian = {
  Plugin: class {}, PluginSettingTab: class {}, ItemView: class {}, Modal: class {},
  FuzzySuggestModal: class {}, Notice: class {}, TFile, addIcon() {},
  normalizePath: path.posix.normalize,
};
const bundle = buildSync({
  loader: { ".md": "text" }, external: ["obsidian"], write: false, bundle: true,
  platform: "node", format: "cjs", stdin: {
    resolveDir: path.join(__dirname, ".."),
    contents: 'export { default as Plugin } from "./src/main"; export { applyWikiEdits } from "./src/wiki/wiki-changes";',
  },
});
const entry = { exports: {} };
compileFunction(bundle.outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, name => name === "obsidian" ? obsidian : require(name),
);
const { Plugin, applyWikiEdits } = entry.exports;

async function openVault(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const plugin = new Plugin();
  const requests = [], renamed = [], listeners = [];
  const target = new TFile("未命名"), other = new TFile("Untitled 1");
  const modify = file => listeners.forEach(fn => fn(file));
  const app = plugin.app = {
    vault: {
      on(name, fn) { if (name === "modify") listeners.push(fn); },
      getAbstractFileByPath: name => [target, other].find(file => file.path === name),
      read: async file => file.content,
      process: async (file, update) => { file.content = update(file.content); modify(file); },
    },
    fileManager: { renameFile: async file => renamed.push(file.path) },
    workspace: { on() {}, onLayoutReady() {}, getLeavesOfType: () => [] },
  };
  for (const method of ["register", "registerView", "registerEvent", "addCommand", "addSettingTab",
    "addRibbonIcon", "registerObsidianProtocolHandler"]) plugin[method] = () => {};
  plugin.loadData = async () => ({});
  await plugin.onload();
  plugin.llmProvider = { chat: async messages => { requests.push(messages[0].content); return "建议标题"; } };
  const tick = async () => { t.mock.timers.tick(10_000); await new Promise(resolve => setImmediate(resolve)); };
  const change = file => ({
    path: file.path, before: file.content, after: '---\nwiki: ["[[Wiki/笔记]]"]\n---\n' + file.content,
  });
  return { plugin, app, requests, renamed, target, other, modify, tick, change };
}

test("Wiki 写回和恢复均不触发自动命名，延迟的 modify 也不发请求，用户继续写作仍生效", async t => {
  const { app, target, requests, renamed, modify, tick, change } = await openVault(t);
  const edit = change(target);
  await applyWikiEdits(app, [edit]);
  await tick();
  modify(target);
  await tick();
  await applyWikiEdits(app, [{ path: edit.path, before: edit.after, after: edit.before }]);
  await tick();
  assert.deepEqual(requests, []);
  assert.deepEqual(renamed, []);
  target.content += "用户新增的段落。";
  modify(target);
  await tick();
  assert.deepEqual(renamed, [target.path]);
  assert.equal(requests.length, 1);
});

test("整理等待备份时取消目标的旧命名任务，其他笔记不受影响", async t => {
  const { app, target, other, requests, renamed, modify, tick, change } = await openVault(t);
  modify(target);
  modify(other);
  await applyWikiEdits(app, [change(target)], undefined, tick);
  await tick();
  assert.deepEqual(renamed, [other.path]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].includes("Untitled 1"));
});

test("整理中断后回滚不触发命名，也不禁用后续人工编辑", async t => {
  const { app, target, other, requests, renamed, modify, tick, change } = await openVault(t);
  const original = target.content;
  const process = app.vault.process;
  app.vault.process = async (file, update) => {
    if (file === other) throw new Error("模拟写入失败");
    await process(file, update);
  };
  await assert.rejects(applyWikiEdits(app, [change(target), change(other)]), /模拟写入失败/);
  assert.equal(target.content, original);
  await tick();
  assert.deepEqual(requests, []);
  target.content += "继续写作";
  modify(target);
  await tick();
  assert.deepEqual(renamed, [target.path]);
});

test("模型响应迟于整理和恢复时，原文即使再次相同也不会被旧任务改名", async t => {
  const { app, plugin, target, modify, renamed, tick, change } = await openVault(t);
  let finish;
  plugin.llmProvider.chat = () => new Promise(resolve => { finish = resolve; });
  modify(target);
  await tick();
  assert.equal(typeof finish, "function");
  const edit = change(target);
  await applyWikiEdits(app, [edit]);
  await applyWikiEdits(app, [{ path: edit.path, before: edit.after, after: edit.before }]);
  assert.equal(target.content, edit.before);
  finish("已过期的标题");
  await tick();
  assert.deepEqual(renamed, []);
});
