const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class TFolder {
  constructor(path, parent) { this.path = path; this.parent = parent; this.children = []; }
}
class TFile {
  constructor(path, parent, text, ctime) {
    this.path = path; this.parent = parent; this.text = text; this.stat = { ctime };
  }
  get name() { return path.posix.basename(this.path); }
  get basename() { return path.posix.basename(this.path, ".md"); }
  get extension() { return "md"; }
}
function parseYaml(yaml) {
  const fields = {};
  for (const match of yaml.matchAll(/^([\w_]+):[ \t]*(.*)$/gm)) {
    const [, key, raw] = match;
    if (raw[0] === '"' || raw[0] === "[") fields[key] = JSON.parse(raw);
    else fields[key] = raw;
  }
  return fields;
}
function properties(file) {
  return parseYaml(/^---\r?\n([\s\S]*?)\r?\n---/.exec(file.text)?.[1] ?? "");
}
const obsidian = { TFile, TFolder, MarkdownView: class {}, Modal: class {}, Notice: class {},
  normalizePath: path.posix.normalize, parseYaml };
const build = buildSync({
  stdin: { resolveDir: path.join(__dirname, ".."), contents: 'export * from "./src/wiki/ingest"; export * from "./src/wiki/query";' },
  write: false, loader: { ".md": "text" }, bundle: true, platform: "node", format: "cjs", external: ["obsidian"],
});
const entry = { exports: {} };
compileFunction(build.outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, name => name === "obsidian" ? obsidian : require(name),
);
const { processInbox, wikiAnswerText, queryWiki } = entry.exports;

async function sandbox() {
  const root = new TFolder("", null), files = new Map([["", root]]);
  function parentOf(name) { const dir = path.posix.dirname(name); return files.get(dir === "." ? "" : dir); }
  function add(item) {
    assert.ok(!files.has(item.path), "already exists: " + item.path);
    assert.ok(item.parent instanceof TFolder, "missing parent for " + item.path);
    item.parent.children.push(item);
    files.set(item.path, item);
    return item;
  }
  const vault = {
    getAbstractFileByPath: p => files.get(p) ?? null,
    getMarkdownFiles: () => [...files.values()].filter(f => f instanceof TFile),
    createFolder: async p => add(new TFolder(p, parentOf(p))),
    create: async (p, text) => add(new TFile(p, parentOf(p), text, files.size + 100)),
    read: async f => f.text, cachedRead: async f => f.text,
    process: async (f, fn) => { f.text = fn(f.text); },
  };
  const app = {
    vault,
    fileManager: { async renameFile(file, dest) {
      assert.ok(!files.has(dest));
      files.delete(file.path);
      file.parent.children = file.parent.children.filter(f => f !== file);
      file.path = dest; file.parent = parentOf(dest); add(file);
    } },
    metadataCache: {
      getFileCache: file => ({ frontmatter: properties(file) }),
      getFirstLinkpathDest(name) {
        const exact = files.get(name.endsWith(".md") ? name : name + ".md");
        if (exact) return exact;
        const matches = vault.getMarkdownFiles().filter(f => f.basename === name);
        return matches.length === 1 ? matches[0] : null;
      },
    },
  };
  const settings = { wikiPath: "Wiki", inboxPath: "Inbox", resourcesPath: "资料", projectsPath: "项目", areasPath: "领域" };
  for (const folder of ["Inbox", "Wiki"]) await vault.createFolder(folder);
  const index = await vault.create("Wiki/index.md", "手写索引简介");
  const log = await vault.create("Wiki/log.md", "手写日志简介");
  const prompts = [];
  const provider = { async chat(messages) {
    prompts.push(messages[0].content);
    return JSON.stringify({ para_type: "resource", para_category: "研究", tags: [], relatedConcepts: [],
      summary: "访谈优先验证实际经历。", wikiTitle: "访谈证据" });
  } };
  return { app, settings, provider, prompts, index, log, vault, ingest: () => processInbox(app, settings, provider) };
}
function records(vault) {
  return vault.getMarkdownFiles().filter(f => f.path.startsWith("Wiki/") && properties(f).pensea_ingest);
}
const markers = text => (text.match(/<!-- pensea:ingest /g) ?? []).length;

test("concurrent inbox commands skip template-only notes, keep handwritten pages, and link each distinct source after filing", async () => {
  const { app, settings, vault, provider, prompts, index, log, ingest } = await sandbox();
  const blank = await vault.create("Inbox/空概念.md", "---\ntype: 概念卡片\nreview_stage: 费曼\n---\n## 定义\n%% 私密提示 %%\n- [ ]\n[[]]\n问题::答案");
  const first = await vault.create("Inbox/记录甲.md", "---\ninternal: 隐藏前言\n---\n## 现场证据\n先询问最近一次经历。 %% 私密提示 %%\n- [ ]\n问题::答案");
  const second = await vault.create("Inbox/记录乙.md", "另外记录当时的时间和人。");
  const original = await vault.create("Wiki/访谈证据.md", "已有手写知识保持原样。");
  const [a, b] = await Promise.all([ingest(), processInbox(app, settings, provider)]);
  assert.equal(a.length, 2);
  assert.deepEqual(a, b);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(text => !/私密提示|隐藏前言|问题::答案|- \[ \]/.test(text)));
  assert.ok(prompts.some(text => text.includes("最近一次经历")));
  assert.equal(original.text, "已有手写知识保持原样。");
  assert.equal(blank.path, "Inbox/空概念.md");
  const pages = records(vault);
  assert.equal(pages.length, 2);
  for (const source of [first, second]) {
    assert.equal(source.parent.path, "资料/研究");
    const target = source.path.slice(0, -3);
    const page = pages.find(f => properties(f).source.includes("[[" + target + "]]"));
    assert.ok(page);
    assert.equal(app.metadataCache.getFirstLinkpathDest(target), source);
    assert.ok(index.text.includes("[[" + page.path.slice(0, -3) + "]]"));
  }
  assert.ok(index.text.startsWith("手写索引简介"));
  assert.ok(log.text.startsWith("手写日志简介"));
  assert.deepEqual(await ingest(), []);
  assert.equal(prompts.length, 2);
  assert.equal(markers(index.text), 2);
  assert.equal(markers(log.text), 2);
});

test("a failed move after indexing can be retried without a second provider call or duplicate wiki entries", async () => {
  const { app, settings, vault, prompts, index, log, ingest } = await sandbox();
  const note = await vault.create("Inbox/记录.md", "确认了当时的交付时间。");
  const move = app.fileManager.renameFile;
  app.fileManager.renameFile = async () => { throw Error("模拟文件暂时被占用"); };
  assert.deepEqual(await ingest(), []);
  assert.equal(note.path, "Inbox/记录.md");
  const [published] = records(vault);
  assert.ok(published);
  published.text += "\n## 手写回顾\n这段需要保留。\n";
  settings.resourcesPath = "新的资源目录";
  app.fileManager.renameFile = move;
  assert.equal((await ingest()).length, 1);
  assert.equal(note.path, "资料/研究/记录.md");
  assert.equal(prompts.length, 1);
  assert.deepEqual(records(vault), [published]);
  assert.ok(published.text.endsWith("这段需要保留。\n"));
  assert.deepEqual(properties(published).source, ["[[资料/研究/记录]]"]);
  assert.equal(markers(index.text), 1);
  assert.equal(markers(log.text), 1);
});

test("moving an Inbox source during its last read prevents sending its text", async () => {
  const { app, vault, prompts, ingest } = await sandbox();
  await vault.createFolder("其他");
  const note = await vault.create("Inbox/变动.md", "这篇稿子已移出 Inbox。");
  const read = vault.read;
  let reads = 0;
  vault.read = async file => {
    if (file === note && ++reads === 2) await app.fileManager.renameFile(file, "其他/变动.md");
    return read(file);
  };
  assert.deepEqual(await ingest(), []);
  assert.equal(prompts.length, 0);
  assert.equal(note.path, "其他/变动.md");
});

test("wiki queries hide note instructions and copy only visible, resolvable wiki citations", async () => {
  const { app, settings, vault } = await sandbox();
  await vault.createFolder("Wiki-sibling");
  await vault.create("Wiki-sibling/外部.md", "相邻目录私有内容");
  await vault.create("Wiki/数据样本.md", "---\nprivate: 私有前言\n---\n## 证据\n测量了三次。 %% 只给我看的批注 %%");
  await vault.create("Wiki/旁注.md", "数据样本的另一次归档。");
  const messages = [];
  const provider = { chat: async m => {
    messages.push(m[0].content);
    return [
      "测量了三次 [1]。[1] 指向同一页。",
      "缺项 [[未找到]]，另有 [[Wiki-sibling/外部]] 或 [2](https://invalid.example)。",
      "%% [2] 是给作者的说明 %%",
      "示例写法 \x60[2]\x60。",
      "~~~md", "[2]", "~~~",
    ].join("\n");
  } };
  const plugin = { settings, llmProvider: provider };
  const turn = await queryWiki(app, plugin, provider, "数据样本");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /测量了三次/);
  assert.doesNotMatch(messages[0], /只给我看的批注|私有前言|相邻目录私有内容/);
  assert.equal(turn.citations.length, 1);
  assert.match(messages[0], /Wiki\/旁注/);
  const before = vault.getMarkdownFiles().map(f => [f.path, f.text]);
  const text = wikiAnswerText(app, settings, turn);
  assert.match(text, /^测量了三次 \[\[Wiki\/数据样本\]\]。\[\[Wiki\/数据样本\]\] 指向同一页。\n/);
  assert.match(text, /示例写法 \x60\[2\]\x60。/);
  assert.doesNotMatch(text, /\[\[未找到\]\]|\[\[Wiki-sibling\/外部\]\]|给作者的说明|invalid\.example/);
  assert.doesNotMatch(text, /我的问题|本地检索|混合检索|created_by:|---/);
  assert.deepEqual(vault.getMarkdownFiles().map(f => [f.path, f.text]), before);
});
