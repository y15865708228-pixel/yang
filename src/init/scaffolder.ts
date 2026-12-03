import { App, Notice, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { DEFAULT_SETTINGS } from "../types";
import type { PenseaSettings, PenseaPlugin } from "../types";
import { ensureFolder, installVaultTemplate, readNote, vaultPath } from "./templates";
import { defaultTemplateNames, factoryState, historicalTemplateNames, normalizedStock, optionalTemplateNames } from "./template-catalog";
import type { TemplateName } from "./template-catalog";




// ─── Home.md ───

const HOME_MD = `---
created: ${new Date().toISOString().slice(0, 10)}
---

# Pensea（思海）

> 打开就做，不胡思乱想
> **你** 决策 · 创造 · 复盘 ｜ **Pensea** 整理 · 连接 · 提醒

---

## 快速入口

| 系统 | 路径 | 用途 |
|---|---|---|
| 收集箱 | [[0-Inbox]] | 临时存放，不分类 |
| 活跃项目 | [[1-Projects]] | 有截止日期的项目 |
| 长期领域 | [[2-Areas]] | 持续关注的领域 |
| 知识库 | [[3-Resources]] | 方法论、读书笔记、Wiki |
| 任务 | [[Tasks]] | 待办事项 |
| 灵感池 | [[Sparks/Sparks MOC]] | 🫧→🔥→✅→❌ |
| 日记 | [[Daily]] | 每日记录 |

## PARA 分类规则

| 文件夹 | 放什么 | 判断标准 |
|---|---|---|
| 1-Projects | 有截止日期的事 | 能用"完成"来形容 |
| 2-Areas | 需要持续维护的领域 | 搞砸了会有后果 |
| 3-Resources | 感兴趣的参考素材 | 不维护也行 |
| 4-Archive | 不再活跃的东西 | 搜索能找到 |
| 0-Inbox | 不知道放哪 | 先放着，Pensea 会分类 |

## 方法论闭环

SQ3R（初学）→ 卡片盒（积累）→ 费曼（理解）→ 刻意练习（精进）→ 间隔重复（巩固）

## 每周检查

- [ ] 每周回顾
- [ ] Inbox 清零
- [ ] Sparks 状态流转
- [ ] 复习到期卡片
`;

// ─── Area MOC 模板（动态生成，由 ingest 按需创建）───

function areaMocContent(name: string): string {
  return `---
type: MOC
area: ${name}
created: ${new Date().toISOString().slice(0, 10)}
---

# ${name}

## 活跃项目

## 关键页面

## SOP & 检查清单
`;
}

// ─── Sparks MOC ───

const SPARKS_MOC = `---
type: MOC
created: ${new Date().toISOString().slice(0, 10)}
---

# Sparks 灵感池

## 流转规则

| 状态 | 含义 | 停留时间 | 下一步 |
|---|---|---|---|
| 🫧待孵化 | 刚冒出来的想法 | ≤3天 | 决定是否孵化 |
| 🔥孵化中 | 正在验证可行性 | ≤7天 | 补充分析后决定 |
| ✅准备好 | 可执行 | 立即 | 创建项目或任务 |
| 📋已立项 | 已创建项目笔记 | — | 在项目中继续推进 |
| ❌已放弃 | 放弃了 | 归档 | 记录放弃原因 |
`;

// ─── Tasks 看板 ───

const TASKS_BOARD = `---
type: 看板
created: ${new Date().toISOString().slice(0, 10)}
---

# 任务看板

## 本周必做

## 等待中

## 将来也许
`;

// ─── Pensea 使用手册 ───

const GUIDE_MD = `---
type: 使用手册
tags:
  - Pensea
created: ${new Date().toISOString().slice(0, 10)}
---

# Pensea 使用手册

> 打开就做，不胡思乱想

## 核心理念

Pensea 解决一个问题：打开 Obsidian 就知道该做什么。侧边栏看板把所有待办一目了然地展示出来，不需要思考优先级，按顺序做就行。

## 每天的工作流

### 打开 Obsidian 时

1. 看一眼侧边栏看板 → 知道今天有什么待处理
2. 处理红色高亮的过期灵感 → 决定继续还是放弃
3. 如果有到期复习卡片 → 点"复习卡片"开始
4. 点月历上的今天 → 打开日记开始记录

### 有新想法时

- **方式 1**：看板顶部输入框，直接输入回车创建灵感
- **方式 2**：在任意笔记中选中文字 → 右键 → "🫧 转为灵感"

### 灵感孵化后

- 点灵感右侧的箭头按钮流转到下一阶段
- ✅ 准备好的灵感可以点"立项"直接创建项目
- 右键灵感行可以调整孵化状态或放弃灵感

## 功能说明

### 灵感看板（Sparks）

看板按以下状态对灵感分组。

| 状态 | 含义 | 超时提醒 |
|------|------|----------|
| 🫧 待孵化 | 刚冒出来的想法 | >3天变红 |
| 🔥 孵化中 | 正在验证可行性 | >7天变橙 |
| ✅ 准备好 | 可以执行了 | — |
| 📋 已立项 | 已创建项目笔记 | — |
| ❌ 已放弃 | 放弃了 | — |

### 间隔重复复习

基于 SM-2 算法，写过的笔记会按时回来找你。复习时：

1. 看到卡片正面内容
2. 点"翻转"查看背面
3. 根据记忆程度评分：Again / Hard / Good / Easy
4. 系统自动安排下次复习时间

### 日记系统

- 月历点击日期即可创建或打开日记
- 日记自动包含前一天/后一天导航链接
- 昨天的未完成任务会自动迁移到今天
- 支持农历显示

### Wiki 与写作

在设置 → Pensea 配置 Chat 并测试。只配置 DeepSeek 即可使用中文问答。健康检查默认在本地运行。

| 功能 | 说明 |
|------|------|
| 处理 Inbox | AI 自动分类归档 Inbox 中的笔记 |
| Wiki 提问 | 对知识库提问，中文全文和双链检索，回答可点击来源并追问 |
| 健康检查 | 离线检查孤儿页和断链，可另选 AI 核对矛盾与过时表述 |
| 整理排版 | AI 重新排版当前笔记 |
| 继续写 | AI 分析笔记并给出续写建议 |
| 智能命名 | AI 根据内容自动生成文件名 |

向量检索默认关闭。如需语义检索，在向量设置中单独启用和测试。网页剪藏可配合 Obsidian Web Clipper 保存至 Inbox。

### 周报与归档

- 命令面板搜“生成本周回顾”，刷新统计并保留手写回顾和计划。
- 命令面板搜“归档上月日记”，把完整日记和未完成任务收进月报。原日记留在原位置，补写的内容会在下次归档时追加。

## 快捷键

所有功能通过命令面板（Ctrl/Cmd + P）访问，搜索"Pensea"即可看到全部命令。

## 常见问题

**不用 AI 能用吗？**
可以。看板、日历、复习、周报、归档全部离线可用。

**数据在哪？**
全在你的 Vault 里，笔记是 Markdown 文件，无云端依赖。

**支持手机吗？**
支持。安装到 Obsidian 手机端的插件目录即可，已做移动端适配。
`;

// ─── LLM Wiki 初始文件 ───

const INDEX_MD = `---
type: wiki-index
created: ${new Date().toISOString().slice(0, 10)}
updated: ${new Date().toISOString().slice(0, 10)}
---

# Wiki Index

> 由 Pensea 自动维护的内容索引

## 概念

## 实体

## 来源
`;

const LOG_MD = `---
type: wiki-log
---

# Wiki Log

> 所有 ingest/query/lint 操作的按时间记录

## [${new Date().toISOString().slice(0, 10)}] Pensea 初始化

Vault 初始化完成。
`;

// ─── 执行初始化 ───

type NoteSpec = { path: string; content: string; original: string };

function scaffoldNotes(settings: PenseaSettings): NoteSpec[] {
  const specs: NoteSpec[] = [];
  const homeLinks = [
    ["0-Inbox", settings.inboxPath], ["1-Projects", settings.projectsPath],
    ["2-Areas", settings.areasPath], ["3-Resources", settings.resourcesPath],
    ["Tasks", settings.tasksPath], ["Sparks/Sparks MOC", vaultPath(settings.sparksPath, "Sparks MOC")],
    ["Daily", settings.dailyPath],
  ];
  const home = HOME_MD.replace(/\[\[([^\]]+)\]\]/g, (link, key) => {
    const target = homeLinks.find(([old]) => old === key)?.[1];
    return target ? "[[" + normalizePath(target) + "]]" : link;
  });
  for (const [path, content, original] of [
    ["Home.md", home, HOME_MD],
    [vaultPath(settings.resourcesPath, "Pensea 使用手册.md"), GUIDE_MD, GUIDE_MD],
    [vaultPath(settings.sparksPath, "Sparks MOC.md"), SPARKS_MOC, SPARKS_MOC],
    [vaultPath(settings.tasksPath, "Tasks.md"), TASKS_BOARD, TASKS_BOARD],
    [vaultPath(settings.wikiPath, "index.md"), INDEX_MD, INDEX_MD],
    [vaultPath(settings.wikiPath, "log.md"), LOG_MD, LOG_MD],
  ]) specs.push({ path, content, original });
  return specs;
}

function stockSignature(text: string): string {
  return normalizedStock(text)
    .replace(/^(created|updated): \d{4}-\d{2}-\d{2}$/gm, "$1: <date>")
    .replace(/^## \[\d{4}-\d{2}-\d{2}\] Pensea 初始化$/m, "## [<date>] Pensea 初始化");
}

interface ScaffoldRecord { ctime: number }
type ScaffoldFiles = Record<string, ScaffoldRecord>;

// Full factory texts from 0.1.3 (f52b77c) and 0.1.4 (75f8b18), normalized by stockSignature.
const historicalSignatures = new Map<string, string[]>([
  [INDEX_MD, ["c2829967e1a06bc8199c797fcf9c63bebdfd4b9649f6cdbc483b6c3c2a4a4dfe"]],
  [GUIDE_MD, ["738c491715f46aaf6dfe240e24f22c1ae2125ab2dddd66dbeae6c47c439626ce", "17975078bd47a25f1f41af2f1aab6637d143f07c0513e11ebfffec8f37503e56",
    "cb6dca13ca57c44a8dca15adb9002034f97edbbc523472e66bf4d89644551bd3"]],
  [SPARKS_MOC, ["be93ad6fbe3404c757b31443c716302204f2ded26a0655590561bf2ad3b55298"]],
]);

type StockReference = { template: string } | { system: string };

async function matchesStock(text: string, reference: StockReference): Promise<boolean> {
  if ("template" in reference) return (await factoryState(reference.template, text)) !== "custom";
  const original = reference.system;
  const normalized = stockSignature(text);
  if (normalized === stockSignature(original)) return true;
  const historic = historicalSignatures.get(original);
  if (!historic) return false;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  return historic.includes(hex);
}

function stockNotesByPath(settings: PenseaSettings): Map<string, StockReference> {
  const candidates = new Map<string, StockReference>();
  for (const config of [DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, ...settings }]) {
    for (const spec of scaffoldNotes(config)) candidates.set(spec.path, { system: spec.original });
    for (const name of [...defaultTemplateNames, ...optionalTemplateNames, ...historicalTemplateNames]) {
      candidates.set(vaultPath(config.templatesPath, name + ".md"), { template: name });
    }
  }
  return candidates;
}

export function moveScaffoldRecords(
  app: App, settings: PenseaSettings, plugin: Pick<PenseaPlugin, "updatePluginData">,
  entry: TAbstractFile, oldPath: string
): Promise<void> {
  if (entry.path === oldPath) return Promise.resolve();
  const moves: {file: TFile; from: string; to: string}[] = [];
  function collect(item: TAbstractFile, from: string, to: string) {
    if (item instanceof TFolder) {
      for (const child of item.children) collect(child, from + "/" + child.name, to + "/" + child.name);
    } else if (item instanceof TFile && item.extension === "md") {
      moves.push({ file: item, from, to });
    }
  }
  collect(entry, oldPath, entry.path);
  if (!moves.length) return Promise.resolve();
  // Enter the data queue synchronously, before the next rename or weekly report can read it.
  return plugin.updatePluginData(async data => {
    const records = (data.scaffoldFiles ?? {}) as ScaffoldFiles;
    let originals: Map<string, StockReference> | undefined;
    let changed = false;
    for (const { file, from, to } of moves) {
      if (records[to]?.ctime === file.stat.ctime && !records[from]) continue; // repeated folder/child event
      const old = records[from];
      let tracked = old?.ctime === file.stat.ctime;
      if (!old) {
        originals ??= stockNotesByPath(settings);
        const original = originals.get(from);
        if (original) tracked = await matchesStock(await readNote(app, file), original);
      }
      if (old) { delete records[from]; changed = true; }
      if (tracked) {
        records[to] = { ctime: file.stat.ctime };
        changed = true;
      }
    }
    if (!changed) return false;
    data.scaffoldFiles = records;
  });
}

export async function getScaffoldNotePaths(
  app: App, settings: PenseaSettings, plugin: Pick<PenseaPlugin, "readPluginData">
): Promise<Set<string>> {
  const records = (await plugin.readPluginData())?.scaffoldFiles as ScaffoldFiles | undefined;
  const result = new Set<string>();
  for (const [path, record] of Object.entries(records ?? {})) {
    const file = app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile && file.stat.ctime === record?.ctime) result.add(path);
  }
  // Older initializers used standard directories except for the configurable Wiki. Match both
  // path and full factory text so an author's unrelated Home.md or template remains countable.
  for (const [path, original] of stockNotesByPath(settings)) {
    if (result.has(path)) continue;
    const file = app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile && await matchesStock(await readNote(app, file), original)) result.add(path);
  }
  return result;
}

export async function scaffoldVault(app: App, settings: PenseaSettings, plugin: PenseaPlugin): Promise<void> {
  const { vault } = app;
  const dirs = [settings.inboxPath, settings.projectsPath, settings.areasPath, settings.resourcesPath,
    settings.archivePath, settings.tasksPath, settings.sparksPath, settings.dailyPath, settings.templatesPath, settings.wikiPath];
  for (const dir of dirs) await ensureFolder(app, dir);

  const owned: ScaffoldFiles = {};
  let created = 0;
  let skipped = 0;
  let upgraded = 0;
  try {
    for (const name of defaultTemplateNames) {
      const installed = await installVaultTemplate(app, settings, name);
      if (installed.action === "kept") { skipped++; continue; }
      owned[installed.file.path] = { ctime: installed.file.stat.ctime };
      if (installed.action === "created") created++;
      else upgraded++;
    }
    for (const spec of scaffoldNotes(settings)) {
      const existing = vault.getAbstractFileByPath(spec.path);
      if (existing instanceof TFile) { skipped++; continue; }
      if (existing) throw new Error("初始化文件路径被目录占用：" + spec.path);
      try {
        const file = await vault.create(spec.path, spec.content);
        owned[file.path] = { ctime: file.stat.ctime };
        created++;
      } catch (error) {
        if (!(vault.getAbstractFileByPath(spec.path) instanceof TFile)) throw error;
        skipped++;
      }
    }
  } finally {
    if (Object.keys(owned).length) {
      await plugin.updatePluginData(data => {
        data.scaffoldFiles = { ...(data.scaffoldFiles as ScaffoldFiles), ...owned };
      });
    }
  }
  new Notice("Pensea 初始化完成。新建 " + created + " 篇，升级原装模板 " + upgraded + " 份，保留已有 " + skipped + " 篇。");
}

export async function installSelectedTemplate(app: App, plugin: PenseaPlugin, name: TemplateName) {
  const result = await installVaultTemplate(app, plugin.settings, name);
  if (result.action === "created" || result.action === "upgraded") {
    await plugin.updatePluginData(data => {
      data.scaffoldFiles = { ...(data.scaffoldFiles as ScaffoldFiles), [result.file.path]: { ctime: result.file.stat.ctime } };
    });
  }
  return result.action;
}
