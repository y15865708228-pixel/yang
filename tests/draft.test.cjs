globalThis.window = globalThis;
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const notices = new EventEmitter();
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

const { outputFiles } = buildSync({
  loader: { ".md": "text" },
  entryPoints: [path.join(__dirname, "../src/sparks/SparksView.ts")],
  platform: "node", bundle: true, format: "cjs", external: ["obsidian"], write: false,
});
const entry = { exports: {} };
const { parseYaml, stringifyYaml } = require("./mock-flow-yaml.cjs");
const obsidian = {
  getIcon: id => Object.assign(new Element(), { tag: "svg", iconId: id }),
  parseYaml, stringifyYaml, moment: require("moment"),
  ItemView: class {}, Modal: class {}, TFile: class {}, TFolder: class {},
  Notice: class { constructor(message) { notices.emit("notice", message); } }, normalizePath: path.posix.normalize,
};
compileFunction(outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, name => name === "obsidian" ? obsidian : require(name),
);
const { SparksView } = entry.exports;

class Element {
  children = [];
  setCssProps(props) { this.cssProps = props; }
  appendText(text) { this.textContent = (this.textContent || "") + text; }
  listeners = new Map();
  value = "";
  constructor(cls) { this.cls = cls; }
  focus() { this.focused = true; }
  addClass() {}
  removeClass() {}
  setAttribute(key, value) { (this.attr ??= {})[key] = value; }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  setText(text) { this.textContent = text; }
  empty() { this.children = []; }
  createEl(tag, options) {
    const child = new Element(options?.cls);
    child.parentElement = this;
    child.tag = tag;
    child.textContent = options?.text;
    child.attr = options?.attr ?? {};
    this.children.push(child);
    return child;
  }
  createDiv(options) { return this.createEl("div", options); }
  createSpan(options) { return this.createEl("span", options); }
  addEventListener(name, handler) { this.listeners.set(name, handler); }
  async fire(name, event) {
    this.listeners.get(name)?.(event);
    await new Promise(resolve => setImmediate(resolve));
  }
  find(cls) {
    if (this.cls === cls) return this;
    for (const child of this.children) {
      const match = child.find(cls);
      if (match) return match;
    }
  }
}

async function openBoard() {
  const files = new Map();
  const plugin = { settings: { sparksPath: "Sparks", dailyPath: "Daily", onboardingCompleted: true, wikiPath: "Knowledge", inboxPath: "Inbox", templatesPath: "Templates" }, readPluginData: async () => ({}) };
  const view = new SparksView({}, plugin);
  const sparkTemplate = Object.assign(new obsidian.TFile(), { path: "Templates/灵感卡片.md", content: "---\ntype: 灵感卡片\n---\n\n## 想法\n%% pensea:捕获内容 %%" });
  const sparksFolder = new obsidian.TFolder();
  sparksFolder.children = [];
  const vault = {
    cachedRead: async file => file.content,
    getAbstractFileByPath: name => name === "Templates/灵感卡片.md" ? sparkTemplate : name === "Sparks" ? sparksFolder : files.get(name),
    read: async file => file.content,
    getMarkdownFiles: () => [],
    async create(name, body) { files.set(name, body); return Object.assign(new obsidian.TFile(), { path: name, basename: path.posix.basename(name, ".md") }); },
  };
  view.contentEl = new Element();
  const opened = [];
  view.app = { vault, metadataCache: { getFileCache: file => file.cache || {} },
    workspace: { getLeaf: () => ({ openFile: async file => opened.push(file.path) }), getLeavesOfType: () => [] } };
  await view.refresh();
  const field = () => view.contentEl.find("pw-sparks-input-field");
  const type = value => { field().value = value; field().fire("input"); };
  const enter = (event = {}) => field().fire("keydown", { key: "Enter", preventDefault() {}, ...event });
  return { view, files, vault, field, type, enter, opened, plugin };
}

test("refresh updates the board while keeping the same editable draft field", async () => {
  const { view, field, type } = await openBoard();
  const original = field();
  type("  还没写完的一句话  ");
  const stats = view.contentEl.find("pw-stats-row");
  await view.refresh();
  assert.notEqual(view.contentEl.find("pw-stats-row"), stats);
  assert.equal(field(), original);
  assert.equal(field().value, "  还没写完的一句话  ");
});

test("Enter confirming IME composition does not create a spark", async () => {
  const { view, files, field, type, enter } = await openBoard();
  await view.refresh();
  type("候选词");
  await enter({ isComposing: true });
  assert.equal(files.size, 0);
  assert.equal(field().value, "候选词");
  const confirmation = once(notices, "notice");
  await enter();
  assert.match((await confirmation)[0], /灵感已创建/);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(files.has("Sparks/候选词.md"));
  assert.equal(field().value, "");
});

test("duplicate names and failed writes preserve the exact draft for retry", async () => {
  const { files, vault, field, type, enter } = await openBoard();
  files.set("Sparks/重复.md", "existing spark");
  type(" 重复 ");
  await enter();
  assert.equal(field().value, " 重复 ");
  assert.equal(files.get("Sparks/重复.md"), "existing spark");
  const create = vault.create;
  vault.create = async () => { throw Error("disk full"); };
  type(" 修改后 ");
  const failed = once(notices, "notice");
  await enter();
  assert.match((await failed)[0], /disk full/);
  assert.equal(field().value, " 修改后 ");
  vault.create = create;
  const saved = once(notices, "notice");
  await enter();
  assert.match((await saved)[0], /灵感已创建/);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(files.has("Sparks/修改后.md"));
  assert.equal(field().value, "");
});

test("a pending save survives refresh, ignores repeated Enter and keeps subsequent typing", async () => {
  const { view, files, vault, field, type, enter } = await openBoard();
  let finish;
  let writes = 0;
  const create = vault.create;
  vault.create = async (...args) => {
    writes++;
    await new Promise(resolve => { finish = resolve; });
    return await create(...args);
  };
  type("先写这个");
  const pending = enter();
  const repeated = enter();
  await view.refresh();
  type("下一条草稿");
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  finish();
  await Promise.all([pending, repeated]);
  assert.equal(writes, 1);
  assert.ok(files.has("Sparks/先写这个.md"));
  assert.equal(field().value, "下一条草稿");
});

test("顶部统计卡只展示状态，没有导航、焦点或激活操作", async () => {
  const { view, opened, field } = await openBoard();
  const cards = view.contentEl.find("pw-stats-row").children;
  assert.deepEqual(cards.map(el => el.find("label").textContent), ["Inbox", "Sparks", "待复习", "Wiki"]);
  assert.deepEqual(cards.map(card => card.find("value").children[0].iconId), ["pw-inbox", "pw-spark", "pw-review", "pw-wiki"]);
  for (const card of cards) {
    assert.equal(card.tag, "div");
    assert.deepEqual(card.attr, {});
    assert.equal(card.listeners.size, 0);
    assert.ok(card.find("value"));
    await card.fire("click");
  }
  assert.equal(field().focused, undefined);
  assert.deepEqual(opened, []);
});

test("月历年份在春节前后只展示一次年字", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 4, 12).getTime() });
  const { view } = await openBoard();
  const year = () => view.contentEl.find("pw-daily-lunar").textContent;
  assert.equal(year(), "丙午马年");
  t.mock.timers.setTime(new Date(2027, 0, 15, 12).getTime());
  await view.refresh();
  assert.equal(year(), "丙午马年");
  t.mock.timers.setTime(new Date(2027, 2, 15, 12).getTime());
  await view.refresh();
  assert.equal(year(), "丁未羊年");
});

test("健康检查左键始终离线，只有配置 Chat 后的右键菜单允许启动语义核对", async () => {
  const { view, plugin } = await openBoard();
  const action = view.contentEl.find("pw-quick-actions").children[2];
  const runs = [], menus = [];
  view.doLint = async (semantic = false) => { runs.push(semantic); };
  obsidian.Menu = class {
    addItem(fn) {
      const item = { setTitle(title) { this.title = title; return this; }, onClick(click) { this.click = click; return this; } };
      fn(item);
      this.item = item;
      return this;
    }
    showAtMouseEvent() { menus.push(this.item); }
  };
  const context = { preventDefault() { this.handled = true; }, stopPropagation() {} };
  await action.fire("contextmenu", context);
  assert.equal(context.handled, undefined);
  assert.equal(menus.length, 0);
  await action.fire("click");
  plugin.llmProvider = {};
  await action.fire("click");
  await action.fire("contextmenu", context);
  assert.equal(context.handled, true);
  assert.equal(menus[0].title, "AI 核对矛盾与过时表述");
  assert.deepEqual(runs, [false, false]);
  await menus[0].click();
  assert.deepEqual(runs, [false, false, true]);
});

test("已立项行可打开正确的项目，失效的路径不会创建空白笔记", async () => {
  const { view, files, opened } = await openBoard();
  const project = Object.assign(new obsidian.TFile(), { path: "项目/第一期.md", basename: "第一期" });
  files.set(project.path, project);
  view.sparks = [{ status: "📋已立项", filePath: "Sparks/方案.md", projectPath: project.path, staleDays: 0 }];
  view.render();
  const button = view.contentEl.find("pw-sparks-project");
  assert.equal(button.tag, "button");
  await button.fire("click", {stopPropagation() {}});
  assert.deepEqual(opened, [project.path]);
  files.delete(project.path);
  await button.fire("click", {stopPropagation() {}});
  view.render();
  assert.equal(view.contentEl.find("pw-sparks-project"), undefined);
  assert.equal(opened.length, 1);
});

test("侧栏离线健康检查在零问题时也打开实际报告，保留手写批注", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { view, vault, files, opened } = await openBoard();
  const path = "Knowledge/lint-report.md";
  const report = Object.assign(new obsidian.TFile(), {path, content: "旧报告的人工签注"});
  files.set(path, report);
  vault.process = async (file, change) => { file.content = change(file.content); };
  const action = view.contentEl.find("pw-quick-actions").children[2];
  const lint = t.mock.method(view, "doLint");
  await action.fire("click");
  assert.equal(lint.mock.callCount(), 1);
  await lint.mock.calls[0].result;
  assert.deepEqual(opened, [path]);
  assert.match(report.content, /issues_count: 0/);
  assert.match(report.content, /旧报告的人工签注/);
});

test("复习快捷按钮连续点击不会同时启动两次队列读取", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { view, plugin } = await openBoard();
  let release, reads = 0;
  plugin.readPluginData = () => { reads++; return new Promise(resolve => { release = resolve; }); };
  const card = view.contentEl.find("pw-quick-actions").children[1];
  const first = card.fire("click");
  await card.fire("click");
  assert.equal(reads, 1);
  release({});
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.busy, false);
});

test("快捷按钮的异步错误可见，按钮可再次操作", async () => {
  const { view } = await openBoard();
  view.doLint = async () => { throw Error("体检报告写入失败"); };
  const alert = once(notices, "notice");
  const health = view.contentEl.find("pw-quick-actions").children[2];
  await health.fire("click");
  assert.match((await alert)[0], /体检报告写入失败/);
  assert.equal(health.disabled, false);
  assert.equal(health.children[0].iconId, "pw-health");
});
