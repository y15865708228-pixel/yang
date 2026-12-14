# Pensea（思海）

> 打开就做，不胡思乱想

[中文](#中文) | [English](#english)

---

<a id="中文"></a>

## 你是不是也这样

打开 Obsidian，盯着空白的日记发呆。翻翻昨天的笔记，觉得该整理。又看看收藏夹，太多没分类的东西。想着想着，半小时过去了。

不是没想法，是**想法太多，没有一个能落地**。

不是不努力，是**每天打开软件都不知道先做什么**。

Pensea 解决的核心问题就一个：**打开就知道做什么，做完就知道下一步**。

---

## 功能介绍

### 打开就有方向

侧边栏看板，一眼看到今天该做什么：几条灵感待处理、几张卡片该复习、Inbox 里还有多少没归档。不用想，按顺序做就行。

### 想法不会烂在草稿里

灵感有清晰的生命周期：🫧 待孵化 → 🔥 孵化中 → ✅ 准备好 → 立项。放着不管会变红提醒你。选中任意文字右键就能创建灵感卡片。

### 知识不再写了就忘

写下实际问答，或在 `review_stage` 属性填「复习」「费曼」，即可按 SM-2 间隔复习。概念卡默认选「费曼」，写入正文后才进入队列；学习笔记已留好该属性，可以稍后选择。旧 `stage` 与已有评分仍然有效，启用插件时改名或移动笔记和文件夹也会保留排期。

### Inbox 不用自己整理

AI 读取 Inbox，自动分类、生成摘要、写入知识库。扔进去就行，剩下的交给 Pensea。

### 笔记之间不再孤立

用中文提问、在同一窗口追问，点击答案标出的笔记名称即可打开对应笔记。健康检查在本地查孤儿页和断链。需要时可另用 AI 对照相关页面的矛盾与时效。

### 日记、周报、归档一条龙

从月历打开日记。重新生成周报会更新自动统计，保留手写回顾和下周计划。如果你改过统计区，或打开的是缺少区块标记的旧版统计，插件会保留原文并提示。月度归档将上月日记的完整正文和未完成任务收进月报，原日记保留在原位置。重复归档时，新增或补写的日记会追加到月报，已有记录继续保留。

日记顶部的前后日期链接指向设置中的日记目录。点击链接、从月历选日期或运行「打开今天的日记」，都可接着记；昨天未完成的事项会结转。周报将同一件结转任务列一次，勾选完成后从未完成清单移除。

日记和周报分别读取模板目录中的 `日记.md` 和 `每周回顾.md`。新版日记使用「今日待办、今日记录、今日回看」，已有的 Tasks、Log、记录等栏目仍可结转或归档。周报先写「这周推进了什么」「下周先做哪件」，第三节自动汇总。自定义模板可用 `%% pensea:周报统计 %%` 或原有 `{{周报统计}}` 指定位置。缺少模板时可以单独补建；初始化生成的系统笔记会从周报的「新建笔记」统计中扣除。

### 智能命名

新建笔记写完内容后，AI 自动根据内容生成文件名。不用再想"这篇笔记该叫什么"。

### 不想开 AI 也能用

看板、日历、复习、周报、归档全部离线可用。LLM 功能是可选增强。

---

## 安装

### 从 Obsidian 社区插件安装

在 Obsidian 中打开「设置 → 第三方插件」。首次使用第三方插件时，按提示关闭受限模式。点击「浏览」，搜索 **Pensea**，然后安装并启用。[Pensea 社区插件页](https://community.obsidian.md/plugins/pensea)

### 手动安装

1. 打开[最新版发布页](https://github.com/y15865708228-pixel/yang/releases/latest)，从同一版本的 **Assets** 分别下载 `main.js`、`manifest.json` 和 `styles.css`。
2. 在仓库中创建 `.obsidian/plugins/pensea/`，把这三个文件直接放入该目录。
3. 重启 Obsidian，在「设置 → 第三方插件」中启用 **Pensea**。

### BRAT 安装

1. 安装 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 插件
2. BRAT 设置 → Add Beta Plugin → 输入仓库地址 `https://github.com/y15865708228-pixel/yang`
3. 安装完成后启用 Pensea

### 可选的 Pensea 主题

插件可以搭配你当前的主题使用。如果喜欢配套外观，在「设置 → 外观 → 主题 → 管理」中搜索 **Pensea**。[社区主题页](https://community.obsidian.md/themes/pensea)

---

## 使用手册

### 第一步：初始化 Vault

安装后在命令面板（`Ctrl/Cmd + P`）中搜索并执行：

```
Pensea: 初始化 Vault 结构
```

会自动创建以下目录和模板：

```
你的 Vault/
├── 0-Inbox/          → 所有想法先进这里
├── 1-Projects/       → 有明确目标的项目
├── 2-Areas/          → 长期负责的领域
├── 3-Resources/      → 参考资料
│   └── LLM-Wiki/     → AI 维护的知识库
├── 4-Archive/        → 已完成的内容
├── Sparks/           → 灵感卡片
├── Daily/            → 每日笔记
├── Templates/        → 模板
└── Tasks/            → 任务
```

初始化安装九份模板：灵感卡片、网页剪藏、项目计划、会议记录、日记、每周回顾、学习笔记、概念卡片、项目复盘。人物卡片、习惯追踪、检查清单和通用笔记可在「设置 → Pensea → 模板管理」单独安装。旧库中手改的模板和已有的读书、课程笔记模板均保留。只有全文匹配已知旧版原稿的模板才会升级。

### 第二步：打开看板

在命令面板执行 `Pensea: 打开 Sparks 看板`。在 Sparks 输入框写下第一条灵感并按回车，然后点击欢迎卡上的「开始使用 ✓」。这一步可以离线完成。

看板中可以直接完成这些操作。

- **顶部统计卡**显示 Inbox 笔记数、灵感数、待复习数和 Wiki 页数。
- **快捷操作**：处理 Inbox、复习卡片、健康检查、周报、排版整理、续写
- **灵感看板**：按状态分组显示所有灵感，支持流转和右键菜单
- **Wiki 知识库**可提问或离线搜索。点标题旁的「索引」可打开 Wiki 目录页，下方列出最近更新的三篇笔记。
- **今日概览**可从月历打开日记，勾选当天任务；点击任务文字可回到日记。
- **每日宣言**：每日一条易经卦辞

### 第三步：配置 Chat（可选）

打开 **设置 → Pensea**，选择 **DeepSeek**、填入该服务的 Key，点 **测试 Chat**。只配这一项就能处理 Inbox、使用写作助手和 Wiki 问答。使用 Ollama 或 LM Studio 时，先在本机加载模型，填写服务显示的模型 ID。

**Chat 预设**包括 DeepSeek、硅基流动、阿里百炼、智谱 GLM 通用 PaaS、Kimi、火山豆包、MiniMax、腾讯 TokenHub、百度千帆、阶跃星辰、Ollama、LM Studio、OpenAI、Claude、Gemini，也可以填写自定义兼容地址。百炼需要填写自己的业务空间 ID。已有库继续使用原来保存的地址、模型与密钥。

**Wiki 检索默认在本地进行。** 中文问题可匹配标题、别名、标签、可见正文和双链邻页。需要语义匹配时，再展开 Embedding 设置。可选硅基流动的 `BAAI/bge-m3`（免费推荐）、百炼的 `qwen3.7-text-embedding-flash`、智谱的 `embedding-3`、本地 Ollama / LM Studio 的 `bge-m3`，也支持 OpenAI、Gemini 和自定义兼容服务。**测试 Embedding** 单独验证向量服务，本机免密服务可直接测试。向量服务超时，本轮问答继续使用本地检索。

在项目、复盘或学习笔记的编辑器右键选择 **提炼 / 更新到 Wiki**，也可从命令面板执行。原笔记保留在原路径，属性里只增补 `wiki` 双链。再次执行会更新同一篇 Wiki；来源无变化会跳过，手改过的摘要可对照后决定。原有「处理 Inbox」仍负责 PARA 归位。提炼时 Chat 服务会收到待提炼内容、已有分类以及相关候选页面的标题和短摘录。

在看板 Wiki 标题旁点 **整理**，先预览目录分组、双向相关词条和失效来源的修复依据，再一次应用。默认预览在设备上运行。主动选择 AI 复核会把候选信息发送给已配置的 Chat 服务。体检只把断链和失效锚点计入看板；独立参考页和 AI 疑点在报告中分节展示。

整理会跳过「未命名」「Untitled」等泛用来源名。对旧路径，只有原文证据吻合才补链。整理和恢复写入不会触发自动命名。修复来源时，正文「来源」里的对应旧链接和指向自身的链接也会更新。

桌面端和移动端都会在写入前把差异快照保存到插件数据中，仅保留最近一次。快照含文件路径和恢复所需的原文片段，同步插件数据时也可能同步。要撤回，请打开 **整理 → 恢复上次整理**。若发现整理后的手写改动，插件会停止恢复并指出冲突文件。Obsidian 1.6.6 以前若需撤回本次新建的索引，会先提示将该文件移入回收站，再恢复其余改动。0.2.1 的旧备份仍留在原处，新版不会读取或删除这些备份。

网页剪藏可以直接保存到 Inbox，随后用「Wiki: 处理 Inbox」归档。[Obsidian Web Clipper](https://obsidian.md/clipper)

### 日常使用流程

**每天打开 Obsidian 时：**

1. 看一眼侧边栏看板 → 知道今天有什么要做
2. 处理红色高亮的过期灵感 → 决定继续还是放弃
3. 如果有到期复习卡片 → 点"复习卡片"开始复习
4. 点月历上的今天 → 打开日记，开始记录

**有新想法时：**

- 在看板顶部输入灵感，按回车创建。看板自动刷新时可以接着写，同名创建失败时也可以直接修改原稿再试。
- 在任意笔记中选中文字，右键选择「转为灵感」。

**灵感孵化完成后：**

- 点灵感右侧的箭头按钮流转到下一阶段
- 点击「立项」后，项目会建在设置的项目目录里。看板和周报分别统计「已立项」和「已放弃」。旧版记录了立项去向的灵感也会归入「已立项」。点击行尾的「打开项目」即可进入关联项目。
- 项目与来源灵感互相链接。在项目页可生成会议记录或复盘。选中复盘里的经验，执行「从选区提炼概念卡片」即可在 Inbox 创建带出处的概念卡。之后处理 Inbox，Wiki 页的来源可直接打开归位后的概念卡。

**需要整理笔记时：**

- 打开笔记 → 命令面板 → `Pensea: 整理笔记排版`
- 或 → `Pensea: 继续写`，AI 帮你分析并给出续写建议

**Inbox 堆积时：**

- 看板点"处理 Inbox"，AI 自动分类归档
- 或把文件扔进 `0-Inbox/` 文件夹，等有空再批量处理

**想查知识库时：**

- 命令面板 → `Pensea: Wiki: 提问`
- 在 Sparks 和月历之间的「Wiki 知识库」输入问题并回车。已配置 Chat 时直接提问；离线时显示最相关的 5 篇笔记。
- 点上方「健康检查」可离线体检并打开报告。配好 Chat 后，右键同一按钮可选择「AI 核对矛盾与过时表述」。最近报告尚有问题时，Wiki 面板会显示可点击的问题数。
- 点击回答里的来源链接打开原笔记，可以在当前窗口继续追问，也可以点「复制回答」，把正文和来源双链一起复制到剪贴板。文件名含井号等双链保留字符时，会生成由 Pensea 打开原笔记的链接。

---

## 命令一览

| 命令 | 说明 | 需要 LLM |
|------|------|----------|
| `初始化 Vault 结构` | 创建 PARA 目录 + 模板 | 否 |
| `选中文字转为灵感` | 将选区和出处写入灵感模板 | 否 |
| `生成项目复盘` | 创建或打开当前项目的复盘 | 否 |
| `为当前项目新建会议记录` | 生成带项目链接的会议记录 | 否 |
| `从选区提炼概念卡片` | 在 Inbox 创建有来源的概念卡片 | 否 |
| `打开 Sparks 看板` | 侧边栏看板 | 否 |
| `测试 Chat 连接` | 验证 API 配置 | 是 |
| `复习到期卡片` | 间隔重复复习 | 否 |
| `Wiki: 处理 Inbox` | 提炼并将 Inbox 原笔记归位到 PARA | 是 |
| `提炼 / 更新到 Wiki` | 在原笔记所在位置建立或更新其 Wiki 页 | 是 |
| `Wiki: 自动整理目录与关联` | 预览并批量整理主题目录、互链和历史来源 | 默认离线，可选 AI 复核 |
| `Wiki: 提问` | 对知识库问答 | 是 |
| `Wiki: 健康检查（离线结构）` | 核对断链与失效锚点，单列待关联参考页，保留批注 | 否 |
| `Wiki: AI 核对矛盾与过时表述` | 对照相关页与证据摘录 | 是 |
| `重建 Wiki Embedding 索引` | 重建可选语义索引 | 仅需向量服务 |
| `整理笔记排版` | AI 整理排版 | 是 |
| `继续写` | AI 续写 | 是 |
| `智能命名当前笔记` | AI 生成文件名 | 是 |
| `生成本周回顾` | 自动周报 | 否 |
| `打开今天的日记` | 在设定的日记目录打开或创建今天的记录 | 否 |
| `归档上月日记` | 合并归档 | 否 |

---

## 常见问题

**Q：不配置 AI 能用吗？**
A：可以。看板、日历、复习、周报、归档全部离线可用。AI 功能（Inbox 处理、Wiki 问答、排版、续写）是可选增强。

**Q：推荐用哪个 AI 提供商？**
A：首次使用推荐 DeepSeek。需要在本机处理笔记时，可选已加载模型的 Ollama 或 LM Studio。

**配置 AI 后，密钥和笔记会发到哪里？**

Pensea 将密钥保存在当前仓库的插件设置中。OpenAI 兼容服务通过 `Authorization` 请求头认证，Claude 聊天通过 `x-api-key` 请求头认证，Gemini 通过 `x-goog-api-key` 请求头认证。

聊天与向量服务可独立配置。只有协议、主机、端口和凭证范围一致时，才可复用聊天密钥。其他云端向量地址须使用专用密钥。本机回环地址可免密。仅配置聊天的旧库升级后仍使用本地中文检索。启用向量后，所选向量服务会收到待索引摘录和语义查询文本（追问可能包含上轮主题）。

| 功能 | 发送的内容 |
|------|------------|
| 排版、续写、选区改写 | 排版发送整篇笔记，续写发送光标前的文字及光标后的字数，润色等选区操作发送选中文字。 |
| 处理 Inbox、提炼 / 更新到 Wiki | 原笔记标题和可见正文，以及现有分类清单、候选 Wiki 标题、分类和短摘录。 |
| 整理目录与关联 | 本地整理零网络请求。主动点 AI 复核才发送候选对的标题、分类、证据摘录和现有分类清单。 |
| Wiki 问答、健康检查 | 问答发送问题、入选页面的标题/路径/证据摘录，追问时可带本窗口相关的近期对话。离线结构检查没有网络请求。主动选择 AI 核对时，发送选中的相关页面路径和摘录。 |
| 智能命名 | 发送笔记正文开头最多 1,000 个字符。配置 Chat 后，编辑 `Untitled` 等默认名称的笔记也可能自动触发命名。 |
| Wiki 向量索引 | 发送每个待索引页面的正文开头最多 800 个字符，正文为空时发送文件名。启用向量后，启动插件、创建、编辑、移动或删除页面会触发增量核对。正文超出摘录长度的内容仍参与本地全文检索。 |

**Q：数据存在哪里？**
A：笔记以 Markdown 文件保存在仓库中，复习记录保存在插件数据中。API Key 留空时，看板、灵感和复习等功能都在本地运行。

**Q：支持手机端吗？**
A：支持。已做移动端适配（响应式布局 + 长按菜单）。将插件文件复制到手机端 Obsidian 的 `.obsidian/plugins/pensea/` 目录即可。

---

## 开发

```bash
git clone https://github.com/y15865708228-pixel/yang.git
cd yang
npm ci
npm run lint
npm test
npm run dev    # 开发构建
npm run build  # 生产构建
```

## License

MIT

---

<a id="english"></a>

# Pensea

> Open it and know what to do. No more overthinking.

[中文](#中文) | [English](#english)

---

## You know the feeling

You open Obsidian and stare at a blank daily note. You scroll through yesterday's notes, think about organizing. You check your bookmarks — too many unsorted items. Before you know it, 30 minutes are gone.

It's not a lack of ideas — **it's too many ideas, none of them landing**.

It's not laziness — **it's opening the app every day without knowing where to start**.

Pensea solves one core problem: **open it and know exactly what to do next**.

---

## Features

### Direction at a glance

Choose **Distill / update to Wiki** from the editor context menu or command palette to create or refresh a linked Wiki page in place. The source gains a `wiki` link and keeps its location. Inbox processing still files its sources into PARA. Distillation sends the source content, existing categories and shortlisted Wiki context to the configured Chat provider. Repeating the command skips unchanged input and offers a comparison if you edited the generated summary.

Select **整理** beside the Wiki index to preview a grouped directory, reciprocal topic links and high-confidence source repairs offline. Optional AI review sends candidate information to your Chat provider. Organization skips generic names such as Untitled, checks evidence before reclaiming legacy sources, and repairs matching stale links and self-links in source sections. Wiki writes and restores do not trigger automatic titles.

On desktop and mobile, only the latest recovery diff is saved in plugin data before applying changes. It includes paths and original text fragments and may sync with plugin data. Use **整理 → 恢复上次整理** to undo. Conflicting edits stop the restore. Earlier 0.2.1 backups remain untouched and are no longer read by the plugin. On Obsidian versions before 1.6.6, restoring a newly created index requires first moving it to the trash. Broken links and anchors count toward the dashboard warning; independent reference pages and potential AI conflicts have their own report sections.

The Wiki panel sits between Sparks and the calendar. Press Enter to ask with Chat or search up to five matching pages offline. Open the Wiki index from the panel heading or select one of the three most recently updated pages. A positive issue count links to the latest report. Click the Health Check shortcut for an offline check, or right-click it for an AI comparison when Chat is configured.

The sidebar kanban shows everything that needs attention: ideas to process, flashcards to review, inbox items to archive. No thinking required — just work through the list.

### Ideas don't rot in drafts

Type an idea in the board and press Enter to save it. Your draft stays in the field during automatic refreshes and if a spark with the same name already exists. You can also select text in any note and create a spark from the context menu.

Promoting a ready spark creates a note in your configured projects folder. The board and weekly report count promoted and abandoned sparks separately. Sparks with a promotion destination recorded by an older version also count as promoted.

### Knowledge sticks

SM-2 schedules your reviews. With Pensea enabled, renaming or moving a note or its folder in Obsidian preserves the review history and next review date for the whole-note card and for individual flashcards.

Use real question-and-answer cards, or set the note's `review_stage` to `复习` or `费曼`. Concept cards start in Feynman mode and enter review when they have authored content. Learning notes have an empty review field ready to fill. The earlier `stage` property and existing schedules are supported.

### Inbox sorts itself

AI reads your inbox, classifies notes, writes summaries, and files them into the knowledge base. Just drop things in.

### Notes connect to each other

Ask in Chinese, follow up in the same window and click a cited page title to read the original note. A local check finds orphan pages and broken links. Run the optional AI check to compare related pages for conflicting or outdated claims.

### Journal, weekly reports, archival — handled

Open daily notes from the calendar. Regenerating a weekly report updates the statistics and keeps your reflections and plans. If you edited the statistics block, or an older report has unmarked statistics, Pensea keeps your text and shows a notice. Monthly archival saves the full journal entries and pending tasks in a monthly report. The original notes stay at their existing paths. Run it again after adding or editing an entry to append the new version while keeping earlier snapshots.

The previous and next date links stay in your configured journal folder. Edit `日记.md` and `每周回顾.md` in your templates folder to customize new notes. Use `%% pensea:周报统计 %%` or the earlier `{{周报统计}}` to place weekly statistics. Weekly reports group carried tasks by origin and drop completed items.

Initialization installs nine workflow templates. Four more are available under Pensea settings: people, habits, checklists and a blank general note. Existing custom templates and older book and course templates stay in place. Projects link back to their sparks. From a project, generate a retrospective or meeting note. Extract a selected passage into a concept card in the Inbox, then process the Inbox to create a Wiki page linked to its filed source.

### Smart naming

New notes get auto-named by AI based on content. No more staring at "Untitled" files.

### Works without AI

Kanban, calendar, review, reports, archival — all offline. LLM features are optional enhancements.

### Mobile support

Responsive layout adapts to phone screens. Long-press replaces right-click menus. Works on Obsidian mobile.

### User guide included

Running `Pensea: 初始化 Vault 结构` creates a built-in user guide at `3-Resources/Pensea 使用手册.md`.

---

## Install

### From Obsidian Community plugins

Open **Settings → Community plugins**. If this is your first community plugin, follow the prompt to turn off Restricted mode. Select **Browse**, search for **Pensea**, then select **Install** and **Enable**. [Pensea community plugin page](https://community.obsidian.md/plugins/pensea)

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from **Assets** on the [latest release](https://github.com/y15865708228-pixel/yang/releases/latest).
2. Create `.obsidian/plugins/pensea/` in your vault and put all three files directly in that folder.
3. Restart Obsidian and enable **Pensea** under **Settings → Community plugins**.

### BRAT

1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat)
2. Add Beta Plugin → `https://github.com/y15865708228-pixel/yang`
3. Enable Pensea

### Optional Pensea theme

The plugin works with your current theme. For the companion theme, search for **Pensea** under **Settings → Appearance → Themes → Manage**. [Community theme page](https://community.obsidian.md/themes/pensea)

---

## Quick Start

1. **Initialize**: Command palette (`Ctrl/Cmd + P`) → `Pensea: 初始化 Vault 结构`
2. Run `Pensea: 打开 Sparks 看板` to open the board. Type your first idea in the Sparks field and press Enter. Select **开始使用 ✓** on the welcome card. This works offline.
3. For Wiki Q&A or writing, choose **DeepSeek** under **Settings → Pensea**, enter its key and select **Test Chat**. Local Chinese full-text search ranks titles, aliases, tags, visible passages and linked pages. Follow up in the same window or copy the answer with wikilinks to the cited notes. For filenames containing reserved characters such as #, Pensea supplies a link that opens the exact file.

Chat presets include DeepSeek, SiliconFlow, Alibaba Model Studio, Zhipu GLM general PaaS, Kimi, Volcengine, MiniMax, Tencent TokenHub, Baidu Qianfan, StepFun, Ollama, LM Studio, OpenAI, Claude and Gemini. Custom compatible endpoints are supported.

Optional embeddings are off by default. To add semantic retrieval, expand the Embedding settings and choose SiliconFlow BAAI/bge-m3, Alibaba, Zhipu, a local model, OpenAI, Gemini or a compatible endpoint. Test Embedding runs independently of Chat. A slow vector query falls back to local retrieval. You can save web clippings to the Inbox with [Obsidian Web Clipper](https://obsidian.md/clipper).

All core features work offline without LLM configuration.

---

## FAQ

**Q: Does it work without AI?**
A: Yes. Kanban, calendar, spaced repetition, weekly reports, archival all work offline.

**Q: Which AI provider do you recommend?**
A: Start with DeepSeek, or use Ollama / LM Studio to keep model requests on your computer.

**Where do my key and notes go when I use AI?**

Pensea stores keys in the plugin settings in your vault. OpenAI-compatible services use the `Authorization` header, Claude chat uses the `x-api-key` header, and Gemini uses the `x-goog-api-key` header.

Chat and embedding endpoints are independent. A blank embedding key reuses a chat key only within the same scheme, host, port and credential scope. Other remote services require a separate key. Loopback servers can operate without a key. When enabled, the vector service also receives semantic queries, which may include the topic of a follow-up.

| Feature | Content sent |
|---------|--------------|
| Writing tools | Formatting sends the whole note. Continue writing sends the text before the cursor and the number of characters after it. Selection tools such as polish send the selected text. |
| Inbox processing and Wiki distillation | Source title and visible body, existing categories, and selected Wiki titles, categories and excerpts. |
| Wiki organization | Local previews use no network. Optional AI review sends candidate titles, categories, evidence excerpts and the existing category list. |
| Wiki Q&A and health check | Q&A sends the question and selected page titles, paths and passages. Follow-ups can include recent relevant turns. Structural checks run offline. An explicit AI check sends related page paths and excerpts. |
| Smart naming | Up to the first 1,000 characters of the note body. Once Chat is configured, editing a note with a generic name such as `Untitled` can trigger this automatically. |
| Wiki embedding index | Up to the first 800 characters of each indexed page body, or the filename if the excerpt is empty. When enabled, embeddings are reconciled on startup and on file changes. Local full-text retrieval also covers text beyond the excerpt. |

**Q: Does it work on mobile?**
A: Yes. Responsive layout with long-press support. Copy plugin files to your mobile vault's `.obsidian/plugins/pensea/` directory.

---

## Development

```bash
git clone https://github.com/y15865708228-pixel/yang.git
cd yang
npm ci
npm run lint
npm test
npm run dev
npm run build
```

## License

MIT
