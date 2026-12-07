const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");
const { parseYaml } = require("./mock-flow-yaml.cjs");

class TFile {
  constructor(name, text) {
    this.path = name; this.basename = path.posix.basename(name, ".md");
    this.text = text; this.stat = { mtime: 1, size: text.length };
    this.parent = { name: path.posix.basename(path.posix.dirname(name)) };
  }
}
const obsidian = { TFile, TFolder: class {}, MarkdownView: class {}, Modal: class {}, Notice: class {},
  normalizePath: path.posix.normalize, parseYaml };
const build = buildSync({ stdin: { resolveDir: path.join(__dirname,".."), contents:
  'export * from "./src/wiki/organize"; export * from "./src/wiki/catalog";' },
  write:false,bundle:true,platform:"node",format:"cjs",external:["obsidian"],loader:{".md":"text"} });
const entry={exports:{}};
compileFunction(build.outputFiles[0].text,["module","exports","require"])(entry,entry.exports,id => id==="obsidian"?obsidian:require(id));
const {previewWikiOrganization,preferredCategory} = entry.exports;
const settings={wikiPath:"知识",inboxPath:"Inbox",templatesPath:"模板"};
const page = (title,cat,body,extra="") => '---\ntype: wiki-page\ncreated_by: waves\ntitle: '+JSON.stringify(title)
  +'\npara_category: '+JSON.stringify(cat)+'\n'+extra+'---\n# '+title+'\n\n'+body+'\n';
const common="海盐盐雾造成海岸传感器的探头腐蚀，维护人员定期校准检测探头和防水接口。";
function vault() {
  const files = new Map();
  const add = (p,s) => { const f = new TFile(p,s); files.set(p,f); return f; };
  const index=add("知识/index.md","---\ntype: wiki-index\n---\n# Wiki Index\n\n> 由 Pensea 自动维护的内容索引\n\n## 概念\n\n## 实体\n\n## 来源\n- [[海岸传感器维护]] — 企业管理\n- [[消失的旧名]] — 其他\n我的手写说明。\n");
  const primary=add("知识/海岸传感器维护.md",page("海岸传感器维护","企业管理",common+'\n\n## 来源\n- [[海岸探头实测]]\n',
    'source: "Inbox/海岸探头实测.md"\nrelated: ["旧词","[[本地手册#检测|人工链接]]"]\n'));
  const neighbor=add("知识/海岸传感器检测.md",page("海岸传感器检测","企管",common+'\n\n## 人工补充\n务必留下这句话。'));
  const neg=add("知识/个人联系方式.md",page("个人联系方式","资料","保存我常用的通信资料和收件备注。"));
  const source=add("项目/海岸探头实测.md","---\ntags: [\"采集\"]\n---\n"+common);
  const api={getMarkdownFiles:()=>[...files.values()],read:async f=>f.text,getAbstractFileByPath:p=>files.get(p)??null,getName:()=>"副本"};
  const app={vault:api,metadataCache:{getFirstLinkpathDest(name){return files.get(name+".md")??null;}}};
  const write=plan=>{plan.assertCurrent(); for(const e of plan.edits){let f=files.get(e.path);
    if(f){assert.equal(f.text,e.before);f.text=e.after;f.stat={mtime:1+f.stat.mtime,size:e.after.length};} else add(e.path,e.after);}};
  return {app,files,add,index,primary,neighbor,neg,source,write,plan:provider=>previewWikiOrganization(app,settings,provider)};
}
test("offline preview safely reconnects one matching moved source, creates reciprocal topic links and a compact index",async()=>{
  const x=vault(), original=x.primary.text, untouched=x.neg.text, sourceBody=x.source.text.split("---\n").pop();
  const plan=await x.plan();
  assert.equal(x.primary.text,original);
  assert.equal(plan.repairedSources,1);assert.equal(plan.relations,1);
  x.write(plan);
  assert.ok(x.primary.text.includes('"[[项目/海岸探头实测]]"')&&x.primary.text.includes('- [[项目/海岸探头实测]]'));
  assert.ok(x.source.text.includes('wiki: ["[[知识/海岸传感器维护]]"]'));
  assert.doesNotMatch(x.source.text,/pensea_/);assert.ok(x.source.text.endsWith(sourceBody));
  assert.match(x.primary.text,/旧词/);assert.match(x.primary.text,/人工链接/);
  assert.match(x.primary.text,/## 相关词条[\s\S]*\[\[知识\/海岸传感器检测\]\]/);
  assert.match(x.neighbor.text,/## 相关词条[\s\S]*\[\[知识\/海岸传感器维护\]\]/);
  assert.match(x.neighbor.text,/务必留下这句话/);assert.equal(x.neg.text,untouched);
  assert.match(x.index.text,/## 企业管理/); assert.doesNotMatch(x.index.text,/## (概念|实体)|\[\[消失的旧名\]\]/);
  assert.match(x.index.text,/旧索引待核对[\s\S]*消失的旧名/);assert.match(x.index.text,/我的手写说明/);
  assert.deepEqual((await x.plan()).edits,[]);
});
test("ambiguous or unrelated same-name sources remain untouched and manual removals survive later organization",async()=>{
  const x=vault(); x.add("其他/海岸探头实测.md",common);
  const ambiguous=await x.plan(); assert.equal(ambiguous.repairedSources,0);assert.equal(ambiguous.unresolvedSources,1);
  x.write(ambiguous);assert.doesNotMatch(x.source.text,/wiki:/);
  x.neighbor.text=x.neighbor.text.replace("- [[知识/海岸传感器维护]]","- 我删去了这条关系");
  assert.deepEqual((await x.plan()).edits,[]);
  const y=vault(); y.source.text="火星卫星轨道观察专业报告，介绍天体引力和地表温度。";
  assert.equal((await y.plan()).repairedSources,0);
});
test("review only sends bounded candidate evidence; ignores invalid pair IDs; unchanged review uses no model",async()=>{
  const x=vault();let calls=0;
  const provider={async chat([{content}]){calls++;assert.ok(!content.includes("Inbox/"));assert.ok(!content.includes("知识/"));
    return JSON.stringify({pairs:[{id:999,a:"假",b:"假"}],groups:[]});}};
  const p=await x.plan(provider); assert.ok(calls>0); x.write(p);
  const c=calls;assert.deepEqual((await x.plan(provider)).edits,[]);assert.equal(calls,c);
});
test("stale preview detects a new namesake and preserves handwritten changes to generated index",async()=>{
  const x=vault(),p=await x.plan();x.add("另一个/海岸探头实测.md","新原文");assert.throws(()=>p.assertCurrent(),/重新预览/);
  x.write(await x.plan());x.index.text=x.index.text.replace("## 企业管理","## 手写专栏");
  assert.ok(!(await x.plan()).edits.some(e=>e.path===x.index.path));
  assert.equal(preferredCategory("厂商资料",["企业管理"]),"厂商资料");
  assert.equal(preferredCategory("企管",["企业管理"]),"企业管理");
});
test("a native rename keeps the index live but a handwritten link retarget stays protected", async () => {
  const x = vault();
  x.write(await x.plan());
  const oldPath = x.neighbor.path;
  x.files.delete(oldPath);
  x.neighbor.path = "知识/新名字.md";
  x.neighbor.basename = "新名字";
  x.files.set(x.neighbor.path, x.neighbor);
  // Obsidian updates links everywhere as part of renaming the file.
  x.index.text = x.index.text.replaceAll("[[知识/海岸传感器检测]]", "[[知识/新名字]]");
  x.add("知识/补充内容.md", page("补充内容", "产研", "这是新加入的内容。"));
  const refreshed = await x.plan();
  x.write(refreshed);
  assert.match(x.index.text, /\[\[知识\/补充内容\]\]/);
  assert.match(x.index.text, /\[\[知识\/新名字\]\]/);
  assert.doesNotMatch(x.index.text, /\[\[知识\/海岸传感器检测\]\]/);
  x.index.text = x.index.text.replace("[[知识/新名字]]", "[[知识/个人联系方式]]");
  assert.ok(!(await x.plan()).edits.some(change => change.path === x.index.path));
});

test("reserved filenames stay visible as text and handwritten properties block both halves of a relationship", async () => {
  const x = vault();
  x.primary.text = x.primary.text.replace('related: ["旧词","[[本地手册#检测|人工链接]]"]', 'related: ["旧词"] # 我自己写的说明');
  x.add("知识/个人#名册.md",page("个人#名册","生活","单独的速查资料。"));
  const plan = await x.plan();
  assert.equal(plan.relations,0);
  x.write(plan);
  assert.match(x.primary.text, /我自己写的说明/);
  assert.doesNotMatch(x.neighbor.text, /pensea:related/);
  assert.match(x.index.text,/个人\\#名册/);
  assert.doesNotMatch(x.index.text,/\[\[知识\/个人#名册\]\]/);
});

test("handwritten Markdown examples and comments keep source and related links byte-for-byte", async () => {
  const x = vault();
  const example = ["~~~markdown", "## 来源", "- [[海岸探头实测]]", "## 相关词条", "<!-- pensea:related -->",
    "<!-- /pensea:related -->", "~~~", "%%", "## 来源", "- [[海岸探头实测]]", "## 相关词条", "%%"].join("\r\n");
  x.primary.text = x.primary.text.replace("## 来源", example + "\r\n\r\n## 来源");
  x.write(await x.plan());
  assert.ok(x.primary.text.includes(example));
  assert.ok(x.primary.text.includes("## 来源\n- [[项目/海岸探头实测]]"));
  assert.ok(x.primary.text.slice(x.primary.text.indexOf(example) + example.length).includes("## 相关词条"));
});

test("generated peers stay under the user's existing related heading, before the next handwritten section", async () => {
  const x = vault();
  x.primary.text += "\n## 相关词条\n参考这篇实测。\n\n## 我的批注\n保留。\n";
  x.write(await x.plan());
  assert.match(x.primary.text, /## 相关词条\n参考这篇实测。[\s\S]*<!-- \/pensea:related -->\s+## 我的批注\n保留。\n$/);
});

test("closing a running preview stops subsequent AI requests and discards the pending plan", async () => {
  const x = vault();
  let open = true, calls = 0;
  const provider = { async chat() { calls++; open = false; return '{"pairs":[],"groups":[]}'; } };
  const before = x.index.text;
  const checkPreview = () => { if (!open) throw new Error("预览已关闭"); };
  await assert.rejects(previewWikiOrganization(x.app, settings, provider, undefined, checkPreview), /预览已关闭/);
  assert.equal(calls, 1); assert.equal(x.index.text, before);
});
