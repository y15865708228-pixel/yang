const assert = require("node:assert/strict");
const path = require("node:path");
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
  parseYaml, stringifyYaml, moment: require("moment"),
  ItemView: class {}, Modal: class {}, TFile: class {}, TFolder: class {},
  Notice: class {}, normalizePath: path.posix.normalize,
};
compileFunction(outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, name => name === "obsidian" ? obsidian : require(name),
);
const { SparksView } = entry.exports;

class Element {
  children = [];
  style = {};
  listeners = new Map();
  value = "";
  constructor(cls) { this.cls = cls; }
  addClass() {}
  empty() { this.children = []; }
  createEl(tag, options) {
    const child = new Element(options?.cls);
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createDiv(options) { return this.createEl("div", options); }
  createSpan(options) { return this.createEl("span", options); }
  addEventListener(name, handler) { this.listeners.set(name, handler); }
  fire(name, event) { return this.listeners.get(name)?.(event); }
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
  const plugin = { settings: { sparksPath: "Sparks", dailyPath: "Daily", onboardingCompleted: true }, readPluginData: async () => ({}) };
  const view = new SparksView({}, plugin);
  const sparkTemplate = Object.assign(new obsidian.TFile(), { path: "Templates/灵感卡片.md", content: "---\ntype: 灵感卡片\n---\n\n## 想法\n%% pensea:捕获内容 %%" });
  const sparksFolder = new obsidian.TFolder();
  sparksFolder.children = [];
  const vault = {
    getAbstractFileByPath: name => name === "Templates/灵感卡片.md" ? sparkTemplate : name === "Sparks" ? sparksFolder : files.get(name),
    read: async file => file.content,
    getMarkdownFiles: () => [],
    async create(name, body) { files.set(name, body); return Object.assign(new obsidian.TFile(), { path: name, basename: path.posix.basename(name, ".md") }); },
  };
  view.contentEl = new Element();
  view.app = { vault };
  await view.refresh();
  const field = () => view.contentEl.find("pw-sparks-input-field");
  const type = value => { field().value = value; field().fire("input"); };
  const enter = (event = {}) => field().fire("keydown", { key: "Enter", preventDefault() {}, ...event });
  return { view, files, vault, field, type, enter };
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
  await enter({ keyCode: 229 });
  assert.equal(files.size, 0);
  assert.equal(field().value, "候选词");
  await enter();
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
  await enter();
  assert.equal(field().value, " 修改后 ");
  vault.create = create;
  await enter();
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
