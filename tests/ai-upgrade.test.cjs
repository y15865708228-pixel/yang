globalThis.window = globalThis;
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

const { outputFiles } = buildSync({
  loader: { ".md": "text" },
  stdin: {
    resolveDir: path.join(__dirname, ".."),
    contents: `
      export { default as Plugin } from "./src/main";
      export { createProvider } from "./src/llm/provider";
      export { buildEmbeddingIndex, updateEmbeddingIndex, semanticSearch } from "./src/wiki/embedding-index";
      export { queryWiki } from "./src/wiki/query";
      export { lintWiki } from "./src/wiki/lint";
    `,
  },
  bundle: true, platform: "node", format: "cjs", external: ["obsidian"], write: false,
});
const host = {
  Plugin: class {}, ItemView: class {}, PluginSettingTab: class {}, Modal: class {},
  FuzzySuggestModal: class {}, Notice: class {}, TFile: class {}, TFolder: class {},
  normalizePath: (value) => value.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/|\/$/g, ""),
  requestUrl() { throw new Error("unexpected request"); },
};
const entry = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, (name) => name === "obsidian" ? host : require(name),
);
const { Plugin, createProvider, buildEmbeddingIndex, updateEmbeddingIndex, semanticSearch, queryWiki, lintWiki } = entry.exports;

async function openVault(data) {
  let stored = structuredClone(data);
  const plugin = new Plugin();
  plugin.loadData = async () => structuredClone(stored);
  plugin.saveData = async (next) => { stored = structuredClone(next); };
  await plugin.loadSettings();
  return plugin;
}

test("旧库只配置聊天时不启用向量，显式向量设置和评分在重启后保留", async () => {
  const srsData = { "概念.md": { repetitions: 6, interval: 28 } };
  for (const baseURL of ["https://api.deepseek.com", "https://api.moonshot.cn/v1", "https://chat.example/v1"]) {
    const data = { llm: { provider: "openai-compat", baseURL, model: "chat", apiKey: "fixture" }, srsData };
    const plugin = await openVault(data);
    assert.equal(plugin.settings.llm.embeddingEnabled, false);
    assert.equal(plugin.settings.llm.embeddingModel, "");
    await plugin.saveSettings();
    assert.equal(plugin.embeddingProvider, null);
    assert.deepEqual((await plugin.loadData()).srsData, srsData);
  }
  for (const embeddingModel of ["", "text-embedding-3-small"]) {
    const plugin = await openVault({ llm: { baseURL: "https://api.moonshot.ai/v1", embeddingModel, apiKey: "fixture" } });
    assert.equal(plugin.settings.llm.embeddingEnabled, false);
    assert.equal(plugin.settings.llm.embeddingModel, embeddingModel);
  }
  const separate = await openVault({ llm: { baseURL: "https://api.deepseek.com", embeddingBaseURL: "https://vectors.example",
    embeddingModel: "bge-m3", embeddingApiKey: "dedicated" }, srsData });
  assert.equal(separate.settings.llm.embeddingEnabled, true);
  await separate.saveSettings();
  assert.ok(separate.embeddingProvider);
  separate.settings.llm.embeddingEnabled = false;
  await separate.saveSettings();
  const reopened = await openVault(await separate.loadData());
  assert.equal(reopened.settings.llm.embeddingEnabled, false);
  assert.equal(reopened.settings.llm.embeddingModel, "bge-m3");
  assert.deepEqual((await reopened.loadData()).srsData, srsData);
  const historic = await openVault({ llm: { apiKey: "old" }, embeddingIndex: { "Wiki/资料.md": {} } });
  assert.equal(historic.settings.llm.baseURL, "https://api.openai.com/v1");
  assert.equal(historic.settings.llm.embeddingModel, "text-embedding-3-small");
  const gemini = await openVault({ llm: { provider: "gemini", baseURL: "https://generativelanguage.googleapis.com",
    apiKey: "gemini", embeddingBaseURL: "https://saved-but-inactive.example", embeddingApiKey: "legacy",
    embeddingModel: "embedding-model" } });
  await gemini.saveSettings();
  assert.equal(gemini.embeddingProvider, null);
  assert.equal(gemini.settings.llm.embeddingApiKey, "legacy");
  const empty = await openVault(null);
  assert.equal(empty.settings.llm.embeddingEnabled, false);
  assert.equal(empty.settings.llm.baseURL, "https://api.deepseek.com");
});

test("embedding credentials respect origin, including protocol and port", async (t) => {
  const requests = [];
  t.mock.method(host, "requestUrl", async (request) => {
    requests.push(request);
    return { status: 200, json: { data: [{ embedding: [1] }] } };
  });
  for (const provider of ["openai-compat", "claude"]) {
    const config = { provider, baseURL: "https://chat.example/api", apiKey: "test-chat", embeddingModel: "chosen" };
    const ai = createProvider(config);
    config.embeddingBaseURL = "https://CHAT.example:443/vector";
    await ai.embed(["fixture"]);
    assert.equal(requests.at(-1).headers.Authorization, "Bearer test-chat");
    for (const url of ["https://vectors.example", "http://chat.example", "https://chat.example:8443"]) {
      config.embeddingBaseURL = url;
      const before = requests.length;
      await assert.rejects(ai.embed(["fixture"]), /Embedding API Key/);
      assert.equal(requests.length, before);
    }
    config.embeddingApiKey = "test-dedicated";
    await ai.embed(["fixture"]);
    assert.equal(requests.at(-1).headers.Authorization, "Bearer test-dedicated");
    delete config.embeddingApiKey;
    config.embeddingBaseURL = "http://localhost:11434/v1";
    await ai.embed(["fixture"]);
    assert.equal(requests.at(-1).headers.Authorization, undefined);
  }
});

test("Wiki indexing, health checks and Q&A exclude a same-prefix sibling and old out-of-folder index entries", async () => {
  const wikiPath = "Notes/Wiki/";
  const allowed = "Notes/Wiki/Sub/Page.md";
  const peer = "Notes/Wiki/Sub/Related.md";
  const other = "Notes/Wiki-Private/Personal.md";
  const plugin = await openVault({ wikiPath, embeddingIndex: {
    [other]: { vector: [1], title: "private", updated: "" },
  } });
  const files = [allowed, peer, other].map((filePath) => Object.assign(new host.TFile(), {
    path: filePath, basename: path.posix.basename(filePath, ".md"), stat: { mtime: Date.now() },
  }));
  const app = {
    metadataCache: { getFileCache: () => ({}), resolvedLinks: { [allowed]: { [peer]: 1 } } },
    vault: {
      getMarkdownFiles: () => files,
      getAbstractFileByPath: (p) => ["Notes", "Notes/Wiki"].includes(p) ? new host.TFolder() : files.find((f) => f.path === p),
      cachedRead: async (file) => {
        assert.ok([allowed, peer].includes(file.path));
        return file.path === allowed ? "allowed text" : "peer text";
      },
      create: async (p, text) => {
        assert.equal(p, "Notes/Wiki/lint-report.md");
        assert.ok(!text.includes("Wiki-Private"));
      },
    },
  };
  const embeddings = [], prompts = [];
  const ai = {
    embed: async (texts) => { embeddings.push(...texts); return texts.map(() => [1]); },
    chat: async (messages) => { prompts.push(messages[0].content); return messages[0].content.startsWith("{") ? "[]" : "核实 [1]"; },
  };
  assert.deepEqual(await semanticSearch("question", ai, plugin), []);
  assert.deepEqual(embeddings, []);
  plugin.llmProvider = ai;
  await queryWiki(app, plugin, ai, "allowed");
  assert.match(prompts.at(-1), /allowed text/);
  await lintWiki(app, plugin.settings, ai);
  assert.match(prompts.at(-1), /Notes\/Wiki\/Sub\/Page.md/);
  assert.equal(await updateEmbeddingIndex(app, plugin.settings, ai, plugin), 2);
  assert.deepEqual(Object.keys((await plugin.loadData()).embeddingIndex), [allowed, peer]);
  assert.equal(await buildEmbeddingIndex(app, plugin.settings, ai, plugin), 2);
  assert.deepEqual(embeddings, ["allowed text", "peer text", "allowed text", "peer text"]);
  plugin.embeddingProvider = ai;
  assert.equal((await queryWiki(app, plugin, ai, "allowed")).method, "混合检索");
  assert.match(prompts.at(-1), /allowed text/);
  assert.ok(prompts.every((prompt) => !prompt.includes("Wiki-Private")));
});

function simulatedWiki(paths, onRead = () => {}) {
  const files = paths.map((filePath) => Object.assign(new host.TFile(), {
    path: filePath, basename: path.posix.basename(filePath, ".md"), stat: { mtime: Date.now() },
  }));
  const app = {
    metadataCache: { getFileCache: () => ({}) },
    vault: {
      getMarkdownFiles: () => files,
      getAbstractFileByPath: (p) => p === "Wiki" ? {} : files.find((f) => f.path === p),
      cachedRead: async (file) => {
        assert.ok(file.path.startsWith("Wiki/"), "read happened outside the configured folder");
        await onRead(file, files);
        return file.basename;
      },
    },
  };
  return { app, files };
}

test("Wiki files moved during a batch read are never sent; Q&A excludes the maintenance index entirely", async () => {
  const operations = [
    (app, plugin, ai) => buildEmbeddingIndex(app, plugin.settings, ai, plugin),
    (app, plugin, ai) => updateEmbeddingIndex(app, plugin.settings, ai, plugin),
    (app, plugin, ai) => lintWiki(app, plugin.settings, ai),
    (app, plugin, ai) => queryWiki(app, plugin, ai, "First"),
  ];
  for (const run of operations) {
    const plugin = await openVault({ wikiPath: "Wiki" });
    const { app } = simulatedWiki(["Wiki/index.md", "Wiki/First.md", "Wiki/Second.md"], (file, files) => {
      if (file.basename === "Second") files[1].path = "Elsewhere/First.md";
    });
    let sent = 0;
    const ai = { chat: async () => { sent++; return "[]"; }, embed: async () => { sent++; return [[1], [1]]; } };
    plugin.llmProvider = ai;
    app.metadataCache.resolvedLinks = { "Wiki/First.md": { "Wiki/Second.md": 1 } };
    await assert.rejects(run(app, plugin, ai), /位置已变化/);
    assert.equal(sent, 0);
  }
  const plugin = await openVault({ wikiPath: "Wiki" });
  const { app } = simulatedWiki(["Wiki/index.md", "Wiki/Page.md"], (file, files) => {
    assert.notEqual(file.basename, "index", "index is no longer read for queries");
    if (file.basename === "Page") files[0].path = "Elsewhere/index.md";
  });
  const ai = { chat: async messages => {
    assert.doesNotMatch(messages[0].content, /index\.md|Elsewhere/);
    return "可核对 [1]";
  } };
  plugin.llmProvider = ai;
  const result = await queryWiki(app, plugin, ai, "Page");
  assert.deepEqual(result.citations.map(citation => citation.page.path), ["Wiki/Page.md"]);
});

test("index writes recheck file identity and Wiki configuration after asynchronous work", async () => {
  for (const index of [buildEmbeddingIndex, updateEmbeddingIndex]) {
    for (const race of ["move during embedding", "replacement before save", "folder change before save"]) {
      const plugin = await openVault({ wikiPath: "Wiki", embeddingIndex: {} });
      const { app, files } = simulatedWiki(["Wiki/Page.md"]);
      const ai = { embed: async () => {
        if (race === "move during embedding") files[0].path = "Elsewhere/Page.md";
        return [[1]];
      } };
      const update = plugin.updatePluginData.bind(plugin);
      plugin.updatePluginData = (change) => update((data) => {
        if (race === "replacement before save") files[0] = Object.assign(new host.TFile(), files[0]);
        if (race === "folder change before save") plugin.settings.wikiPath = "Elsewhere";
        return change(data);
      });
      await assert.rejects(index(app, plugin.settings, ai, plugin), /位置已变化|目录已更改/);
      assert.deepEqual((await plugin.loadData()).embeddingIndex, {});
    }
  }
});

test("同日和相同 mtime 的编辑刷新向量；未改摘录复用旧向量；模型和维度隔离", async () => {
  const untouched = { "学习笔记": { repetitions: 5, interval: 48 } };
  const plugin = await openVault({ wikiPath: "Wiki", templatesPath: "Wiki/Templates", srsData: untouched,
    llm: { embeddingModel: "本地-A", embeddingBaseURL: "http://localhost:11434/v1", embeddingEnabled: true },
    embeddingIndex: { "Wiki/Page.md": { updated: "2026-12-03", vector: [8] } } });
  const { app, files } = simulatedWiki(["Wiki/Page.md", "Wiki/Templates/示例.md", "Wiki/Templates-Notes/甲.md"]);
  const prefix = "铜线测量。".repeat(180);
  let content = prefix + "附件一", dim = 2;
  const sent = [];
  const ai = { embed: async texts => { sent.push(...texts); return texts.map(() => Array(dim).fill(1)); } };
  app.vault.cachedRead = async f => {
    assert.notEqual(f.path, "Wiki/Templates/示例.md");
    return f === files[0] ? content : "邻近目录";
  };
  const sync = dirty => updateEmbeddingIndex(app, plugin.settings, ai, plugin, dirty);
  const first = files[0];
  assert.equal(await sync(), 2);
  const initial = (await plugin.loadData()).embeddingIndex[first.path];
  assert.equal(initial.vector.length, 2);
  first.stat.mtime++;
  content = prefix + "附件二";
  assert.equal(await sync(new Set([first.path])), 0);
  let current = (await plugin.loadData()).embeddingIndex[first.path];
  assert.notEqual(current.contentHash, initial.contentHash);
  assert.equal(current.inputHash, initial.inputHash);
  assert.equal(current.mtime, first.stat.mtime);
  content = "同一秒内编辑 [链接](https://hidden.example/signature) %% 私密 %%";
  assert.equal(await sync(new Set([first.path])), 1);
  assert.match(sent.at(-1), /同一秒内编辑/);
  assert.doesNotMatch(sent.at(-1), /signature|私密/);
  assert.equal(await sync(), 0);
  dim = 3;
  content = "再次更新";
  await assert.rejects(sync(), /维度/);
  assert.equal((await plugin.loadData()).embeddingIndexMeta.dimension, 2);
  plugin.settings.llm.embeddingModel = "本地-B";
  assert.deepEqual(await semanticSearch("问句", ai, plugin), []);
  assert.equal(await sync(), 2);
  files.shift();
  assert.equal(await sync(new Set([first.path])), 0);
  assert.equal((await plugin.loadData()).embeddingIndex[first.path], undefined);
  assert.deepEqual((await plugin.loadData()).srsData, untouched);
});

test("切换或关闭 Chat 后旧实例不再发请求，也拒绝迟到的服务端正文", async t => {
  const plugin = await openVault({ llm: { baseURL: "http://localhost:1234/v1", apiKey: "", model: "local" } });
  await plugin.saveSettings();
  const old = plugin.llmProvider;
  let started, finish, calls = 0;
  const entered = new Promise(resolve => { started = resolve; });
  t.mock.method(host, "requestUrl", async () => { calls++; started(); return new Promise(resolve => { finish = resolve; }); });
  const pending = old.chat([{ role: "user", content: "本地测试" }]);
  await entered;
  plugin.settings.llm.model = "";
  await plugin.saveSettings();
  finish({ status: 200, json: { choices: [{ message: { content: "迟到的正文" } }] } });
  await assert.rejects(pending, /配置已变化/);
  await assert.rejects(old.chat([{ role: "user", content: "下一轮" }]), /配置已变化/);
  assert.equal(calls, 1);
});
