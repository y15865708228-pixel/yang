import { MarkdownView, Notice, Plugin, WorkspaceLeaf, TFile, addIcon, requireApiVersion } from "obsidian";
import { DEFAULT_SETTINGS } from "./types";
import type { PenseaSettings } from "./types";
import { asRecord, isRecord } from "./utils/records";
import { PenseaSettingTab, promptForAISettings } from "./settings";
import { moveScaffoldRecords, scaffoldVault } from "./init/scaffolder";
import { fillNewDailyNote, generateDailyTemplate, localDateStr, openDailyNote } from "./daily/daily-note";
import { createChatProvider, createEmbeddingProvider } from "./llm/provider";
import type { LLMProvider } from "./llm/provider";
import { captureNote, createProjectRecord } from "./sparks/flow-notes";
import { SPARKS_VIEW_TYPE, SparksView } from "./sparks/SparksView";
import { getSRSData, buildReviewQueue, createReviewRenameHandler, invalidateReviewSource } from "./srs/review-scheduler";
import { ReviewModal } from "./srs/review-modal";
import { PENSEA_ICON_SMALL } from "./utils/plugin-icon";
import { distillNote, processInbox } from "./wiki/ingest";
import { WikiChatModal } from "./wiki/wiki-chat-modal";
import { openWikiSource, WIKI_SOURCE_ACTION } from "./wiki/source-link";
import { WikiOrganizeModal, confirmWikiSummary } from "./wiki/organize-modal";
import { wikiWriteVersion } from "./wiki/wiki-changes";
import { lintWiki } from "./wiki/lint";
import { collectWeeklyStats, generateWeeklyReport } from "./weekly/weekly-report";
import { buildEmbeddingIndex, updateEmbeddingIndex, invalidateEmbeddingWork } from "./wiki/embedding-index";
import { invalidateWikiSearchFile } from "./wiki/local-search";
import { isWikiContentPage, isWikiFile } from "./wiki/wiki-path";
import { formatNote, continueWriting, polishText, expandText, condenseText } from "./editor/writing-assist";
import { StylePickerModal } from "./editor/style-picker-modal";
import { archiveMonthlyDaily } from "./daily/monthly-archiver";
import { registerPWIcons } from "./utils/icons";
import { autoTitleFile, isGenericName } from "./editor/auto-title";

export default class PenseaMainPlugin extends Plugin {
  settings: PenseaSettings = { ...DEFAULT_SETTINGS };
  llmProvider: LLMProvider | null = null;
  embeddingProvider: LLMProvider | null = null;
  private chatConfig = "";
  private vectorConfig = "";
  private boardPaths = "";
  private indexReady = false;
  private indexTimer?: number;
  private dirtyWikiPages = new Set<string>();
  private reconcileAll = false;
  private dataWrite: Promise<void> = Promise.resolve();

  async onload() {
    await this.loadSettings();
    this.initLLM();
    registerPWIcons((id: string, svg: string) => addIcon(id, svg));

    // ─── 注册 Sparks 视图 ───
    this.registerView(SPARKS_VIEW_TYPE, (leaf: WorkspaceLeaf) => new SparksView(leaf, this));

    // ─── 命令注册 ───

    // Phase 1: 初始化 Vault
    this.addCommand({
      id: "init-vault",
      name: "初始化 Vault 结构",
      callback: async () => {
        try { await scaffoldVault(this.app, this.settings, this); }
        catch (error) { new Notice("初始化未完成：" + (error instanceof Error ? error.message : String(error))); }
      },
    });

    this.addCommand({
      id: "open-today", name: "打开今天的日记",
      callback: async () => {
        try { await openDailyNote(this.app, this.settings, localDateStr(new Date())); }
        catch (error) { new Notice("打开日记失败：" + (error instanceof Error ? error.message : String(error))); }
      },
    });

    // Phase 2: 测试 LLM
    this.addCommand({
      id: "test-llm",
      name: "测试 Chat 连接",
      callback: async () => {
        if (!this.llmProvider) {
          promptForAISettings(this.app);
          return;
        }
        try {
          new Notice("正在测试连接...");
          const reply = await this.llmProvider.chat([
            { role: "user", content: "说一个字：好" },
          ]);
          new Notice(`连接成功: ${reply.substring(0, 50)}`);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          new Notice(`连接失败: ${msg}`);
        }
      },
    });

    // Phase 3: Sparks 看板
    this.addCommand({
      id: "open-sparks",
      name: "打开 Sparks 看板",
      callback: () => this.openSparks(),
    });

    // Phase 4: 间隔重复复习
    this.addCommand({
      id: "review-due",
      name: "复习到期卡片",
      callback: async () => {
        const srsData = await getSRSData(this);
        const queue = await buildReviewQueue(this.app, this.settings, srsData);
        if (queue.length === 0) {
          new Notice("没有需要复习的卡片");
          return;
        }
        new ReviewModal(this.app, this, queue, () => {}).open();
      },
    });

    // Phase 5: Wiki Ingest
    this.addCommand({
      id: "wiki-ingest",
      name: "Wiki: 处理 Inbox",
      callback: async () => {
        if (!this.llmProvider) {
          promptForAISettings(this.app);
          return;
        }
        try { await processInbox(this.app, this.settings, this.llmProvider); }
        catch (error) { new Notice("处理 Inbox 未完成：" + (error instanceof Error ? error.message : String(error))); }
      },
    });

    this.addCommand({
      id: "wiki-distill",
      name: "提炼 / 更新到 Wiki",
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md" || isWikiFile(file.path, this.settings.wikiPath) ||
            isWikiFile(file.path, this.settings.templatesPath)) return false;
        if (!checking) void this.distill(file);
        return true;
      },
    });
    this.addCommand({
      id: "wiki-organize", name: "Wiki: 自动整理目录与关联",
      callback: () => new WikiOrganizeModal(this.app, this).open(),
    });

    // Phase 5: Wiki Query
    this.registerObsidianProtocolHandler(WIKI_SOURCE_ACTION, params =>
      openWikiSource(this.app, this.settings, params));
    this.addCommand({
      id: "wiki-ask",
      name: "Wiki: 提问",
      callback: () => {
        if (!this.llmProvider) {
          promptForAISettings(this.app);
          return;
        }
        new WikiChatModal(this.app, this, this.llmProvider).open();
      },
    });

    // Phase 5: Wiki Lint
    for (const semantic of [false, true]) {
      this.addCommand({
        id: semantic ? "wiki-lint-semantic" : "wiki-lint",
        name: semantic ? "Wiki: AI 核对矛盾与过时表述" : "Wiki: 健康检查（离线结构）",
        callback: async () => {
          if (semantic && !this.llmProvider) { promptForAISettings(this.app); return; }
          try {
            await lintWiki(this.app, this.settings, semantic ? this.llmProvider ?? undefined : undefined);
            const report = this.app.vault.getAbstractFileByPath(this.settings.wikiPath.replace(/\/+$/, "") + "/lint-report.md");
            if (report instanceof TFile) await this.app.workspace.getLeaf(false).openFile(report);
          } catch (error) { new Notice("Wiki 体检未完成：" + (error instanceof Error ? error.message : String(error))); }
        },
      });
    }

    // Phase 6: 周报
    this.addCommand({
      id: "weekly-report",
      name: "生成本周回顾",
      callback: async () => {
        const stats = await collectWeeklyStats(this.app, this.settings, this);
        const path = await generateWeeklyReport(this.app, this.settings, stats);
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
          await this.app.workspace.getLeaf(false).openFile(file);
        }
      },
    });

    // Embedding 索引
    this.addCommand({
      id: "rebuild-embedding-index",
      name: "重建 Wiki Embedding 索引",
      callback: async () => {
        if (!this.embeddingProvider) {
          promptForAISettings(this.app, "embedding");
          return;
        }
        try {
          await buildEmbeddingIndex(this.app, this.settings, this.embeddingProvider, this);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          new Notice(`索引构建失败: ${msg.substring(0, 80)}`);
        }
      },
    });

    // 写作助手：整理排版
    this.addCommand({
      id: "format-note",
      name: "整理笔记排版",
      editorCallback: async (editor, view) => {
        if (!this.llmProvider) {
          promptForAISettings(this.app);
          return;
        }
        if (!(view instanceof MarkdownView)) return;
        try {
          await formatNote(this.app, editor, view, this.llmProvider);
        } catch (e) {
          new Notice(`排版失败：${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });

    // 写作助手：继续写
    this.addCommand({
      id: "continue-writing",
      name: "继续写",
      editorCallback: async (editor, view) => {
        if (!this.llmProvider) {
          promptForAISettings(this.app);
          return;
        }
        if (!(view instanceof MarkdownView)) return;
        try {
          await continueWriting(this.app, editor, view, this.llmProvider);
        } catch (e) {
          new Notice(`续写失败：${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });

    // 月度归档
    this.addCommand({
      id: "archive-monthly-daily",
      name: "归档上月日记",
      callback: async () => {
        await archiveMonthlyDaily(this.app, this.settings);
      },
    });

    // 智能命名
    this.addCommand({
      id: "smart-rename",
      name: "智能命名当前笔记",
      editorCallback: async (_editor, view) => {
        if (!this.llmProvider) { promptForAISettings(this.app); return; }
        const file = view.file;
        if (!file) return;
        new Notice("正在生成标题...");
        const title = await autoTitleFile(this.app, file, this.llmProvider);
        if (title) {
          new Notice(`已重命名为：${title}`);
        } else {
          new Notice("无法生成更好的标题");
        }
      },
    });

    for (const kind of ["灵感卡片", "概念卡片"] as const) {
      this.addCommand({
        id: kind === "灵感卡片" ? "capture-selection" : "extract-concept",
        name: kind === "灵感卡片" ? "选中文字转为灵感" : "从选区提炼概念卡片",
        editorCallback: async (editor, view) => {
          if (view.file) await this.captureSelection(kind, editor.getSelection(), view.file);
        },
      });
    }
    for (const kind of ["项目复盘", "会议记录"] as const) {
      this.addCommand({
        id: kind === "项目复盘" ? "project-retrospective" : "project-meeting",
        name: kind === "项目复盘" ? "生成项目复盘" : "为当前项目新建会议记录",
        callback: async () => {
          const project = this.app.workspace.getActiveFile();
          if (!project) { new Notice("请先打开项目计划"); return; }
          try {
            const file = await createProjectRecord(this.app, this.settings, project, kind);
            await this.app.workspace.getLeaf(false).openFile(file);
          } catch (error) {
            new Notice("创建" + kind + "失败：" + (error instanceof Error ? error.message : String(error)));
          }
        },
      });
    }

    // 右键菜单
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, view) => {
        if (!(view instanceof MarkdownView)) return;
        const selected = editor.getSelection();
        const sourceFile = view.file;
        if (sourceFile && !isWikiFile(sourceFile.path, this.settings.wikiPath) &&
            !isWikiFile(sourceFile.path, this.settings.templatesPath)) {
          menu.addItem(item => item.setTitle("提炼 / 更新到 Wiki").setIcon("book-open")
            .onClick(() => this.distill(sourceFile)));
        }

        // ─── 选中文字时：灵感 + AI 改写 ───
        if (selected.trim() && sourceFile) {
          menu.addItem(item => item.setTitle("🫧 转为灵感")
            .onClick(() => this.captureSelection("灵感卡片", selected, sourceFile)));
          menu.addItem(item => item.setTitle("从选区提炼概念卡片")
            .onClick(() => this.captureSelection("概念卡片", selected, sourceFile)));

          if (this.llmProvider) {
            menu.addSeparator();
            menu.addItem((item) => {
              item.setTitle("✨ 润色").onClick(async () => {
                try { new Notice("正在润色..."); await polishText(editor, view, this.llmProvider!); new Notice("润色完成"); }
                catch (e) { new Notice(`润色失败: ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`); }
              });
            });
            menu.addItem((item) => {
              item.setTitle("📝 扩写").onClick(async () => {
                try { new Notice("正在扩写..."); await expandText(editor, view, this.llmProvider!); new Notice("扩写完成"); }
                catch (e) { new Notice(`扩写失败: ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`); }
              });
            });
            menu.addItem((item) => {
              item.setTitle("✂️ 缩写").onClick(async () => {
                try { new Notice("正在缩写..."); await condenseText(editor, view, this.llmProvider!); new Notice("缩写完成"); }
                catch (e) { new Notice(`缩写失败: ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`); }
              });
            });
            menu.addItem((item) => {
              item.setTitle("🎨 改写风格").onClick(() => {
                new StylePickerModal(this.app, this.llmProvider!, editor, view).open();
              });
            });
          }
        }

        // ─── 笔记级功能（不需要选中文字）───
        if (this.llmProvider && view.file) {
          if (selected) menu.addSeparator();
          menu.addItem((item) => {
            item.setTitle("🏷️ 智能命名").onClick(async () => {
              const file = view.file;
              if (!file) return;
              try { new Notice("正在生成标题..."); const title = await autoTitleFile(this.app, file, this.llmProvider!); if (title) { new Notice(`已重命名：${title}`); } else { new Notice("无法生成更好的标题"); } }
              catch (e) { new Notice(`命名失败: ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`); }
            });
          });
        }
      })
    );

    // 设置页
    this.addSettingTab(new PenseaSettingTab(this.app, this));

    // Ribbon 图标
    addIcon("pensea", PENSEA_ICON_SMALL);
    this.addRibbonIcon("pensea", "Pensea", () => this.openSparks());

    const changedWikiFile = (file: import("obsidian").TAbstractFile, oldPath?: string) => {
      const root = this.settings.wikiPath.replace(/\/+$/, "");
      if (file instanceof TFile) {
        invalidateWikiSearchFile(file);
        for (const path of [file.path, oldPath]) {
          if (path && isWikiContentPage(path, root, this.settings.templatesPath)) this.scheduleEmbedding(path);
        }
      } else if ([file.path, oldPath].some(path => path && root &&
          (path === root || root.startsWith(path + "/") || isWikiFile(path, root)))) {
        this.scheduleEmbedding();
      }
    };
    this.registerEvent(this.app.vault.on("create", file => changedWikiFile(file)));
    this.registerEvent(this.app.vault.on("modify", file => {
      if (file instanceof TFile) invalidateReviewSource(file);
      changedWikiFile(file);
    }));
    this.registerEvent(this.app.vault.on("delete", file => changedWikiFile(file)));

    const moveReviewHistory = createReviewRenameHandler(this);
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      changedWikiFile(file, oldPath);
      const newPath = file.path;
      void moveReviewHistory(file, oldPath).catch(error => {
        new Notice(`复习进度迁移失败（${oldPath} → ${newPath}）：${error instanceof Error ? error.message : error}`);
      });
      void moveScaffoldRecords(this.app, this.settings, this, file, oldPath).catch(error => {
        new Notice(`初始化文件记录迁移失败（${oldPath} → ${newPath}）：${error instanceof Error ? error.message : error}`);
      });
    }));

    // Obsidian also announces files while indexing the vault on startup.
    this.app.workspace.onLayoutReady(() => {
      this.indexReady = true;
      this.scheduleEmbedding();
      this.registerEvent(this.app.vault.on("create", async file => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        try { await fillNewDailyNote(this.app, this.settings, file); }
        catch (error) { new Notice("日记模板未填充：" + (error instanceof Error ? error.message : String(error))); }
      }));
    });

    // 自动智能命名：文件修改时，如果是默认名且有足够内容，自动生成标题
    const autoTitledFiles = new WeakSet<TFile>();
    const pendingTitles = new Map<TFile, number>();
    const runAutoTitle = async (file: TFile, provider: LLMProvider, eligible: () => boolean) => {
      pendingTitles.delete(file);
      if (!eligible() || autoTitledFiles.has(file)) return;
      try {
        // A delayed modify event can arrive after Vault.process has resolved.
        const written = wikiWriteVersion(file)?.after;
        if (written !== undefined && await this.app.vault.read(file) === written) return;
        if (!eligible()) return;
        const title = await autoTitleFile(this.app, file, provider, eligible);
        if (title) {
          autoTitledFiles.add(file);
          new Notice("已自动命名为：" + title);
        }
      } catch (error) {
        new Notice("自动命名未完成：" + (error instanceof Error ? error.message : String(error)));
      }
    };
    this.register(() => {
      for (const timer of pendingTitles.values()) window.clearTimeout(timer);
      pendingTitles.clear();
    });
    this.registerEvent(this.app.vault.on("modify", file => {
      if (!this.llmProvider || !(file instanceof TFile) || file.extension !== "md" ||
          !isGenericName(file.basename) || autoTitledFiles.has(file)) return;
      window.clearTimeout(pendingTitles.get(file));
      pendingTitles.delete(file);
      const version = wikiWriteVersion(file);
      if (version?.writing) return;
      const provider = this.llmProvider;
      const path = file.path;
      const eligible = () => this.llmProvider === provider && file.path === path && wikiWriteVersion(file) === version &&
        !isWikiFile(path, this.settings.templatesPath) && this.app.vault.getAbstractFileByPath(path) === file;
      if (!eligible()) return;
      pendingTitles.set(file, window.setTimeout(() => { void runAutoTitle(file, provider, eligible); }, 10_000));
    }));
  }

  onunload() {
    this.indexReady = false;
    this.llmProvider = null;
    this.embeddingProvider = null;
    window.clearTimeout(this.indexTimer);
    invalidateEmbeddingWork(this);
  }

  private async openSparks(): Promise<void> {
    const workspace = this.app.workspace;
    const [existing] = workspace.getLeavesOfType(SPARKS_VIEW_TYPE);
    const leaf = existing ?? workspace.getRightLeaf(false);
    if (!leaf) return;
    if (!existing) await leaf.setViewState({ type: SPARKS_VIEW_TYPE, active: true });
    if (requireApiVersion("1.7.2")) {
      await workspace.revealLeaf(leaf);
    } else {
      const root = leaf.getRoot();
      if (root === workspace.leftSplit) workspace.leftSplit.expand();
      if (root === workspace.rightSplit) workspace.rightSplit.expand();
      workspace.setActiveLeaf(leaf, { focus: true });
    }
  }

  private async distill(file: TFile) {
    const provider = this.llmProvider;
    if (!provider) { promptForAISettings(this.app); return; }
    try {
      const page = await distillNote(this.app, this.settings, provider, file,
        (current, proposed) => confirmWikiSummary(this.app, current, proposed));
      await this.app.workspace.getLeaf("tab").openFile(page);
    } catch (error) {
      new Notice("Wiki 提炼提示：" + (error instanceof Error ? error.message : String(error)));
    }
  }

  private async captureSelection(kind: "灵感卡片" | "概念卡片", text: string, source: TFile) {
    try {
      const note = await captureNote(this.app, this.settings, kind, text, source);
      new Notice(kind + "已创建：" + note.basename);
    } catch (error) {
      new Notice("创建" + kind + "失败：" + (error instanceof Error ? error.message : String(error)));
    }
  }

  private async storedData(): Promise<Record<string, unknown> | null> {
    const data: unknown = await this.loadData();
    if (data == null) return null;
    if (!isRecord(data)) throw new Error("插件数据格式有误，请检查 Pensea 的 data.json。");
    return data;
  }

  async loadSettings() {
    const data = (await this.storedData()) ?? {};
    const savedSettings = Object.fromEntries(
      Object.keys(DEFAULT_SETTINGS).filter(key => key in data).map(key => [key, data[key]])
    );
    this.settings = { ...DEFAULT_SETTINGS, ...savedSettings, llm: { ...DEFAULT_SETTINGS.llm, ...asRecord(data.llm) } };
    const legacy = data.llm;
    if (!isRecord(legacy)) return;
    const llm = this.settings.llm;
    // Keep credentials associated with the previous default endpoint in partial old settings.
    if (legacy.apiKey && legacy.baseURL == null) {
      llm.baseURL = "https://api.openai.com/v1";
      if (legacy.model == null) llm.model = "gpt-4o-mini";
    }
    if (typeof legacy.embeddingEnabled === "boolean") return;
    // 0.1.6's native Gemini adapter ignored a separately saved vector endpoint.
    if (llm.provider === "gemini" && llm.embeddingBaseURL &&
        llm.embeddingBaseURL.replace(/\/+$/, "") !== llm.baseURL.replace(/\/+$/, "")) return;
    let host = "";
    try { host = new URL(llm.embeddingBaseURL || llm.baseURL).hostname.toLowerCase(); } catch { host = ""; }
    if (host === "api.deepseek.com" || host === "api.moonshot.cn" || host === "api.moonshot.ai") return;
    const usedIndex = isRecord(data.embeddingIndex) && Object.keys(data.embeddingIndex).length > 0;
    if (legacy.embeddingModel == null && (legacy.embeddingBaseURL ||
        (usedIndex && ["api.openai.com", "generativelanguage.googleapis.com"].includes(host)))) {
      llm.embeddingModel = host === "generativelanguage.googleapis.com" ? "text-embedding-004" : "text-embedding-3-small";
    }
    llm.embeddingEnabled = !!llm.embeddingModel?.trim();
  }

  async readPluginData(): Promise<Record<string, unknown> | null> {
    let pending: Promise<void>;
    let data: Record<string, unknown> | null;
    do {
      pending = this.dataWrite;
      await pending;
      data = await this.storedData();
    } while (pending !== this.dataWrite);
    return data;
  }

  updatePluginData(update: (data: Record<string, unknown>) => void | false | Promise<void | false>): Promise<void> {
    const write = this.dataWrite.then(async () => {
      const data = (await this.storedData()) ?? {};
      if (await update(data) !== false) await this.saveData(data);
    });
    // 调用方收到本次错误，后续写入仍可继续。
    this.dataWrite = write.catch(() => {});
    return write;
  }

  async saveSettings(changes?: Partial<PenseaSettings>) {
    if (!changes) this.initLLM();
    await this.updatePluginData(data => { Object.assign(data, changes ?? this.settings); });
    if (changes) {
      Object.assign(this.settings, changes);
      if (changes.llm || changes.wikiPath !== undefined || changes.templatesPath !== undefined) this.initLLM();
    }
  }

  private initLLM() {
    const { embeddingEnabled, embeddingModel, embeddingBaseURL, embeddingApiKey, embeddingProtocol, ...chat } = this.settings.llm;
    const chatConfig = JSON.stringify(chat);
    const chatChanged = this.chatConfig !== chatConfig;
    if (chatChanged) {
      this.chatConfig = chatConfig;
      const provider = createChatProvider(this.settings.llm, () => {
        if (this.llmProvider !== provider) throw new Error("Chat 配置已变化，请重新操作。");
      });
      this.llmProvider = provider;
    }
    const paths = JSON.stringify([this.settings.wikiPath, this.settings.templatesPath, this.settings.dailyPath,
      this.settings.inboxPath, this.settings.sparksPath, this.settings.projectsPath]);
    const pathsChanged = this.boardPaths !== paths;
    this.boardPaths = paths;
    if (this.indexReady && (chatChanged || pathsChanged)) {
      for (const leaf of this.app.workspace.getLeavesOfType(SPARKS_VIEW_TYPE)) {
        if (!(leaf.view instanceof SparksView)) continue;
        if (pathsChanged) void leaf.view.refresh().catch(() => new Notice("看板刷新失败，请重新打开看板。"));
        else leaf.view.refreshWikiPanel();
      }
    }
    const vectorConfig = JSON.stringify([this.settings.wikiPath, this.settings.templatesPath, embeddingEnabled, embeddingModel,
      embeddingBaseURL, embeddingApiKey, embeddingProtocol, chat.provider, chat.baseURL, chat.apiKey]);
    if (this.vectorConfig !== vectorConfig) {
      this.vectorConfig = vectorConfig;
      invalidateEmbeddingWork(this);
      window.clearTimeout(this.indexTimer);
      this.indexTimer = undefined;
      this.dirtyWikiPages.clear();
      this.reconcileAll = false;
      const provider = createEmbeddingProvider(this.settings.llm, () => {
        if (this.embeddingProvider !== provider) throw new Error("向量配置已变化，请重新操作。");
      });
      this.embeddingProvider = provider;
      this.scheduleEmbedding();
    }
  }

  private scheduleEmbedding(path?: string) {
    if (!this.indexReady || !this.embeddingProvider) return;
    if (path) this.dirtyWikiPages.add(path);
    else this.reconcileAll = true;
    if (this.indexTimer !== undefined) return;
    this.indexTimer = window.setTimeout(() => {
      this.indexTimer = undefined;
      const provider = this.embeddingProvider;
      const paths = this.reconcileAll ? undefined : new Set(this.dirtyWikiPages);
      this.dirtyWikiPages.clear();
      this.reconcileAll = false;
      if (provider) void updateEmbeddingIndex(this.app, this.settings, provider, this, paths).catch(error => {
        if (provider === this.embeddingProvider && this.indexReady) {
          new Notice("Wiki 向量更新未完成；中文本地检索仍可用。" + (error instanceof Error ? error.message : ""));
        }
      });
    }, 1500);
  }

  generateDailyTemplate(ds: string): Promise<string> {
    return generateDailyTemplate(this.app, this.settings, ds);
  }
}
