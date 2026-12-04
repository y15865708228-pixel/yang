globalThis.window = globalThis;
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class TFolder {
  constructor(path, children = []) { this.path = path; this.children = children; }
  get name() { return path.posix.basename(this.path); }
}
class TFile {
  constructor(path) { this.path = path; }
  get name() { return path.posix.basename(this.path); }
  get basename() { return path.posix.basename(this.path, ".md"); }
}
const obsidian = {
  Plugin: class {}, PluginSettingTab: class {}, ItemView: class {}, Modal: class {},
  FuzzySuggestModal: class {}, Notice: class {}, TFile, TFolder, addIcon() {},
  normalizePath: path.posix.normalize,
  parseYaml: text => Object.fromEntries([...text.matchAll(/^([\w_]+):[ \t]*(.*?)\s*$/gm)]
    .map(([, key, value]) => [key, value.replace(/^"(.*)"$/, "$1")])),
};
const bundle = buildSync({
  loader: { ".md": "text" },
  stdin: {
    resolveDir: path.join(__dirname, ".."),
    contents: `
      export { default as Plugin } from "./src/main";
      export * from "./src/srs/review-scheduler";
      export { ReviewModal } from "./src/srs/review-modal";
      export { archiveMonthlyDaily } from "./src/daily/monthly-archiver";
    `,
  },
  write: false, bundle: true, format: "cjs", platform: "node", external: ["obsidian"],
});
const entry = { exports: {} };
compileFunction(bundle.outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, name => name === "obsidian" ? obsidian : require(name),
);
const { Plugin, ReviewModal, getSRSData, buildReviewQueue, applyReview, invalidateReviewSource } = entry.exports;

async function openVault(data, notes = []) {
  let stored = structuredClone(data);
  let writes = 0;
  const events = {};
  const uriHandlers = new Map();
  const plugin = new Plugin();
  plugin.loadData = async () => structuredClone(stored);
  plugin.saveData = async data => { stored = structuredClone(data); writes++; };
  const app = plugin.app = {
    vault: {
      on(event, fn) { (events[event] ??= []).push(fn); },
      getMarkdownFiles: () => notes,
      cachedRead: async file => file.content,
    },
    metadataCache: { getFileCache: () => ({ frontmatter: { stage: "学习" } }) },
    workspace: { on() {}, onLayoutReady(callback) { callback(); }, getLeavesOfType: () => [] },
  };
  for (const method of ["register", "registerView", "registerEvent", "addCommand", "addSettingTab", "addRibbonIcon"]) {
    plugin[method] = () => {};
  }
  plugin.registerObsidianProtocolHandler = (action, handler) => uriHandlers.set(action, handler);
  await plugin.onload();
  return {
    plugin, uriHandlers, stored: () => structuredClone(stored), writes: () => writes,
    queue: async () => buildReviewQueue(app, plugin.settings, await getSRSData(plugin)),
    modify(file) { for (const handler of events.modify) handler(file); },
    rename(file, newPath) {
      const oldPath = file.path;
      file.path = newPath;
      for (const handler of events.rename) handler(file, oldPath);
    },
  };
}

test("plugin routes special-character Wiki citations to the existing file without creating a note", async () => {
  const note = new TFile("Wiki/北岬#标定.md");
  const { plugin, uriHandlers } = await openVault({ wikiPath: "Wiki" });
  const opened = [];
  Object.assign(plugin.app.vault, {
    getName: () => "验收库",
    getAbstractFileByPath: path => path === note.path ? note : null,
  });
  plugin.app.workspace.getLeaf = () => ({ openFile: file => opened.push(file) });
  plugin.app.workspace.setActiveLeaf = () => {};
  const handle = uriHandlers.get("pensea-wiki-source");
  assert.equal(typeof handle, "function");
  await handle({ action: "pensea-wiki-source", vault: "验收库", file: note.path });
  await handle({ action: "pensea-wiki-source", vault: "验收库", file: "Wiki/已删除#笔记.md" });
  assert.deepEqual(opened, [note]);
});

function review(filePath, changes = {}) {
  return {
    filePath, repetitions: 5, easeFactor: 2.25, interval: 23,
    lastReview: "2026-03-01", nextReview: "2099-03-24", extensionField: [7, 8],
    ...changes,
  };
}

test("folder and consecutive note moves preserve legacy record fields and exact flashcard IDs", async () => {
  const original = "A/组#1/卡#片.md";
  const neighbor = "AA/组#1/卡#片.md";
  const unrelated = { keep: "other plugin data" };
  const data = {
    srsData: {
      [original]: review(original), [original + "#s"]: review(original, { repetitions: 4 }),
      [original + "#t"]: review(original, { interval: 18 }), [neighbor]: review(neighbor),
    }, unrelated,
  };
  const vault = await openVault(data);
  const file = new TFile(original);
  const subfolder = new TFolder("A/组#1", [file]);
  const folder = new TFolder("A", [subfolder]);
  vault.rename(folder, "搬迁");
  vault.rename(subfolder, "搬迁/组#1");
  vault.rename(file, "搬迁/组#1/卡#片.md");
  vault.rename(file, "搬迁/组#1/更名.md");
  vault.rename(file, "终点/资料.md");
  const reviews = await getSRSData(vault.plugin);
  assert.deepEqual(reviews, {
    [file.path]: review(file.path), [file.path + "#s"]: review(file.path, { repetitions: 4 }),
    [file.path + "#t"]: review(file.path, { interval: 18 }), [neighbor]: review(neighbor),
  });
  assert.deepEqual(vault.stored().unrelated, unrelated);
  const writes = vault.writes();
  vault.rename(new TFile("untracked.md"), "other.md");
  await getSRSData(vault.plugin);
  assert.equal(vault.writes(), writes);
});

test("score, rename and score from an already open flashcard review join the same history", async () => {
  const file = new TFile("old.md");
  file.content = "---\nstage: 学习\n---\n甲::一\n乙::二";
  const vault = await openVault({ srsData: {} }, [file]);
  const [first, second] = await vault.queue();
  const oldPath = file.path;
  const pending = applyReview(vault.plugin, first.cardId, oldPath, 4);
  const preMoveId = first.cardId;
  const secondId = second.cardId;
  vault.rename(file, "新/名#称.md");
  const modal = new ReviewModal(vault.plugin.app, vault.plugin, [first], () => {});
  modal.showCard = () => {};
  const buttons = {};
  const row = { createEl(tag, options) {
    return { createDiv() {}, addEventListener(event, action) { buttons[options.cls] = action; } };
  } };
  modal.showRatingButtons({ createDiv: () => row }, first);
  await buttons["rating-btn good"]();
  await pending;
  const reviews = await getSRSData(vault.plugin);
  const expectedId = file.path + preMoveId.slice(oldPath.length);
  assert.deepEqual(Object.keys(reviews), [expectedId]);
  assert.equal(reviews[expectedId].repetitions, 2);
  assert.equal(reviews[expectedId].interval, 6);
  assert.equal(reviews[expectedId].filePath, file.path);
  const reopened = await openVault(vault.stored(), [file]);
  const remaining = await reopened.queue();
  assert.deepEqual(remaining.map(card => card.cardId), [file.path + secondId.slice(oldPath.length)]);
});

test("an existing destination history is retained separately when its card key is reused", async () => {
  const source = "之前.md", destination = "复用.md";
  const stale = review(destination, { repetitions: 1, interval: 1 });
  const vault = await openVault({ srsData: { [source]: review(source), [destination]: stale } });
  vault.rename(new TFile(source), destination);
  assert.deepEqual(await getSRSData(vault.plugin), { [destination]: review(destination) });
  assert.deepEqual(vault.stored().srsRenameConflicts, [{ cardId: destination, review: stale }]);
});

test("an ungraded note reusing a deleted note's path starts with its own empty history", async () => {
  const destination = "已删除的笔记.md";
  const stale = review(destination);
  const file = new TFile("未评分.md");
  file.content = "---\nstage: 复习\n---\n整篇复习";
  const vault = await openVault({ srsData: { [destination]: stale } }, [file]);
  vault.rename(file, destination);
  const [card] = await vault.queue();
  assert.equal(card.reviewData.repetitions, 0);
  assert.deepEqual(await getSRSData(vault.plugin), {});
  assert.deepEqual(vault.stored().srsRenameConflicts, [{ cardId: destination, review: stale }]);
});

for (const order of ["root first", "children first"]) {
  test(`folder, nested folder, and file notifications (${order}) detach only the previous occupant's cards`, async () => {
    const oldPath = "A/N/file.md", newPath = "B/N/file.md";
    const file = new TFile(oldPath);
    const nested = new TFolder("A/N", [file]);
    const root = new TFolder("A", [nested]);
    const own = review(oldPath, { repetitions: 7 });
    const stale = review(newPath, { repetitions: 2 });
    const vault = await openVault({ srsData: {
      [oldPath + "#known"]: own,
      [newPath + "#fresh"]: stale,
      [newPath + "#known"]: stale,
    } }, [file]);
    const events = [[root, "B"], [nested, "B/N"], [file, newPath]];
    if (order === "children first") events.reverse();
    for (const [item, dest] of events) vault.rename(item, dest);
    assert.deepEqual(await getSRSData(vault.plugin), { [newPath + "#known"]: { ...own, filePath: newPath } });
    assert.deepEqual(vault.stored().srsRenameConflicts, [
      { cardId: newPath + "#fresh", review: stale }, { cardId: newPath + "#known", review: stale },
    ]);
    assert.equal(vault.writes(), 1);
  });
}

test("a future-due file renamed midway through a queue scan stays out of the queue", async () => {
  const first = new TFile("first.md");
  const second = new TFile("second.md");
  first.content = second.content = "---\nstage: 学习\n---\n整篇复习";
  const vault = await openVault({
    srsData: { [first.path]: review(first.path), [second.path]: review(second.path) },
  }, [first, second]);
  const initialRead = vault.plugin.app.vault.cachedRead;
  vault.plugin.app.vault.cachedRead = async file => {
    if (file === first) vault.rename(second, "归档/新笔记名.md");
    return initialRead(file);
  };
  assert.deepEqual(await vault.queue(), []);
  assert.deepEqual((await getSRSData(vault.plugin))[second.path], review(second.path));
});

test("a read overtaken by a queued rename re-reads the committed review paths", async () => {
  const file = new TFile("before.md");
  const vault = await openVault({ srsData: { [file.path]: review(file.path) } });
  const read = vault.plugin.loadData;
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  vault.plugin.loadData = async () => {
    vault.plugin.loadData = read;
    const stale = await read();
    started();
    await paused;
    return stale;
  };
  const pending = getSRSData(vault.plugin);
  await reading;
  vault.rename(file, "after.md");
  resume();
  assert.deepEqual(await pending, { [file.path]: review(file.path) });
});

test("only explicit whole-note review, flashcards, and earlier grades enter review", async () => {
  const notes = [
    ["项目.md", "---\nstage: 规划\n---\n尚未开始"],
    ["带代码的项目.md", "---\nstage: 规划\n---\n\n    std::vector<int> example;"],
    ["灵感.md", "---\nstage: 待孵化\n---\n记录"],
    ["资料.md", "普通正文"],
    ["复习.md", "---\nstage: 复习\n---\n整篇"],
    ["Templates/卡片模板.md", "问::答"],
    ["Templates-v2/卡片.md", "无阶段问题::我的答案\n---\n余下内容"],
    ["历史.md", "保留整篇评级\n\n后来加的问题::答案"],
  ].map(([name, content]) => Object.assign(new TFile(name), { content }));
  const old = review("历史.md", { nextReview: "2000-01-01" });
  const vault = await openVault({ srsData: { "历史.md": old } }, notes);
  const result = await vault.queue();
  assert.deepEqual(result.map(c => [c.filePath, c.cardType]), [
    ["复习.md", "file"], ["Templates-v2/卡片.md", "flashcard"], ["历史.md", "flashcard"], ["历史.md", "file"],
  ]);
  assert.deepEqual(result.at(-1).reviewData, old);
  assert.deepEqual(await getSRSData(vault.plugin), { "历史.md": old });
});

test("review ignores fenced examples and comments; barriers never connect a question to an answer", async () => {
  const file = new TFile("无阶段.md");
  file.content = [
    "~~~cpp", "std::vector<int>", "~~~",
    "    indented::code example",
    "````js", "```", "短围栏里::仍是示例", "````",
    "> ~~~~", "> 引用代码::示范", "> ~~~~",
    "%%", "注释::示范", "%%",
    "%% 注释问题::答案 %%",
    "正文 %% 行内::示例 %%",
    "笔记 <!--", "HTML 注释::示例", "-->",
    "只有行内代码 `std::vector`",
    "", "隔开的问题", "?", "~~~", "代码作答", "~~~", "围栏以外", "",
    "被隔开的问题", "<!-- 注释 -->", "?", "不能拼成答案", "",
    "正确的问题::答案", "", "多行正面", "?", "可见的回答",
    "```", "后续代码", "```", "其他正文", "",
    "解释 `a::b`::明确的答案",
  ].join("\n");
  const prior = review(file.path, { nextReview: "2000-01-01", repetitions: 8 });
  const queueWithoutHistory = await (await openVault({}, [file])).queue();
  const valid = queueWithoutHistory[0];
  assert.deepEqual(queueWithoutHistory.map(c => [c.frontContent, c.backContent]), [
    ["正确的问题", "答案"], ["多行正面", "可见的回答"], ["解释 `a::b`", "明确的答案"],
  ]);
  const legacyId = Array.from("正确的问题").reduce((h, ch) => ((h << 5) - h + ch.charCodeAt(0)) | 0, 0);
  assert.equal(valid.cardId, file.path + "#" + Math.abs(legacyId).toString(36));
  const previouslyGraded = await openVault({ srsData: { [valid.cardId]: prior } }, [file]);
  assert.deepEqual((await previouslyGraded.queue())[0].reviewData, prior);
});

test("Feynman and review notes with an unchanged template prompt can review the whole note", async () => {
  const make = (name, content) => Object.assign(new TFile(name), { content });
  const notes = [
    make("费曼笔记.md", "---\nstage: 费曼\n---\n给新同事的一段解释\n\n问题::答案"),
    make("复习笔记.md", "---\nstage: 复习\n---\n整篇课程\n\n问题::答案"),
    make("笔记.md", "问题::答案\n问题::自己的解释"),
    make("灵感.md", "---\nstage: 孵化中\n---\n问题::答案"),
    make("准备立项.md", "---\nstage: 准备好\n---\n问题::答案"),
    make("教材/模板/子目录/费曼.md", "---\nstage: 费曼\n---\n问::不能出来"),
    make("教材/模板参考/费曼.md", "自己的问题::自己的回答"),
  ];
  const next = await openVault({ templatesPath: "教材\\/模板\\" }, notes);
  const cards = await next.queue();
  assert.deepEqual(cards.map(c => [c.filePath, c.cardType]), [
    ["费曼笔记.md", "file"], ["复习笔记.md", "file"], ["笔记.md", "flashcard"], ["教材/模板参考/费曼.md", "flashcard"],
  ]);
  assert.equal(cards[2].backContent, "自己的解释");
  assert.equal(next.writes(), 0);
});

test("archived copies add no new cards; handwritten questions, old grades and the last orphan snapshot stay usable", async () => {
  const now = new Date();
  const lastMonth = new Date(now.getFullYear(), now.getMonth(), 0);
  const month = lastMonth.getFullYear() + "-" + String(lastMonth.getMonth() + 1).padStart(2, "0");
  const journal = Object.assign(new TFile("Daily/" + month + "-01.md"), { content: "日记问题::初稿" });
  const monthly = Object.assign(new TFile("4-Archive/Daily/" + month + ".md"), {
    content: "---\ntype: 月度汇总\n---\n\n手写问题::我的回答\n",
  });
  const notes = [journal, monthly];
  const session = await openVault({}, notes);
  const { app, settings } = session.plugin;
  const folders = [new TFolder("Daily", [journal]), new TFolder("4-Archive/Daily", [monthly])];
  Object.assign(app.vault, {
    getAbstractFileByPath: key => [...notes, ...folders].find(f => f.path === key),
    read: async file => file.content,
    process: async (file, fn) => { file.content = fn(file.content); },
  });
  await entry.exports.archiveMonthlyDaily(app, settings);
  journal.content = "日记问题::定稿";
  await entry.exports.archiveMonthlyDaily(app, settings);
  assert.equal(monthly.content.match(/pensea:daily-end/g).length, 2);
  const cards = () => session.queue().then(q => q.map(c => [c.filePath, c.frontContent, c.backContent]));
  assert.deepEqual(await cards(), [[journal.path, "日记问题", "定稿"], [monthly.path, "手写问题", "我的回答"]]);

  notes.shift();
  const orphans = await session.queue();
  assert.deepEqual(orphans.map(c => [c.frontContent, c.backContent]), [["手写问题", "我的回答"], ["日记问题", "定稿"]]);
  const old = review(monthly.path, { nextReview: "2000-01-01" });
  const rated = await openVault({ srsData: { [orphans[1].cardId]: old } }, [journal, monthly]);
  const due = (await rated.queue()).find(c => c.cardId === orphans[1].cardId);
  assert.deepEqual(due.reviewData, old);
  journal.content = "改过题面::新答案";
  await entry.exports.archiveMonthlyDaily(app, settings);
  const withoutOldGrades = (await session.queue()).map(c => [c.frontContent, c.backContent]);
  assert.deepEqual(withoutOldGrades, [["手写问题", "我的回答"], ["改过题面", "新答案"]]);
  const older = (await rated.queue()).filter(c => c.cardId === orphans[1].cardId);
  assert.equal(older.length, 1);
  assert.equal(older[0].backContent, "定稿");
  assert.deepEqual(older[0].reviewData, old);
  assert.equal(rated.writes(), 0);
});

test("the dashboard can rescan changed notes independently while reusing parsed Markdown and fresh ratings", async () => {
  const a = Object.assign(new TFile("A.md"), { content: "甲::一", stat: { mtime: 20, size: 8 } });
  const b = Object.assign(new TFile("B.md"), { content: "乙::二", stat: { mtime: 20, size: 8 } });
  const vault = await openVault({}, [a, b]), reads = [];
  vault.plugin.app.vault.cachedRead = async file => { reads.push(file.path); return file.content; };
  const [first] = await vault.queue();
  await applyReview(vault.plugin, first.cardId, a.path, 3);
  assert.deepEqual((await vault.queue()).map(c => c.filePath), [b.path]);
  assert.deepEqual(reads, [a.path, b.path]);
  b.content = "丙::三"; // Same size and timestamp as the previous content.
  invalidateReviewSource(b);
  assert.deepEqual((await vault.queue()).map(c => c.frontContent), ["丙"]);
  assert.deepEqual(reads, [a.path, b.path, b.path]);
});

for (const [name, markdown, oldQuestion] of [
  ["标题中的 C++ 语法", "## C++ std::vector\n%% 教学说明 %%", "## C++ std"],
  ["多行占位链接", "[[]]\n?\n[[]]", "[[]]"],
]) {
  test(name + " does not create a flashcard or whole-note card, but an earlier score still resolves", async () => {
    const file = Object.assign(new TFile("概念.md"), { content: "---\nreview_stage: 费曼\n---\n" + markdown });
    assert.deepEqual(await (await openVault({}, [file])).queue(), []);
    const questionHash = [...oldQuestion].reduce((hash, letter) => ((hash << 5) - hash + letter.charCodeAt(0)) | 0, 0);
    const cardId = file.path + "#" + Math.abs(questionHash).toString(36);
    const scored = review(file.path, { nextReview: "2000-01-01" });
    const legacy = await openVault({ srsData: { [cardId]: scored } }, [file]);
    const cards = await legacy.queue();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].cardId, cardId);
    assert.equal(cards[0].frontContent, oldQuestion);
    assert.deepEqual(cards[0].reviewData, scored);
    assert.equal(legacy.writes(), 0);
  });
}

test("stock concepts only enter review after real text, while explicit modes and legacy ratings keep their meaning", async () => {
  const fs = require("node:fs");
  const stock = name => fs.readFileSync(path.join(__dirname, "../src/init/stock-templates", name + ".md"), "utf8");
  const note = (name, content) => Object.assign(new TFile(name + ".md"), { content });
  const blank = stock("概念卡片");
  const learning = stock("学习笔记") + "\n我们观察了订单交付。";
  const rated = review("旧评分.md", { nextReview: "2000-01-01" });
  const session = await openVault({ srsData: { "旧评分.md": rated } }, [
    note("空概念", blank), note("空学习阶段", learning),
    note("空提示", blank + "\n- [ ] %% 详情 %%\n[[]]\n问题::答案\n"),
    note("概念正文", blank + "\n重复测量能区分随机误差。 %% 不显示 %%"),
    note("已选学习复习", learning.replace('review_stage: ""', 'review_stage: 复习')),
    note("两种阶段", "---\nreview_stage: 费曼\nstage: 复习\n---\n## 说明\n%% 隐藏 %%\n我来解释。\n"),
    note("旧评分", blank),
  ]);
  const cards = await session.queue();
  assert.deepEqual(cards.map(c => [c.filePath, c.stage, c.frontContent]), [
    ["概念正文.md", "费曼", "重复测量能区分随机误差。"], ["已选学习复习.md", "复习", "我们观察了订单交付。"],
    ["两种阶段.md", "费曼", "我来解释。"], ["旧评分.md", "费曼", ""],
  ]);
  assert.deepEqual(cards.at(-1).reviewData, rated);
  assert.equal(session.writes(), 0);
});

test("启动后配置 Chat 即可自动命名；模板、人工标题、撤销配置及已改名文件均受保护", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const vault = await openVault({});
  const { plugin } = vault;
  const files = new Map(), remote = [], renamed = [];
  const add = pathName => {
    const file = new TFile(pathName);
    Object.assign(file, { extension: "md", parent: { path: path.posix.dirname(pathName) },
      content: "这是足够长的本地测试材料，用于验证命名行为以及模板路径保护。", stat: {mtime: 1} });
    files.set(pathName, file);
    return file;
  };
  const eligible = add("Templates-Notes/未命名 1.md");
  const beforeKey = add("Notes/Untitled.md");
  const template = add("Templates/日记.md");
  const nested = add("Templates/In/Untitled.md");
  const named = add("Notes/草稿.md");
  plugin.app.vault.getAbstractFileByPath = pathName => files.get(pathName);
  plugin.app.vault.read = async file => file.content;
  plugin.app.fileManager = { renameFile: async (file, newPath) => {
    renamed.push(file.path);
    files.delete(file.path);
    file.path = newPath;
    files.set(newPath, file);
  } };
  obsidian.requestUrl = async request => {
    remote.push(request.url);
    return { status: 200, json: { choices: [{ message: { content: "测试稿件标题" } }] } };
  };
  t.after(() => { delete obsidian.requestUrl; });
  const tick = async () => { t.mock.timers.tick(10_000); await new Promise(resolve => setImmediate(resolve)); };
  vault.modify(beforeKey);
  await tick();
  assert.equal(remote.length, 0);
  plugin.settings.llm.apiKey = "fixture";
  await plugin.saveSettings();
  [eligible, template, nested, named].forEach(vault.modify);
  await tick();
  assert.deepEqual(renamed, ["Templates-Notes/未命名 1.md"]);
  assert.equal(remote.length, 1);
  const disabled = add("Notes/Untitled 2.md");
  vault.modify(disabled);
  plugin.settings.llm.apiKey = "";
  await plugin.saveSettings();
  await tick();
  assert.equal(remote.length, 1);
  plugin.settings.llm.apiKey = "fixture";
  await plugin.saveSettings();
  vault.modify(disabled);
  disabled.path = "Notes/人工标题.md";
  await tick();
  assert.equal(remote.length, 1);
});

test("复习跳过当前库的自定义配置目录，保留同前缀资料目录", async () => {
  const files = ["配置/插件说明.md", "配置资料/复习笔记.md"].map(path =>
    Object.assign(new TFile(path), { content: "是什么::自己的答案" }));
  const { plugin, queue } = await openVault({}, files);
  plugin.app.vault.configDir = "配置";
  assert.deepEqual((await queue()).map(card => card.filePath), [files[1].path]);
});
