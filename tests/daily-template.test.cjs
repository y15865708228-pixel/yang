const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");
const { v013: legacyJournalTemplates, v015: factory015 } = require("./fixtures/factory-templates.json");
class TFolder {
  children = [];
  get name() { return path.posix.basename(this.path); }
}
class TFile {
  constructor(name, content, ctime) {
    this.path = name;
    this.name = path.posix.basename(name);
    this.basename = this.name.replace(/\.md$/, "");
    this.extension = "md";
    this.content = content;
    this.stat = { ctime };
  }
}
class MarkdownView {}
class Modal {
  constructor(app) { this.app = app; this.titleEl = {}; this.contentEl = { buttons: [], createEl() {} }; }
  open() { this.onOpen(); this.app.onPrompt(this); }
  close() { this.onClose(); }
}
class Setting {
  constructor(content) { this.content = content; }
  addButton(build) {
    const button = {
      setButtonText(s) { this.label = s; return this; }, setCta() { return this; },
      onClick(click) { this.click = click; return this; },
    };
    build(button); this.content.buttons.push(button); return this;
  }
}
const obsidian = { TFile, TFolder, MarkdownView, Modal, Setting, moment: require("moment"), Notice: class {},
  normalizePath: p => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "") };
const built = buildSync({
  loader: { ".md": "text" },
  stdin: { resolveDir: path.join(__dirname, ".."), contents: [
    "export * from './src/daily/daily-note';", "export * from './src/daily/monthly-archiver';",
    "export * from './src/init/template-catalog';",
    "export * from './src/init/templates';", "export * from './src/init/scaffolder';", "export { DEFAULT_SETTINGS } from './src/types';",
  ].join("\n") },
  bundle: true, platform: "node", format: "cjs", external: ["obsidian"], write: false,
});
const entry = { exports: {} };
compileFunction(built.outputFiles[0].text, ["module", "exports", "require"])(entry, entry.exports, () => obsidian);
const { DEFAULT_SETTINGS, stockTemplates, factoryState, installVaultTemplate, installSelectedTemplate, getScaffoldNotePaths, scaffoldVault,
  moveScaffoldRecords, openDailyNote, fillNewDailyNote, generateDailyTemplate, readVaultTemplate, renderTemplate, archiveMonthlyDaily } = entry.exports;
const { 日记: DEFAULT_DAILY, 每周回顾: DEFAULT_WEEKLY } = stockTemplates;

function setup() {
  const settings = { ...DEFAULT_SETTINGS, dailyPath: "个人/日记", templatesPath: "设置/模版" };
  const files = new Map();
  const written = [];
  const opened = [];
  let clock = 100;
  const vault = {
    getAbstractFileByPath: p => files.get(p) ?? null,
    getMarkdownFiles: () => [...files.values()].filter(f => f instanceof TFile),
    async read(f) { return f.content; },
    async createFolder(p) {
      if (files.has(p)) throw Error("already exists");
      const folder = new TFolder(); folder.path = p; files.set(p, folder);
      files.get(path.posix.dirname(p))?.children.push(folder);
      return folder;
    },
    async create(p, content) {
      if (files.has(p)) throw Error("file exists");
      const parent = path.posix.dirname(p);
      if (parent !== "." && !files.has(parent)) throw Error("missing parent: " + parent);
      const f = new TFile(p, content, ++clock);
      files.set(p, f);
      files.get(parent)?.children.push(f);
      return f;
    },
    async process(f, update) { const text = update(f.content); written.push(f.path); f.content = text; },
  };
  const workspace = { getLeavesOfType: () => [], getLeaf: () => ({openFile: async f => opened.push(f.path)}) };
  const app = { vault, workspace };
  const data = { srsData: { kept: 7 } };
  const plugin = { readPluginData: async () => data, updatePluginData: async edit => edit(data) };
  async function note(p, content) {
    const parts = p.split("/"); let dir = "";
    for (const part of parts.slice(0, -1)) {
      dir = dir ? dir + "/" + part : part;
      if (!files.has(dir)) await vault.createFolder(dir);
    }
    return vault.create(p,content);
  }
  return { app, settings, vault, workspace, written, opened, files, plugin, note };
}

test("custom date slots preserve the host Moment locale, literal text and strict calendar parsing", t => {
  const hostMoment = obsidian.moment;
  const formatDate = t.mock.method(obsidian, "moment", (...args) => hostMoment(...args).locale("zh-cn"));
  const date = "2026-12-04";
  assert.equal(renderTemplate("{{date}} | {{unknown}}", date, {}), "2026-12-04 | {{unknown}}");
  assert.equal(formatDate.mock.callCount(), 0);
  const template = "{{date:dddd [Q]Q}} / %% pensea:date:MM[月]DD[日] %%";
  assert.equal(renderTemplate(template, date, {}), "星期五 Q4 / 12月04日");
  assert.deepEqual(formatDate.mock.calls.map(call => call.arguments), [
    [date, "YYYY-MM-DD", true], [date, "YYYY-MM-DD", true],
  ]);
});

test("daily creation is confined to truly empty valid dates directly inside the configured folder", async () => {
  const { app, settings, note, written, files } = setup();
  for (const [path, text] of [
    ["1-Projects/2026-12-03.md", ""], ["0-Inbox/2026-12-03.md", ""], ["2026-12-03.md", "笔记"],
    ["个人/日记副本/2026-12-03.md", ""], ["个人/日记/计划/2026-12-03.md", ""],
    ["个人/日记/2026-02-30.md", ""], ["个人/日记/2026-12-01.md", "\n"], ["个人/日记/2026-12-02.md", "手写"],
  ]) {
    const f = await note(path, text); await fillNewDailyNote(app, settings, f);
    assert.equal(files.get(path), f); assert.equal(f.content, text);
  }
  assert.deepEqual(written, []);
  assert.equal(files.has("设置/模版"), false);
  await note("设置/模版/日记.md", DEFAULT_DAILY);
  const day = await note("个人/日记/2026-12-03.md", "");
  await Promise.all([fillNewDailyNote(app, settings, day), fillNewDailyNote(app, settings, day)]);
  assert.deepEqual(written, [day.path]);
  assert.match(day.content, /<< \[\[个人\/日记\/2026-12-02\|2026-12-02\]\] \| \[\[个人\/日记\/2026-12-04\|2026-12-04\]\] >>/);
  assert.equal((day.content.match(/^## /gm) || []).length, 3);
});

test("a disk write or unsaved editor input overtaking daily generation is never overwritten", async () => {
  for (const kind of ["disk", "active", "split", "move"]) {
    const { app, settings, note, written, vault, workspace } = setup();
    await note("设置/模版/日记.md", DEFAULT_DAILY);
    const d = await note("个人/日记/2026-12-03.md", "");
    const read = vault.read;
    let reads = 0;
    vault.read = async f => {
      const text = await read(f);
      if (++reads === 1) {
        if (kind === "disk") d.content = "同步的原文";
        if (kind === "active") workspace.activeEditor = {file:d, editor:{getValue:()=>"新输入"}};
        if (kind === "split") {
          workspace.activeEditor = {file:d, editor:{getValue:()=>""}};
          workspace.getLeavesOfType = () => [{view:Object.assign(new MarkdownView(), {
            file:d, getMode:()=>"source", editor:{getValue:()=>"分栏里的草稿"},
          })}];
        }
        if (kind === "move") d.path = "1-Projects/2026-12-03.md";
      }
      return text;
    };
    await fillNewDailyNote(app, settings, d);
    assert.deepEqual(written, [], kind);
  }
});

test("reading a legacy factory journal upgrades that file only, preserving custom changes", async () => {
  const { app, settings, note, written } = setup();
  const fingerprints = {
    "日记": "f373c1d6ce33864434058e352a1d06c641e34918e86b39d3b73a287d5eaab8f6",
    "每周回顾": "0e91c400c59d2bb0771451d9b47eac5271dcf0f1949e454230e270fe274a1bc1",
  };
  for (const [name, modern] of [["日记", DEFAULT_DAILY], ["每周回顾", DEFAULT_WEEKLY]]) {
    assert.equal(createHash("sha256").update(legacyJournalTemplates[name]).digest("hex"), fingerprints[name]);
    const legacy = legacyJournalTemplates[name].replace(/\n/g, "\r\n");
    const file = await note("设置/模版/" + name + ".md", legacy);
    assert.equal(await readVaultTemplate(app, settings, name), modern.replace(/\r?\n/g, "\r\n"));
    assert.equal(file.content, modern.replace(/\r?\n/g, "\r\n"));
    file.content += "\r\n# 我自己写的";
    assert.equal(await readVaultTemplate(app, settings, name), file.content);
  }
  assert.deepEqual(written, ["设置/模版/日记.md","设置/模版/每周回顾.md"]);
});

test("custom templates keep their sections, unsaved edits, frontmatter and calendar links", async () => {
  const { app, settings, note, workspace, opened, files } = setup();
  const f = await note("设置/模版/日记.md", "# 旧文本");
  const custom = "---\r\ntitle: {{title}}\r\n---\r\n\r\n## 今日工作\r\n- [ ] \r\n\r\n## 旅行手记\r\n我想保留的排版。\r\n";
  workspace.activeEditor = {file:f, editor:{getValue:()=>custom}};
  await note("个人/日记/2026-12-02.md", "## 待办\n- [x] 不迁移\n- [ ] 打电话\n- [ ] 旧来源 <!-- pensea:carry 2026-11-30/5 -->\n~~~\n- [ ] 示例\n~~~");
  await Promise.all([openDailyNote(app,settings,"2026-12-03"),openDailyNote(app,settings,"2026-12-03")]);
  const day = files.get("个人/日记/2026-12-03.md");
  assert.deepEqual(opened, [day.path,day.path]);
  assert.match(day.content,/^---\r\ntitle: 2026-12-03\r\n---\r\n\r\n<</);
  const marker = day.content.match(/## 今日工作\r\n- \[ \] 打电话 (<!-- pensea:carry 2026-12-02\/2 [a-f0-9]{16} -->)/)?.[1];
  assert.ok(marker);
  assert.match(day.content,/旧来源 <!-- pensea:carry 2026-11-30\/5 -->/);
  assert.match(day.content,/## 旅行手记\r\n我想保留的排版。/);
  assert.doesNotMatch(day.content, /## Tasks|## Log|今日三件事|## 记录|不迁移|示例/);
  assert.equal(f.content,"# 旧文本");
  day.content = day.content.replace("打电话", "已经改名的任务");
  await openDailyNote(app,settings,"2026-12-04");
  const tomorrow = files.get("个人/日记/2026-12-04.md").content;
  assert.ok(tomorrow.includes("已经改名的任务 " + marker));
  assert.equal((tomorrow.match(/pensea:carry 2026-12-02\/2/g)||[]).length,1);
});

test("empty custom templates never fall back; failed reads propagate; yesterday and tomorrow cross year", async () => {
  const { app, settings, note, vault } = setup();
  const f = await note("设置/模版/日记.md","");
  const result = await generateDailyTemplate(app,settings,"2027-01-01");
  assert.match(result, /2026-12-31/); assert.match(result,/2027-01-02/); assert.doesNotMatch(result,/## |type: 日记/);
  vault.read = async file => { assert.equal(f,file); throw Error("读取失败"); };
  await assert.rejects(generateDailyTemplate(app,settings,"2027-01-01"),/读取失败/);
});

test("initialization tracks only files it created, retains exact custom paths and leaves originals untouched",async()=>{
  const {app,settings,plugin,note,files,vault}=setup();
  await note("Home.md","我的入口"); await note("设置/模版/检查清单.md","我的模板");
  await scaffoldVault(app,settings,plugin); await scaffoldVault(app,settings,plugin);
  const excluded=await getScaffoldNotePaths(app,settings,plugin);
  assert.equal(excluded.size,14);
  assert.equal(excluded.has("Home.md"),false); assert.equal(excluded.has("设置/模版/检查清单.md"),false);
  assert.equal(files.get("设置/模版/日记.md").content,DEFAULT_DAILY);
  assert.equal(files.get("设置/模版/每周回顾.md").content,DEFAULT_WEEKLY);
  assert.deepEqual((await plugin.readPluginData()).srsData,{kept:7});
  assert.equal(vault.getMarkdownFiles().length,16); assert.equal(files.has("Templates"),false);
});

test("renamed system notes and descendants stay excluded; reused paths and custom legacy notes still count",async()=>{
  const {app,settings,plugin,note,files} = setup();
  await scaffoldVault(app,settings,plugin);
  const home = files.get("Home.md");
  home.content += "\n已手改的系统文件";
  files.delete(home.path);
  home.path = "首页.md";
  files.set(home.path,home);
  await moveScaffoldRecords(app,settings,plugin,home,"Home.md");
  await note("Home.md","在原路径新建的个人笔记");
  const folder = files.get("设置");
  folder.path = "归档的设置";
  // During the folder event, Obsidian can still expose the old child paths.
  await moveScaffoldRecords(app,settings,plugin,folder,"设置");
  for (const [previous,item] of [...files]) {
    if (previous === "设置" || previous.startsWith("设置/")) {
      files.delete(previous);
      item.path = previous.replace(/^设置/,"归档的设置");
      files.set(item.path,item);
    }
  }
  const journal = files.get("归档的设置/模版/日记.md");
  await moveScaffoldRecords(app,settings,plugin,journal,"设置/模版/日记.md");
  const excluded = await getScaffoldNotePaths(app,settings,plugin);
  assert.equal(excluded.size,15);
  assert.ok(excluded.has(home.path)); assert.ok(excluded.has(journal.path));
  assert.equal(excluded.has("Home.md"),false);
  assert.deepEqual((await plugin.readPluginData()).srsData,{kept:7});

  const original = await note("Templates/日记.md",legacyJournalTemplates["日记"]);
  files.delete(original.path);
  original.path = "老库日记模板.md";
  files.set(original.path,original);
  await moveScaffoldRecords(app,settings,plugin,original,"Templates/日记.md");
  const custom = await note("Templates/日记.md",legacyJournalTemplates["日记"]+"手写");
  files.delete(custom.path);
  custom.path = "我的日记模板.md";
  files.set(custom.path,custom);
  await moveScaffoldRecords(app,settings,plugin,custom,"Templates/日记.md");
  const afterLegacyMove = await getScaffoldNotePaths(app,settings,plugin);
  assert.ok(afterLegacyMove.has(original.path));
  assert.equal(afterLegacyMove.has(custom.path),false);
});

test("monthly archive indexes both Chinese and English logs, preserving full handwritten snapshots",async()=>{
  const {app,settings,note,files}=setup();
  const today=new Date(), previous=new Date(today.getFullYear(),today.getMonth()-1,1);
  const month=[previous.getFullYear(),String(previous.getMonth()+1).padStart(2,"0")].join("-");
  const old="## Tasks\n- [ ] 拿样品\n# Log\n## 上午\n客户回信了。\n";
  const modern="## 今日三件事\n- [x] 回信\n## 记录\n### 客户反馈\n写下第二天的观察。\n***\n";
  await note("个人/日记/"+month+"-01.md",old); await note("个人/日记/"+month+"-02.md",modern);
  await note("个人/日记/"+month+"-03.md","## 记录\n### 空子节\n## 后记\n同级以后的文字。");
  await note("个人/日记/"+month+"-04.md","## Log\n### Empty\n# Appendix\n上级以后的文字。");
  await archiveMonthlyDaily(app,settings);
  const file=files.get("4-Archive/Daily/"+month+".md"), before=file.content;
  assert.match(before, /#Log\|/);assert.match(before, /#记录\|/);
  assert.doesNotMatch(before, /-0[34]#(?:Log|记录)\|/);
  assert.ok(before.includes(old));assert.ok(before.includes(modern));
  await archiveMonthlyDaily(app,settings);assert.equal(file.content,before);
});

test("nine default and four optional templates match their public schema and writing surface", async () => {
  const { app, settings, plugin, files } = setup();
  plugin.settings = settings;
  await scaffoldVault(app, settings, plugin);
  const { defaultTemplateNames, optionalTemplateNames } = entry.exports;
  assert.equal(defaultTemplateNames.length, 9);
  assert.equal(optionalTemplateNames.length, 4);
  const pathFor = name => settings.templatesPath + "/" + name + ".md";
  for (const name of optionalTemplateNames) assert.ok(!files.has(pathFor(name)));
  for (const name of optionalTemplateNames) {
    assert.equal(await installSelectedTemplate(app, plugin, name), "created");
    assert.equal(await installSelectedTemplate(app, plugin, name), "kept");
  }
  const tags = { 灵感卡片:"灵感", 项目计划:"项目", 项目复盘:"复盘", 学习笔记:"学习", 概念卡片:"概念",
    会议记录:"会议", 日记:"日记", 每周回顾:"周回顾", 人物卡片:"人脉", 习惯追踪:"习惯", 检查清单:"清单" };
  const headings = {
    会议记录: ["议题与背景","结论与分歧","待办跟进"], 项目计划: ["目标与交付","验收标准","下一步行动","关键决定"],
    日记: ["今日待办","今日记录","今日回看"], 每周回顾: ["这周推进了什么","下周先做哪件","自动统计"],
  };
  for (const [name, source] of Object.entries(stockTemplates)) {
    assert.equal(files.get(pathFor(name)).content, source);
    const [, properties, body] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
    assert.ok(properties.split(/\r?\n/).includes("tags: [" + (tags[name] ?? "") + "]"));
    assert.doesNotMatch(source, /^stage:|\[\[\]\]|问题::答案|^\s*- \[ \]/m);
    const sections = Array.from(body.matchAll(/^## (.+)$/gm), match => match[1].trim());
    if (name === "通用笔记") assert.equal(body.trim(), "");
    else assert.ok(sections.length >= 3 && sections.length <= 4, name);
    if (headings[name]) assert.deepEqual(sections, headings[name]);
  }
  assert.match(stockTemplates.学习笔记, /^review_stage: ""$/m);
  assert.match(stockTemplates.概念卡片, /^review_stage: 费曼$/m);
  assert.match(stockTemplates.网页剪藏, /^url: ""$/m);
});

test("official 0.1.3/4 factory assets and 0.1.5 journal variants upgrade by full content only", async () => {
  const { app, settings, plugin, note, files } = setup();
  const { defaultTemplateNames, optionalTemplateNames } = entry.exports;
  for (const [name, original] of Object.entries(legacyJournalTemplates)) {
    assert.equal(await factoryState(name, original), "historical", name);
    assert.equal(await factoryState(name, original + "手写内容"), "custom", name);
    await note(settings.templatesPath + "/" + name + ".md", original);
  }
  for (const [name, original] of Object.entries(factory015)) {
    assert.equal(await factoryState(name, original), "historical", name);
    assert.equal(await factoryState(name, original.replace(/(: 日记|: 每周回顾)/, "$1 [改]")), "custom", name);
  }
  const journal = files.get(settings.templatesPath + "/日记.md");
  journal.content = "\uFEFF---\r\ntype: 日记\r\n---\r\n\r\n## Tasks\r\n\r\n## Log\r\n%% 我的提示 %%\r\n";
  const hash = s => createHash("sha256").update(s).digest("hex");
  const before = hash(journal.content);
  await scaffoldVault(app, settings, plugin);
  await scaffoldVault(app, settings, plugin);
  for (const name of defaultTemplateNames.filter(n => n !== "日记")) {
    assert.equal(files.get(settings.templatesPath + "/" + name + ".md").content, stockTemplates[name]);
  }
  for (const name of [...optionalTemplateNames, "读书笔记", "课程笔记"]) {
    assert.equal(files.get(settings.templatesPath + "/" + name + ".md").content, legacyJournalTemplates[name]);
  }
  await openDailyNote(app, settings, "2026-12-03");
  const generated = files.get(settings.dailyPath + "/2026-12-03.md").content;
  assert.deepEqual(Array.from(generated.matchAll(/^## (.+)$/gm), m => m[1].trim()), ["Tasks","Log"]);
  assert.equal(hash(journal.content), before);
});

test("a concurrent template edit or unsaved secondary view always wins an upgrade", async () => {
  for (const mode of ["concurrent-disk","secondary-draft"]) {
    const { app, settings, vault, workspace, note, written } = setup();
    const file = await note(settings.templatesPath + "/日记.md", factory015.日记);
    const original = file.content, mine = "## Tasks\r\n\r\n## Log\n我的编辑\n";
    if (mode === "concurrent-disk") {
      const process = vault.process;
      vault.process = (f, cb) => { f.content = mine; return process(f, cb); };
    } else {
      workspace.activeEditor = {file, editor:{getValue:() => original}};
      workspace.getLeavesOfType = () => [{view:Object.assign(new MarkdownView(), {
        file, getMode:()=>"source", editor:{getValue:() => mine},
      })}];
    }
    assert.equal((await installVaultTemplate(app, settings, "日记")).action,"kept");
    assert.equal(await readVaultTemplate(app, settings, "日记"), mine);
    assert.deepEqual(written,[]);
  }
});

test("missing template asks once, cancellation writes nothing and approval restores only that template", async () => {
  const { app, settings, vault } = setup();
  let prompt;
  let calls = 0;
  app.onPrompt = modal => { calls++; prompt = modal; };
  const first = readVaultTemplate(app, settings, "灵感卡片");
  const second = readVaultTemplate(app, settings, "灵感卡片");
  assert.equal(calls, 1);
  prompt.close();
  const outcomes = await Promise.allSettled([first, second]);
  for (const result of outcomes) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /已取消补建/);
  }
  assert.equal(vault.getMarkdownFiles().length, 0);
  const approved = readVaultTemplate(app, settings, "灵感卡片");
  prompt.contentEl.buttons.find(button => button.label === "补建并继续").click();
  assert.equal(await approved, stockTemplates.灵感卡片);
  assert.deepEqual(vault.getMarkdownFiles().map(f => f.path), ["设置/模版/灵感卡片.md"]);
});

test("the first new journal uses upgraded stock before an open clean editor refreshes", async () => {
  const { app, settings, note, workspace, files } = setup();
  const old = factory015.日记;
  const template = await note(settings.templatesPath + "/日记.md", old);
  const editor = { text: old, getValue() { return this.text; } };
  workspace.activeEditor = { file: template, editor };
  await openDailyNote(app, settings, "2026-12-04");
  const journal = files.get(settings.dailyPath + "/2026-12-04.md");
  assert.match(journal.content, /^## 今日待办$/m);
  assert.match(journal.content, /^## 今日记录$/m);
  assert.doesNotMatch(journal.content, /^## 今日三件事$/m);
  assert.equal(template.content, stockTemplates.日记);
  assert.equal(await readVaultTemplate(app, settings, "日记"), stockTemplates.日记);
  // Once this view catches up, deliberately restoring the old text is a genuine draft.
  editor.text = stockTemplates.日记;
  assert.equal(await readVaultTemplate(app, settings, "日记"), stockTemplates.日记);
  editor.text = old;
  assert.equal(await readVaultTemplate(app, settings, "日记"), old);
});

test("input after the atomic write but before process resolves is used for the very first note", async () => {
  const { app, settings, note, workspace, vault, files } = setup();
  const old = factory015.日记, mine = "## Log\n刚刚输入的正文\n";
  const template = await note(settings.templatesPath + "/日记.md", old);
  workspace.activeEditor = { file: template, editor: { getValue: () => old } };
  const split = { text: old, getValue() { return this.text; } };
  workspace.getLeavesOfType = () => [{ view: Object.assign(new MarkdownView(), {
    file: template, getMode: () => "source", editor: split,
  }) }];
  const process = vault.process;
  vault.process = async (file, edit) => {
    await process(file, edit);
    if (file === template) split.text = mine;
  };
  await openDailyNote(app, settings, "2026-12-04");
  assert.equal(template.content, stockTemplates.日记);
  assert.match(files.get(settings.dailyPath + "/2026-12-04.md").content, /刚刚输入的正文/);
  // A newly opened editor containing the exact old text was not clean at the time of the write.
  workspace.activeEditor = { file: template, editor: { getValue: () => old } };
  workspace.getLeavesOfType = () => [];
  assert.equal(await readVaultTemplate(app, settings, "日记"), old);
});

test("an editor change at the atomic upgrade boundary becomes the source of the new journal", async () => {
  const { app, settings, note, workspace, files, vault } = setup();
  const old = factory015.日记, mine = "## Tasks\n\n## Log\n\n新增手写内容\n";
  const template = await note(settings.templatesPath + "/日记.md", old);
  const split = { text: old, getValue() { return this.text; } };
  workspace.activeEditor = { file: template, editor: { getValue: () => old } };
  workspace.getLeavesOfType = () => [{ view: Object.assign(new MarkdownView(), {
    file: template, getMode: () => "source", editor: split,
  }) }];
  const process = vault.process;
  vault.process = (file, edit) => {
    if (file === template) split.text = mine;
    return process(file, edit);
  };
  await openDailyNote(app, settings, "2026-12-04");
  assert.equal(template.content, old);
  assert.match(files.get(settings.dailyPath + "/2026-12-04.md").content, /## Log\n\n新增手写内容/);
});
