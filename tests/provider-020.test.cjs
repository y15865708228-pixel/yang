const assert = require("node:assert/strict");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const path = require("node:path");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  stdin: { contents: 'export * from "./src/llm/provider"; export * from "./src/llm/presets"; export * from "./src/settings";',
    resolveDir: path.join(__dirname, "..") },
  bundle: true, platform: "node", format: "cjs", loader: { ".md": "text" }, external: ["obsidian"], write: false,
}).outputFiles[0].text;

function fixture(reply, extra = {}) {
  const requests = [];
  const host = { PluginSettingTab: class {}, Modal: class {}, requireApiVersion: () => false, ...extra,
    requestUrl: async req => {
      const body = JSON.parse(req.body);
      requests.push({ ...req, body });
      return { status: 200, json: await reply(body, req) };
    } };
  const module = { exports: {} };
  compileFunction(bundle, ["module", "exports", "require"])(module, module.exports, name => name === "obsidian" ? host : require(name));
  return { ...module.exports, requests, host };
}
const ask = [{ role: "user", content: "月度复盘" }];
const deep = { provider: "openai-compat", baseURL: "https://api.deepseek.com", apiKey: "chat-test", model: "deepseek-flash", temperature: 0.3 };
const local = { embeddingBaseURL: "http://localhost:11434/v1", embeddingModel: "bge-m3" };
const simple = content => ({ choices: [{ message: { content }, finish_reason: "stop" }] });
const dense = input => ({ data: input.map((_, index) => ({ index, embedding: [index + 1, 1] })) });

test("chat and embeddings work independently via Obsidian native transport; Chat-only makes zero vector calls", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected browser request"); });
  const f = fixture((body, req) => req.url.endsWith("/embeddings") ? dense(body.input) : simple("正文"));
  const chat = f.createChatProvider(deep);
  assert.equal(f.createEmbeddingProvider(deep), null);
  assert.equal(await chat.chat(ask, "中文回答"), "正文");
  assert.deepEqual(f.requests.map(r => r.url), ["https://api.deepseek.com/chat/completions"]);
  assert.equal(f.requests[0].headers.Authorization, "Bearer chat-test");
  assert.ok(!("temperature" in f.requests[0].body));
  const config = { ...deep, ...local, apiKey: "" };
  assert.equal(f.createChatProvider(config), null);
  assert.deepEqual(await f.createEmbeddingProvider(config).embed(["甲"]), [[1, 1]]);
  assert.equal(f.requests[1].headers.Authorization, undefined);
  assert.equal(f.requests[1].url, "http://localhost:11434/v1/embeddings");
  assert.equal(f.createEmbeddingProvider({ ...config, embeddingEnabled: false }), null);
  assert.equal(f.createEmbeddingProvider({ ...deep, embeddingBaseURL: "https://vectors.example/v1", embeddingModel: "m" }), null);
});

test("Kimi reasoning can round-trip only with its original provider and assistant object", async () => {
  const f = fixture(() => ({ choices: [{ message: { reasoning_content: "wire-only", content: "<think>hidden</think>答案" } }] }));
  const config = { ...deep, baseURL: "https://api.moonshot.cn/v1", model: "kimi-k3" };
  const provider = f.createChatProvider(config);
  const turn = await provider.chatTurn(ask, "只依据材料");
  assert.deepEqual(turn, { role: "assistant", content: "答案" });
  await provider.chat([...ask, turn, { role: "user", content: "然后？" }]);
  assert.equal(f.requests[1].body.messages[1].reasoning_content, "wire-only");
  assert.ok(!("temperature" in f.requests[1].body));
  await f.createChatProvider(config).chat([...ask, turn]);
  assert.ok(!("reasoning_content" in f.requests[2].body.messages[1]));
  assert.doesNotMatch(JSON.stringify(turn), /wire-only|hidden/);
});

test("reasoning-only, filtered and truncated responses never become notes; use native final text blocks", async () => {
  for (const [msg, reason] of [[{ reasoning_content: "private" }, "stop"], [{ content: "部分" }, "length"],
    [{ content: "部分" }, "content_filter"], [{ content: "<think>secret" }, "stop"]]) {
    const f = fixture(() => ({ choices: [{ message: msg, finish_reason: reason }] }));
    await assert.rejects(f.createChatProvider(deep).chat(ask), /模型/);
  }
  const f = fixture((_, req) => req.url.endsWith("/messages")
    ? { content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "甲" }, { type: "text", text: "乙" }] }
    : { candidates: [{ content: { parts: [{ thought: true, text: "hidden" }, { text: "甲" }, { text: "乙" }] } }] });
  for (const [provider, baseURL] of [["claude", "https://api.anthropic.com"], ["gemini", "https://generativelanguage.googleapis.com"]]) {
    const ai = f.createChatProvider({ ...deep, provider, baseURL });
    assert.equal(await ai.chat(ask, "规则"), "甲乙");
  }
  const mini = fixture(() => simple("可见"));
  await mini.createChatProvider({ ...deep, model: "MiniMax-M3.1-Flash" }).chat(ask);
  assert.equal(mini.requests[0].body.reasoning_split, true);
  assert.ok(!("temperature" in mini.requests[0].body));
});

test("native Gemini vector protocol follows the selected vector endpoint, regardless of Chat protocol", async () => {
  const f = fixture((body, req) => req.url.endsWith(":batchEmbedContents")
    ? { embeddings: body.requests.map(() => ({ values: [1, 1] })) } : dense(body.input));
  const base = "https://generativelanguage.googleapis.com";
  const config = { ...deep, embeddingBaseURL: base, embeddingModel: "gemini-embedding-2", embeddingApiKey: "vec-test" };
  const vector = f.createEmbeddingProvider(config);
  await vector.embed(["资料", "别名"], "document");
  await vector.embed(["出处"], "query");
  assert.equal(f.requests[0].url, base + "/v1beta/models/gemini-embedding-2:batchEmbedContents");
  assert.equal(f.requests[0].headers["x-goog-api-key"], "vec-test");
  assert.equal(f.requests[0].headers.Authorization, undefined);
  assert.equal(f.requests[0].body.requests[1].content.parts[0].text, "title: none | text: 别名");
  assert.equal(f.requests[1].body.requests[0].content.parts[0].text, "task: search result | query: 出处");
  assert.ok(!("taskType" in f.requests[1].body.requests[0]));
  await f.createEmbeddingProvider({ ...deep, provider: "gemini", baseURL: base, ...local }).embed(["local"]);
  assert.equal(f.requests[2].url, local.embeddingBaseURL + "/embeddings");
  assert.equal(f.requests[2].headers["x-goog-api-key"], undefined);
  await f.createEmbeddingProvider({ ...config, embeddingModel: "gemini-embedding-001" }).embed(["检索"], "query");
  assert.equal(f.requests[3].body.requests[0].taskType, "RETRIEVAL_QUERY");
});

test("GLM separates Coding Plan credentials from general PaaS, even on the same host", async () => {
  const f = fixture(body => dense(body.input));
  const config = { ...deep, baseURL: "https://open.bigmodel.cn/api/coding/paas/v4",
    embeddingBaseURL: "https://open.bigmodel.cn/api/paas/v4", embeddingModel: "embedding-3" };
  assert.equal(f.createEmbeddingProvider(config), null);
  await assert.rejects(f.createProvider(config).embed(["文档"]), /Embedding API Key/);
  assert.equal(f.requests.length, 0);
  await f.createEmbeddingProvider({ ...config, embeddingApiKey: "paas-key" }).embed(["文档"]);
  assert.equal(f.requests[0].headers.Authorization, "Bearer paas-key");
});

test("provider limits split count and long UTF-8 inputs, restoring one vector per original in order", async () => {
  for (const [baseURL, model, limit] of [
    ["https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", "qwen3.7-text-embedding-flash", 20],
    ["https://dashscope.aliyuncs.com/compatible-mode/v1", "text-embedding-v4", 10],
    ["https://open.bigmodel.cn/api/paas/v4", "embedding-3", 64],
    ["https://api.siliconflow.cn/v1", "BAAI/bge-m3", 8],
  ]) {
    const f = fixture(body => ({ data: body.input.map((v, index) => ({ embedding: [Number(v), 1], index })).reverse() }));
    const texts = Array.from({ length: limit + 1 }, (_, i) => String(i + 1));
    const ai = f.createEmbeddingProvider({ ...deep, baseURL, embeddingModel: model });
    assert.deepEqual(await ai.embed(texts), texts.map(x => [Number(x), 1]));
    assert.deepEqual(f.requests.map(r => r.body.input.length), [limit, 1]);
  }
  const f = fixture(body => dense(body.input));
  const original = "中文😀".repeat(600);
  const results = await f.createEmbeddingProvider({ ...deep, ...local }).embed([original, "末页"]);
  assert.equal(results.length, 2);
  const chunks = f.requests.flatMap(req => req.body.input);
  assert.equal(chunks.slice(0, -1).join(""), original);
  assert.ok(chunks.every(text => Buffer.byteLength(text) <= 2048 && !text.includes("\uFFFD")));
});

test("invalid order/count, non-finite, zero, and varying dimensions reject before returning an indexable result", async () => {
  const baseURL = "https://open.bigmodel.cn/api/paas/v4";
  for (const rows of [
    [{ index: 0, embedding: [1] }], [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }],
    [{ index: 0, embedding: [1] }, { index: 2, embedding: [1] }], [{ embedding: [1] }, { embedding: [1] }],
    [{ index: 0, embedding: [0] }, { index: 1, embedding: [1] }],
    [{ index: 0, embedding: [1] }, { index: 1, embedding: [1, 2] }],
    [{ index: 0, embedding: [1] }, { index: 1, embedding: [Infinity] }],
  ]) {
    const f = fixture(() => ({ data: rows }));
    await assert.rejects(f.createEmbeddingProvider({ ...deep, baseURL, embeddingModel: "embedding-3" }).embed(["一", "二"]), /Embedding/);
  }
});

test("native transport omits raw service errors, secrets and private note contents", async () => {
  const f = fixture(() => simple("unexpected"));
  f.host.requestUrl = async () => ({ status: 403, json: { error: "private-note-content chat-test" } });
  await assert.rejects(f.createChatProvider(deep).chat(ask), err => /403/.test(err.message) && !/chat-test|private-note-content/.test(err.message));
});

test("settings default to a folded vector section; shortcuts focus it, and both test buttons use their own service", async () => {
  const rows = [], notices = [];
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.isConnected = true; }
    createEl(tag, attrs = {}) { const el = new Element(tag); Object.assign(el, attrs); this.children.push(el); return el; }
    empty() { this.children = []; rows.length = 0; }
    focus() { this.focused = true; }
    scrollIntoView() {}
  }
  class Control {
    constructor() { this.selectEl = new Element("select"); this.inputEl = new Element("input"); this.options = new Map(); }
    addOption(id, label) { this.options.set(id, label); return this; }
    setValue(value) { this.value = value; return this; }
    setButtonText(value) { this.label = value; return this; }
    onChange(change) { this.change = change; return this; }
    onClick(click) { this.click = click; return this; }
    setLimits() { return this; } setDynamicTooltip() { return this; } setDisabled() { return this; }
  }
  class Setting {
    constructor(parent) { this.parent = parent; rows.push(this); }
    setName(name) { this.name = name; return this; }
    setHeading() { return this; }
    setDesc() { return this; }
    addDropdown(fn) { return this.addText(fn); } addButton(fn) { return this.addText(fn); } addSlider(fn) { return this.addText(fn); }
    addText(fn) { this.control = new Control(); fn(this.control); return this; }
  }
  const f = fixture((b, req) => req.url.endsWith("embeddings") ? dense(b.input) : simple("OK"), {
    Setting, Notice: class { constructor(msg) { notices.push(msg); } },
    PluginSettingTab: class { constructor(app) { this.app = app; this.containerEl = new Element("div"); } },
  });
  const app = { setting: { open() {}, openTabById(id) { assert.equal(id, "pensea"); } } };
  const config = { ...deep, apiKey: "", embeddingEnabled: false, embeddingModel: "" };
  const tab = new f.PenseaSettingTab(app, { settings: { llm: config }, saveSettings: async () => {} });
  tab.display();
  const row = name => rows.find(item => item.name === name);
  const button = label => rows.find(item => item.control?.label === label).control;
  assert.equal(row("Chat 服务").control.value, "deepseek");
  assert.equal(row("检索方式").control.value, "off");
  assert.equal(row("检索方式").parent.open, false);
  assert.ok(!row("检索方式").control.options.has("kimi"));
  assert.ok(!Array.from(row("Chat 服务").control.options.values()).some(v => /Coding/.test(v)));
  f.openPenseaSettings(app, "embedding");
  assert.equal(row("检索方式").parent.open, true);
  assert.equal(row("检索方式").control.selectEl.focused, true);
  await row("检索方式").control.change("ollama");
  assert.equal(row("检索方式").control.value, "ollama");
  await button("测试 Embedding").click();
  assert.match(notices.at(-1), /Embedding 连接成功/);
  assert.ok(f.requests.every(r => r.url === local.embeddingBaseURL + "/embeddings"));
  const count = f.requests.length;
  await row("Chat API Key").control.change("test");
  await button("测试 Chat").click();
  assert.match(notices.at(-1), /Chat 连接成功/);
  assert.equal(f.requests.length, count + 1);
  assert.equal(f.requests.at(-1).url, deep.baseURL + "/chat/completions");
  await row("检索方式").control.change("off");
  assert.equal(config.embeddingEnabled, false);
  assert.equal(config.embeddingModel, "bge-m3");
  assert.equal(f.createEmbeddingProvider(config), null);
  await row("Chat 服务").control.change("kimi");
  assert.equal(config.apiKey, "");
  assert.equal(config.model, "kimi-k3");
  const kimi = config.baseURL;
  Object.assign(config, { embeddingBaseURL: "", embeddingModel: "", embeddingApiKey: "dedicated-old" });
  await row("Chat 服务").control.change("silicon");
  assert.equal(config.embeddingBaseURL, kimi);
  await row("检索方式").control.change("silicon");
  assert.equal(config.embeddingApiKey, "");
  Object.assign(config, { apiKey: "shared-old", embeddingBaseURL: config.baseURL, embeddingModel: "BAAI/bge-m3" });
  await row("Chat 服务").control.change("deepseek");
  assert.equal(config.embeddingApiKey, "shared-old");
});

test("1.13+ settings index real provider fields and focus optional vector controls on demand", async () => {
  const f = fixture(() => { throw new Error("unexpected service request"); }, {
    requireApiVersion: version => version === "1.13.0",
    PluginSettingTab: class {
      constructor(app) { this.app = app; }
      update() { this.definitions = this.getSettingDefinitions(); }
    },
  });
  const app = { setting: { open() {}, openTabById() {} } };
  const plugin = { settings: { llm: { ...deep, embeddingEnabled: false } }, saveSettings: async () => {} };
  const tab = new f.PenseaSettingTab(app, plugin);
  tab.update();
  const vectorPage = tab.definitions.find(item => item.type === "page" && item.name.includes("Embedding"));
  assert.deepEqual(vectorPage.items.map(item => item.name), ["检索方式"]);
  const fields = tab.definitions.flatMap(item => item.items ?? []);
  assert.ok(fields.some(item => item.name === "Chat API Key"));
  assert.ok(fields.some(item => item.name === "Chat API 地址"));
  let select;
  const row = { addDropdown(build) {
    select = {
      selectEl: { focus() {}, scrollIntoView() {} },
      addOption() { return this; }, setValue() { return this; }, onChange(callback) { this.change = callback; return this; },
    };
    build(select);
    return this;
  } };
  assert.equal(vectorPage.items[0].render(row), undefined);
  await select.change("ollama");
  assert.equal(plugin.settings.llm.embeddingModel, "bge-m3");
  assert.equal(plugin.settings.llm.embeddingEnabled, true);
  f.openPenseaSettings(app, "embedding");
  assert.ok(tab.definitions.some(item => item.name === "Embedding API 地址"));
  tab.hide();
  assert.ok(tab.getSettingDefinitions().some(item => item.type === "page" && item.name.includes("Embedding")));
});

test("native SSE filters typed reasoning and in-band think blocks split across events", async t => {
  const f = fixture(() => { throw Error("unexpected native request"); });
  const frames = [
    { reasoning_content: "wire only" }, { content: "<thi" }, { content: "nk>私密" },
    { content: "</th" }, { content: "ink>可见" },
  ].map(delta => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n";
  t.mock.method(globalThis, "fetch", () => { throw Error("unexpected browser request"); });
  f.host.requestUrl = async req => {
    assert.equal(JSON.parse(req.body).stream, true);
    return { status: 200, text: frames };
  };
  let answer = "";
  for await (const text of f.createChatProvider(deep).stream(ask)) answer += text;
  assert.equal(answer, "可见");
});
test("an SSE server omitting its opening reasoning tag never exposes the preceding fragment", async () => {
  const f = fixture(() => { throw Error("unexpected native request"); });
  const frames = ["私有推理", "</think>", "结论"].map(content =>
    "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n").join("");
  f.host.requestUrl = async () => ({ status: 200, text: frames + "data: [DONE]\n\n" });
  const received = [];
  for await (const text of f.createChatProvider(deep).stream(ask)) received.push(text);
  assert.equal(received.join(""), "结论");
});

test("native SSE preserves the first visible frame after a UTF-8 BOM", async () => {
  const f = fixture(() => { throw Error("expected event stream"); });
  f.host.requestUrl = async () => ({ status: 200, text:
    '\uFEFFdata: {"choices":[{"delta":{"content":"第一帧"}}]}\r\n\r\ndata: [DONE]\r\n' });
  const answer = [];
  for await (const text of f.createChatProvider(deep).stream(ask)) answer.push(text);
  assert.deepEqual(answer, ["第一帧"]);
});
