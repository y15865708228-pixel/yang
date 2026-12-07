const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

const host = {
  TFile: class {}, TFolder: class {}, Modal: class {}, MarkdownView: class {}, Notice: class {},
  normalizePath: value => path.posix.normalize(value.replace(/\\/g, "/")).replace(/^\/|\/$/g, ""),
  parseLinktext(link) {
    const hash = link.indexOf("#");
    return hash === -1 ? { path: link, subpath: "" } : { path: link.slice(0, hash), subpath: link.slice(hash) };
  },
  resolveSubpath(cache, link) {
    return link.startsWith("#^") ? cache.blocks?.[link.slice(2)] : cache.headings?.find(h => "#" + h.heading === link);
  },
};

const { outputFiles } = buildSync({
  loader: { ".md": "text" },
  stdin: { resolveDir: path.join(__dirname, ".."), contents:
    'export * from "./src/wiki/lint"; export * from "./src/wiki/health-report";' },
  bundle: true, platform: "node", format: "cjs", external: ["obsidian"], write: false,
});
const entry = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, name => name === "obsidian" ? host : require(name),
);
const { lintWiki, reportIssueCount } = entry.exports;
const report = "Wiki/lint-report.md";

function vault() {
  const files = new Map([["Wiki", new host.TFolder()]]);
  const reads = [];
  function add(filePath, body = "", cache = {}) {
    const name = path.posix.parse(filePath);
    const file = Object.assign(new host.TFile(), {
      path: filePath, basename: name.name, extension: name.ext.slice(1), body, cache,
      stat: { mtime: 12, size: body.length },
    });
    files.set(filePath, file);
    return file;
  }
  const app = {
    vault: {
      getAbstractFileByPath: p => files.get(p),
      getMarkdownFiles: () => [...files.values()].filter(f => f.extension === "md"),
      cachedRead: async f => { reads.push(f.path); return f.body; },
      read: async f => f.body,
      process: async (f, callback) => { f.body = callback(f.body); },
      create: async (p, body) => { assert.ok(!files.has(p)); return add(p, body); },
    },
    metadataCache: {
      resolvedLinks: {}, unresolvedLinks: {},
      getFileCache: file => file.cache,
      getFirstLinkpathDest(link, from) {
        const md = path.posix.extname(link) ? link : link + ".md";
        return files.get(path.posix.join(path.posix.dirname(from), md)) ?? files.get(md) ??
          [...files.values()].find(f => f.path?.endsWith("/" + md)) ?? null;
      },
    },
    workspace: {},
  };
  function rename(file, dest) {
    files.delete(file.path);
    file.path = dest;
    files.set(dest, file);
  }
  return { app, files, add, rename, reads, settings: { wikiPath: "Wiki/" }, text: () => files.get(report)?.body };
}
const links = (...names) => names.map(link => ({ link }));
function pair() {
  const v = vault();
  const a = v.add("Wiki/A.md", "---\nsecret: private-property\n---\n" + "背景。".repeat(350) +
    "\n%% private-comment %%\n2024年合同要求保存五年。", { links: links("B") });
  const b = v.add("Wiki/B.md", "2026年合同要求保存八年。", { links: links("A") });
  return { ...v, a, b };
}

test("offline graph resolves cross-vault links, frontmatter, embeds, anchors and canvas edges without reading bodies", async () => {
  const v = vault();
  const anchored = v.add("Wiki/甲.md", "", {
    links: links("Wiki/乙#准则", "Wiki/乙#^ok", "Wiki/乙#缺失标题", "Wiki/乙#^missing", "#本页", "缺失页", "https://example.org"),
    frontmatter: { project: ["[[子组/同名|项目]]"] }, embeds: links("附件.png"), headings: [{ heading: "本页" }],
  });
  v.add("Wiki/乙.md", "", { headings: [{ heading: "准则" }], blocks: { ok: {} } });
  v.add("Wiki/子组/同名.md");
  v.add("Wiki/丙.md", "", { links: links("丙") });
  v.add("Wiki/属性.md", "", { frontmatterLinks: links("乙") });
  v.add("Wiki/画布引用.md");
  v.add("画布.canvas");
  v.app.metadataCache.resolvedLinks["画布.canvas"] = { "Wiki/画布引用.md": 1 };
  v.add("Wiki/index.md", "", { links: links("丙") });
  v.add("Wiki/Index.md", "", { links: links("丙") });
  v.add("Wiki/附件.png");
  for (let i = 0; i < 23; i++) v.add("Wiki/图录" + i + ".md");
  v.add("另一个目录/手记.md", "", { links: links("Wiki/甲", "Wiki/图录22") });
  v.app.metadataCache.unresolvedLinks[anchored.path] = { "缺失页": 1, "仅缓存死链": 1 };
  const issues = await lintWiki(v.app, v.settings);
  assert.deepEqual(issues.filter(i => i.type === "missing-link").map(i => i.description).sort(),
    ["目标标题不存在：Wiki/乙#缺失标题", "目标块不存在：Wiki/乙#^missing", "目标文件不存在：缺失页", "目标文件不存在：仅缓存死链"].sort());
  const orphans = issues.filter(i => i.type === "orphan").map(i => i.page);
  for (const name of ["甲", "乙", "子组/同名", "画布引用", "图录22"]) assert.ok(!orphans.includes("Wiki/" + name + ".md"), name);
  assert.ok(orphans.includes("Wiki/丙.md"));
  assert.ok(orphans.includes("Wiki/属性.md"));
  assert.ok(!orphans.includes("Wiki/index.md"));
  assert.deepEqual(v.reads, []);
  assert.equal(reportIssueCount(v.text()), 4);
  assert.match(v.text(), /## 待关联参考页/);
});

test("zero issues refresh legacy CRLF report while preserving handwritten text, properties and edited generated sections", async () => {
  const v = vault();
  const history = "## 旧检查\r\n\r\n> 批注：下周与同事复核。\r\n";
  const f = v.add(report, "\uFEFF---\r\ntype: lint-report\r\nissues_count: 8 # 旧值\r\nowner: 用户\r\n---\r\n" + history);
  assert.deepEqual(await lintWiki(v.app, v.settings), []);
  assert.equal(reportIssueCount(f.body), 0);
  assert.ok(f.body.includes(history));
  assert.ok(f.body.startsWith("\uFEFF---\r\ntype: lint-report\r\nissues_count: 0 # 旧值\r\nowner: 用户"));
  assert.ok(f.body.includes("检查 0 个 Wiki 内容页"));
  f.body = f.body.replace("未发现问题。", "未发现问题。\r\n这是写在结果中的说明。") + "\r\n## 我自己的结论\r\n";
  v.add("Wiki/独立页.md");
  await lintWiki(v.app, v.settings);
  assert.equal(reportIssueCount(f.body), 0);
  assert.match(f.body, /info_count: 1/);
  assert.ok(f.body.includes("## 已保存的旧检查与批注"));
  assert.ok(f.body.includes("这是写在结果中的说明。"));
  const g = v.add("笔记/索引.md", "", { links: links("Wiki/独立页") });
  await lintWiki(v.app, v.settings);
  assert.equal(reportIssueCount(f.body), 0);
  assert.equal(f.body.split("这是写在结果中的说明。").length, 2);
  assert.ok(f.body.includes("## 我自己的结论"));
  const before = f.body;
  g.cache = null;
  await assert.rejects(lintWiki(v.app, v.settings), /仍在解析/);
  assert.equal(f.body, before);
});

test("report refuses torn markers, unsaved editor text and simultaneous disk changes", async () => {
  const v = vault();
  await lintWiki(v.app, v.settings);
  const f = v.files.get(report), before = f.body;
  v.app.workspace.activeEditor = { file: f, editor: { getValue: () => before + "我的草稿" } };
  await assert.rejects(lintWiki(v.app, v.settings), /新编辑/);
  assert.equal(f.body, before);
  delete v.app.workspace.activeEditor;
  v.app.vault.process = async (f, cb) => { f.body += "同一时间写入"; f.body = cb(f.body); };
  await assert.rejects(lintWiki(v.app, v.settings), /新编辑/);
  assert.equal(f.body, before + "同一时间写入");
  f.body = before.replace("<!-- /pensea:health:structure -->", "");
  const torn = f.body;
  await assert.rejects(lintWiki(v.app, v.settings), /标记不完整/);
  assert.equal(f.body, torn);
});

test("explicit semantic check compares only related visible evidence, retains last complete result on failure and supports local recheck", async () => {
  const v = pair();
  v.add("Wiki-私密/合同.md", "private-sibling");
  const requests = [];
  const provider = { chat: async messages => {
    const text = messages[0].content;
    requests.push(text);
    assert.doesNotMatch(text, /private-property|private-comment|private-sibling/);
    return JSON.stringify([{ type: "stale", a: "2024年合同要求保存五年。", b: "2026年合同要求保存八年。", description: "核实保存期限" }]);
  } };
  const first = lintWiki(v.app, v.settings, provider);
  assert.equal(first, lintWiki(v.app, v.settings, provider));
  const issues = await first;
  assert.equal(requests.length, 1);
  assert.deepEqual(issues.map(i => i.type), ["stale"]);
  assert.equal(reportIssueCount(v.text()), 0);
  assert.match(v.text(), /## AI 待核对/);
  assert.ok(v.text().includes("核实保存期限"));
  const failed = await lintWiki(v.app, v.settings, { chat: async () => JSON.stringify([
    { type: "contradiction", a: "invented content", b: "invented content", description: "should never be printed" },
  ]) });
  assert.deepEqual(failed, []);
  assert.match(v.text(), /失败 1 对/);
  assert.match(v.text(), /语义检查未完成/);
  assert.ok(v.text().includes("核实保存期限"));
  assert.ok(!v.text().includes("should never be printed"));
  await lintWiki(v.app, v.settings);
  assert.equal(reportIssueCount(v.text()), 0);
  assert.ok(v.text().includes("本次仅检查结构"));
  assert.ok(v.text().includes("核实保存期限"));
  assert.ok(!v.reads.some(p => p.startsWith("Wiki-私密")));
});

test("moving a file during reads prevents network transmission; changed evidence during chat prevents report persistence", async () => {
  const v = pair();
  const initial = v.app.vault.cachedRead;
  v.app.vault.cachedRead = async f => {
    if (f === v.b) v.rename(v.a, "私密/A.md");
    return initial(f);
  };
  let calls = 0;
  await assert.rejects(lintWiki(v.app, v.settings, { chat: async () => { calls++; return "[]"; } }), /位置已变化/);
  assert.equal(calls, 0);
  assert.equal(v.text(), undefined);
  const second = pair();
  const written = second.add(report, "前次报告\n无痕保留");
  await assert.rejects(lintWiki(second.app, second.settings, { chat: async () => {
    second.a.stat.mtime++;
    return "[]";
  } }), /内容在检查期间有改动/);
  assert.equal(written.body, "前次报告\n无痕保留");
});

test("no related pairs means no provider calls", async () => {
  const v = vault();
  v.add("Wiki/钢琴.md", "乐器");
  v.add("Wiki/钟表.md", "机械");
  let calls = 0;
  await lintWiki(v.app, v.settings, { chat: async () => { calls++; return "[]"; } });
  assert.equal(calls, 0);
  assert.match(v.text(), /没有可比较的相关正文/);
});

test("旧混合计数只读当前自动结构区的断链，保留用户批注中的行", () => {
  const start = "<!-- pensea:health:structure " + "a".repeat(64) + " -->\n";
  const old = "---\nissues_count: 48\n---\n" + start + "## 结构检查\n- 孤儿页 · [[一]]\n<!-- /pensea:health:structure -->\n- 断链 · [[旧批注]]";
  assert.equal(reportIssueCount(old), 0);
  assert.equal(reportIssueCount(old.replace("## 结构检查", "## 结构检查\n- 断链 · [[一]] — 目标标题不存在：#旧")), 1);
  assert.equal(reportIssueCount("---\nissues_count: 48\n---\n手写旧检查"), 0);
});

test("来源笔记的 wiki 回链不掩盖待关联提示，手写正文引用仍然生效", async () => {
  const v = vault();
  v.add("Wiki/参考页.md");
  const source = v.add("项目/来源.md", "", { frontmatterLinks: [{ link: "Wiki/参考页", key: "wiki.0" }] });
  v.app.metadataCache.resolvedLinks[source.path] = { "Wiki/参考页.md": 1 };
  const list = await lintWiki(v.app, v.settings);
  assert.deepEqual(list.map(i => i.type), ["orphan"]);
  source.cache.links = links("Wiki/参考页");
  assert.deepEqual(await lintWiki(v.app, v.settings), []);
});
