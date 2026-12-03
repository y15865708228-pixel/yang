const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");
const { wikiFixture } = require("./fixtures/wiki-150.cjs");

class Element {
  constructor(tag, options = {}) {
    Object.assign(this, { tag, text: "", children: [], style: {}, handlers: {}, ...options });
  }
  createEl(tag, options) {
    const child = new Element(tag, options);
    this.children.push(child);
    return child;
  }
  createDiv(options) { return this.createEl("div", options); }
  addClass() {}
  setText(text) { this.text = text; }
  empty() { this.text = ""; this.children = []; }
  appendText(text) { this.text += text; }
  focus() {}
  addEventListener(name, cb) { this.handlers[name] = cb; }
  click() { return this.handlers.click({ preventDefault() {} }); }
  find(tag, text) {
    if (this.tag === tag && (text === undefined || this.text === text)) return this;
    for (const child of this.children) {
      const found = child.find(tag, text);
      if (found) return found;
    }
  }
}
class Modal {
  constructor(app) { this.app = app; this.contentEl = new Element("div"); this.titleEl = new Element("h1"); }
  close() { this.onClose(); }
}
const host = { normalizePath: path.posix.normalize, TFile: class {}, Modal, Notice: class {} };
const moduleOut = { exports: {} };
const bundle = buildSync({ stdin: { resolveDir: path.resolve(__dirname, ".."), contents:
  'export * from "./src/wiki/local-search"; export * from "./src/wiki/query"; export * from "./src/wiki/wiki-chat-modal"; export {buildEmbeddingIndex} from "./src/wiki/embedding-index";' },
  bundle: true, write: false, platform: "node", format: "cjs", external: ["obsidian"], loader: { ".md": "text" } });
compileFunction(bundle.outputFiles[0].text, ["module", "exports", "require"])(moduleOut, moduleOut.exports,
  name => name === "obsidian" ? host : require(name));
const { queryWiki, searchLocalWiki, invalidateWikiSearchFile, saveQueryAsWiki, WikiChatModal, buildEmbeddingIndex } = moduleOut.exports;

function harness(notes, edges = []) {
  const files = new Map(), links = {}, calls = [], opened = [];
  const create = ({path: name, body, fm = {}}) => {
    const f = Object.assign(new host.TFile(), { path: name, body, fm, basename: path.posix.basename(name, ".md"), stat: { mtime: 1, size: body.length } });
    files.set(name, f);
    return f;
  };
  notes.forEach(create);
  for (const [from, to] of edges) (links[from] ??= {})[to] = 1;
  const app = {
    metadataCache: { getFileCache: f => ({ frontmatter: f.fm }), resolvedLinks: links },
    vault: { getMarkdownFiles: () => [...files.values()], cachedRead: async f => f.body,
      getAbstractFileByPath: p => files.get(p), create: async (name, body) => create({path: name, body}) },
    workspace: { getLeaf: () => ({ openFile: async f => { opened.push(f.path); } }) }
  };
  const provider = { chat: async msgs => { calls.push(msgs); return "参见本轮资料 [1]"; },
    embed() { assert.fail("仅配置 Chat 的 Wiki 用户不应发出向量请求"); } };
  const data = {};
  const settings = { wikiPath: "Wiki", templatesPath: "Templates", llm: {
    provider: "openai-compat", model: "deepseek-v4-flash", baseURL: "https://api.deepseek.com/v1", embeddingModel: "" } };
  const plugin = { settings, app, llmProvider: provider, embeddingProvider: null,
    readPluginData: async () => data, updatePluginData: cb => cb(data) };
  return { app, settings, plugin, provider, calls, files, opened };
}
function evidence(msgs) {
  return JSON.parse(msgs.at(-1).content.split("本轮证据（JSON）：\n")[1].split("\n我的问题：")[0]);
}

test("150 篇中文 Wiki：40 个自然问题的召回、真实引用与 10 个无依据问题（只配 Chat）", async t => {
  const { notes, edges, questions, noEvidence } = wikiFixture();
  const { app, plugin, provider, settings } = harness(notes, edges);
  assert.equal(notes.length, 150);
  assert.equal(questions.length, 40);
  assert.equal(noEvidence.length, 10);
  const counts = {}, misses = [];
  let sends = 0;
  provider.chat = async msgs => {
    sends++;
    const fact = questions.find(q => msgs.at(-1).content.endsWith("我的问题：" + q.question));
    const hit = evidence(msgs).find(e => fact && e.passage.includes(fact.answer));
    return hit ? fact.answer + " [" + hit.id + "]" : "资料不足";
  };
  for (const q of questions) {
    const local = await searchLocalWiki(app, settings, q.question);
    const result = await queryWiki(app, plugin, provider, q.question);
    const rank = local.paths.indexOf(q.target);
    if (rank >= 0 && rank < 5 && result.citations[0]?.page.path === q.target && result.answer.includes(q.answer)) {
      counts[q.kind] = (counts[q.kind] ?? 0) + 1;
    } else misses.push({ question: q.question, rank, actual: result.citations[0]?.page.path });
    assert.equal(result.method, "本地检索");
  }
  t.diagnostic("Top-5 且发送答题事实并引用正确来源 " + JSON.stringify(counts) + "，未命中 " + JSON.stringify(misses));
  assert.equal(sends, questions.length);
  for (const kind of ["title","alias","tags","body","neighbor"]) assert.ok(counts[kind] >= 7, kind);
  assert.ok(misses.length <= 4);
  const weak = [];
  for (const question of noEvidence) {
    const ranked = await searchLocalWiki(app, settings, question);
    if (ranked.paths.length) weak.push({question, first: ranked.paths[0]});
    const result = await queryWiki(app, plugin, provider, question);
    assert.deepEqual(result.citations, []);
  }
  assert.deepEqual(weak, []);
  assert.equal(sends, 40, "无证据直接返回，避免发出付费请求");
});

const sample = [
  { path: "Wiki/手册/铜线.md", fm: { aliases: ["赤线工艺"] }, body: "---\nsecret: 禁止外发甲\n---\n## 取样\n铜线先贴红签。%% 禁止外发乙 %% [说明](https://example.org/禁止外发己) [[禁止外发庚|档案]]" },
  { path: "Wiki/石桥.md", body: "石桥附件侧重桥面排水。" },
  { path: "Wiki/绝缘.md", body: "先用遮罩覆盖端子。" },
  { path: "Wiki-私人/铜线.md", body: "禁止外发丙" },
  { path: "Wiki/模板/铜线.md", body: "禁止外发丁" },
  { path: "Wiki/lint-report.md", body: "禁止外发戊" },
];

test("多轮保留同一 assistant 对象，换话题和空证据隔离，保存验证真实路径", async () => {
  const { app, plugin, provider, settings, files } = harness(sample);
  settings.templatesPath = "Wiki/模板";
  const messages = [], returned = [];
  provider.chatTurn = async msgs => {
    messages.push(msgs);
    const e = evidence(msgs)[0];
    const answer = { role: "assistant", content: "根据这页 [" + e.id + "] [[伪造页面]] [99]" };
    returned.push(answer);
    return answer;
  };
  const first = await queryWiki(app, plugin, provider, "赤线工艺如何取样？");
  assert.equal(first.citations[0].page.path, sample[0].path);
  const second = await queryWiki(app, plugin, provider, "它具体怎么操作？", [first]);
  assert.equal(second.citations[0].page.path, sample[0].path);
  assert.equal(messages[1][1], returned[0]);
  assert.ok(!JSON.stringify(messages).includes("禁止外发"));
  const third = await queryWiki(app, plugin, provider, "那石桥呢？", [first, second]);
  assert.equal(third.citations[0].page.path, sample[1].path);
  assert.equal(messages[2].length, 1);
  for (const query of ["用一句话总结", "举一个例子", "请展开说明", "换成表格"]) {
    const followUp = await queryWiki(app, plugin, provider, query, [first]);
    assert.equal(followUp.citations[0].page.path, sample[0].path);
    assert.equal(messages.at(-1)[1], returned[0]);
  }
  const saved = await saveQueryAsWiki(app, settings, first);
  const text = files.get(saved).body;
  assert.ok(text.includes("[[Wiki/手册/铜线]]"));
  assert.ok(!text.includes("[[伪造页面]]"));
  assert.ok(!text.includes("[99]"));
  assert.equal(await saveQueryAsWiki(app, settings, first), "");
  await assert.rejects(saveQueryAsWiki(app, settings, { ...first }), /来源/);
  const stale = files.get(sample[0].path);
  stale.body = "## 取样\n铜线先贴黄签。";
  invalidateWikiSearchFile(stale); // Some filesystems preserve mtime on a rapid edit.
  await assert.rejects(saveQueryAsWiki(app, settings, second), /来源/);
  const updated = await queryWiki(app, plugin, provider, "铜线如何取样？");
  assert.match(updated.citations[0].excerpt, /黄签/);
});

test("显式开启向量后融合本地和语义排名，挂起或失败时仍能回到本地", async () => {
  const { app, plugin, provider, settings, calls } = harness(sample.slice(0, 3));
  settings.llm.embeddingModel = "BAAI/bge-m3";
  settings.llm.embeddingBaseURL = "https://vectors.example/v1";
  const requests = [];
  const vectors = { embed: async (texts, purpose) => {
    requests.push(purpose);
    return texts.map(text => purpose === "query" || text.includes("遮罩") ? [1, 0] : [0, 1]);
  } };
  plugin.embeddingProvider = vectors;
  assert.equal(await buildEmbeddingIndex(app, settings, vectors, plugin), 3);
  const mixed = await queryWiki(app, plugin, provider, "铜线取样");
  assert.equal(mixed.method, "混合检索");
  const paths = evidence(calls.at(-1)).map(e => e.path);
  assert.ok(paths.includes(sample[0].path) && paths.includes(sample[2].path));
  assert.equal(requests.filter(v => v === "query").length, 1);
  for (const embed of [() => new Promise(() => {}), async () => { throw new Error("网络错误"); }]) {
    vectors.embed = embed;
    const answer = await queryWiki(app, plugin, provider, "铜线取样", [], { vectorTimeoutMs: 10 });
    assert.match(answer.method, /本轮使用本地/);
    assert.equal(answer.citations[0].page.path, sample[0].path);
  }
});

test("本轮已超时后解除索引数据读取阻塞，旧向量服务仍然零请求", async () => {
  const { app, plugin, provider, settings } = harness(sample.slice(0, 2));
  let queries = 0;
  const vectors = { embed: async (texts, purpose) => {
    if (purpose === "query") queries++;
    return texts.map(() => [1]);
  } };
  plugin.embeddingProvider = vectors;
  await buildEmbeddingIndex(app, settings, vectors, plugin);
  const data = await plugin.readPluginData();
  let release;
  plugin.readPluginData = () => new Promise(resolve => { release = () => resolve(data); });
  const result = await queryWiki(app, plugin, provider, "铜线", [], { vectorTimeoutMs: 10 });
  assert.match(result.method, /本轮使用本地/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queries, 0);
});

test("打开模态后可提问、保存并点击真实引用，窗口关闭后丢弃未完成结果", async () => {
  const { app, plugin, provider, opened } = harness(sample.slice(0, 3));
  const modal = new WikiChatModal(app, plugin, provider);
  modal.onOpen();
  const ask = async question => {
    modal.contentEl.find("input").value = question;
    await modal.contentEl.find("button", "发送").click();
  };
  await ask("铜线先做什么？");
  await modal.contentEl.find("button", "保存为 Wiki 页面").click();
  assert.ok(modal.contentEl.find("button", "已保存"));
  await modal.contentEl.find("a", "铜线").click();
  assert.deepEqual(opened, [sample[0].path]);
  modal.onOpen();
  let finish, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  provider.chat = async () => { entered(); return await new Promise(resolve => { finish = resolve; }); };
  const pending = ask("石桥讨论什么？");
  await waiting;
  assert.equal(modal.contentEl.find("button", "发送").disabled, true);
  modal.close();
  finish("调研结果 [1]");
  await pending;
  assert.deepEqual(modal.contentEl.children, []);
});

test("网络往返中证据移动或配置更换会丢弃结果，模型无法为检索集外链接背书", async () => {
  const { app, settings, provider, plugin, files } = harness(sample.slice(0,3));
  provider.chat = async () => "[[不存在的链接]] [55]";
  const empty = await queryWiki(app, plugin, provider, "铜线取样");
  assert.deepEqual(empty.citations, []);
  await assert.rejects(saveQueryAsWiki(app, settings, empty), /来源/);
  provider.chat = async () => { files.get(sample[0].path).path = "Private/changed.md"; return "[1]"; };
  await assert.rejects(queryWiki(app, plugin, provider, "铜线取样"), /位置/);
  files.delete(sample[0].path);
  provider.chat = async () => { plugin.settings.wikiPath = "Different"; return "[1]"; };
  await assert.rejects(queryWiki(app, plugin, provider, "石桥"), /变化/);
});
