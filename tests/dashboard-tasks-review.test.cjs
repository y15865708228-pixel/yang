const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class Element {
  constructor(tag = "div", opts = {}) {
    this.tag = tag;
    this.cls = opts.cls ?? "";
    this.textContent = opts.text ?? "";
    this.style = {};
    this.children = [];
    this.listeners = {};
  }
  createEl(tag, opts) {
    const child = new Element(tag, opts);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  createDiv(opts) { return this.createEl("div", opts); }
  createSpan(opts) { return this.createEl("span", opts); }
  addClass() {}
  empty() { this.children = []; }
  remove() { this.parent.children = this.parent.children.filter(el => el !== this); }
  addEventListener(name, cb) { this.listeners[name] = cb; }
  async click() { this.listeners.click(); await new Promise(resolve => setImmediate(resolve)); }
  find(match) { return match(this) ? this : this.children.map(el => el.find(match)).find(Boolean); }
  named(text) { return this.find(el => el.textContent === text); }
}
const notices = [];
class Modal {
  constructor(app) { this.app = app; this.contentEl = new Element(); }
  close() { this.closed = true; }
}
const obsidian = { Modal, Notice: class { constructor(message) { notices.push(message); } },
  normalizePath: path.posix.normalize, MarkdownView: class {} };
const bundled = buildSync({ stdin: { resolveDir: path.join(__dirname, ".."), contents: [
  'export {completeDashboardTask} from "./src/daily/dashboard-tasks";',
  'export {journalTasks} from "./src/daily/tasks"; export {localDateStr} from "./src/daily/daily-note";',
  'export {ReviewModal} from "./src/srs/review-modal";',
].join("\n") }, platform: "node", bundle: true, write: false, format: "cjs", external: ["obsidian"], loader: { ".md": "text" } });
const entry = { exports: {} };
compileFunction(bundled.outputFiles[0].text, ["module","exports","require"])(entry, entry.exports, name => name === "obsidian" ? obsidian : require(name));
const { completeDashboardTask, journalTasks, localDateStr, ReviewModal } = entry.exports;

const body = [
  "---\r", "type: 日记\r", "---", "## Tasks", "~~~md\r", "- [ ] 示例", "~~~\r",
  "- [ ] 整理样本", "- [x] 已完成", "## 今日待办", "  +\t[ ] 整理样本 <!-- pensea:carry 2026-11-26/3 -->\r",
  "%% [ ] 隐藏 %%* [ ] 交付 [[链接]] ^id", "## Log\r", "不改这段。", "",
].join("\n");
function daily() {
  const settings = { dailyPath: "日志/工作" };
  const file = { path: settings.dailyPath + "/" + localDateStr(new Date()) + ".md", content: body };
  const app = { workspace: {}, vault: { getAbstractFileByPath: p => p === file.path ? file : null,
    process: async (f, update) => { assert.equal(f, file); file.content = update(file.content); }
  }};
  return { app, file, settings, check: (src, task) => completeDashboardTask(app, settings, file, src, task) };
}

test("看板仅勾选实际展示的那一处同名任务，保留混合换行、结转、块 ID 以及手写内容", async () => {
  const { file, check } = daily();
  const initial = journalTasks(body);
  assert.deepEqual(initial.map(t => t.done), [false, true, false, false]);
  await check(body, initial[2]);
  const after = body.replace("  +\t[ ] 整理样本", "  +\t[x] 整理样本");
  assert.equal(file.content, after);
  assert.equal(journalTasks(after).filter(t => t.done).length, 2);
  await check(after, journalTasks(after)[3]);
  assert.equal(file.content, after.replace("%%* [ ]", "%%* [x]"));
});

test("看板原子勾选拒绝未保存的编辑、已变化的磁盘内容、移走或同名替换的日记", async () => {
  for (const reason of ["secondary editor", "disk changed", "renamed", "replaced", "folder changed"]) {
    const { app, file, settings, check } = daily();
    const task = journalTasks(body)[2];
    if (reason === "secondary editor") {
      const view = Object.assign(new obsidian.MarkdownView(), { file, getMode: () => "source", editor: { getValue: () => body + "草稿" } });
      app.workspace.getLeavesOfType = () => [{ view }];
    } else if (reason === "disk changed") file.content = body.replace("不改这段。", "并发编辑。");
    else if (reason === "renamed") file.path = file.path.replace("日志/", "其他/");
    else if (reason === "replaced") app.vault.getAbstractFileByPath = () => ({ ...file });
    else settings.dailyPath = "新日志";
    const before = file.content;
    await assert.rejects(check(body, task), /编辑|已变化/);
    assert.equal(file.content, before);
  }
});

function review(cardType, stage) {
  const file = { path: "概念/取样.md" }, opened = [], data = {};
  const card = { cardId: file.path, filePath: file.path, file, cardType, stage, title: "取样",
    frontContent: "第一次观察。", backContent: "第二次观察。", reviewData: { repetitions: 0 } };
  const plugin = { updatePluginData: async update => update(data) };
  const app = { vault: { getAbstractFileByPath: p => p === file.path ? file : null },
    workspace: { getLeaf: () => ({ openFile: async file => { opened.push(file.path); } }),
      setActiveLeaf(leaf, options) { this.focused = !!leaf && options.focus; } } };
  const modal = new ReviewModal(app, plugin, [card], () => {});
  modal.onOpen();
  return { modal, file, app, ui: modal.contentEl, opened, data };
}

test("整篇费曼卡先自述，展开后才显示摘要与评分，评分写回同一笔记", async () => {
  const { ui, data, file } = review("file", "费曼");
  assert.ok(ui.named("先试着用自己的话讲一遍"));
  assert.equal(ui.named("第一次观察。"), undefined);
  assert.equal(ui.named("记得"), undefined);
  await ui.named("展开原文核对").click();
  assert.ok(ui.named("第一次观察。"));
  await ui.named("记得").parent.click();
  assert.equal(data.srsData[file.path].repetitions, 1);
  assert.ok(ui.named("复习完成！"));
});

test("整篇普通复习直接评分，费曼笔记中的闪卡仍先翻答案", async () => {
  const whole = review("file", "复习");
  assert.ok(whole.ui.named("记得"));
  const flash = review("flashcard", "费曼");
  assert.equal(flash.ui.named("展开原文核对"), undefined);
  assert.equal(flash.ui.named("记得"), undefined);
  await flash.ui.named("显示答案").click();
  assert.ok(flash.ui.named("第二次观察。"));
  assert.ok(flash.ui.named("记得"));
});

test("标题旁可打开改名后的原笔记，删除后同名文件不会被误打开", async () => {
  const alive = review("file", "费曼");
  alive.file.path = "资料/取样新名.md";
  const open = alive.ui.named("打开原笔记");
  assert.ok(open.parent.named("取样"));
  await open.click();
  assert.equal(alive.app.workspace.focused, true);
  assert.deepEqual(alive.opened, ["资料/取样新名.md"]);
  assert.equal(alive.modal.closed, true);
  assert.deepEqual(alive.data, {});
  const gone = review("flashcard", "复习");
  gone.app.vault.getAbstractFileByPath = () => ({ path: gone.file.path });
  await gone.ui.named("打开原笔记").click();
  assert.deepEqual(gone.opened, []);
  assert.match(notices.at(-1), /原笔记已移除/);
});
