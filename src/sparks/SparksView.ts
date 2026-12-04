import { promptForAISettings } from "../settings";
import { openDailyNote } from "../daily/daily-note";
import { completeDashboardTask } from "../daily/dashboard-tasks";
import { WikiPanel } from "./wiki-panel";
import { journalTasks } from "../daily/tasks";
import { ItemView, WorkspaceLeaf, Menu, Notice, TFile, TFolder, normalizePath, MarkdownView } from "obsidian";
import type { Spark, SparkStatus, PenseaSettings, PenseaPlugin } from "../types";
import { captureNote } from "./flow-notes";
import { scanSparks, isStale, promoteSpark, updateSparkStatus } from "./spark-engine";
import { isPendingInboxNote, processInbox } from "../wiki/ingest";
import { lintWiki } from "../wiki/lint";
import { isWikiContentPage } from "../wiki/wiki-path";
import { collectWeeklyStats, generateWeeklyReport } from "../weekly/weekly-report";
import { getSRSData, buildReviewQueue } from "../srs/review-scheduler";
import { ReviewModal } from "../srs/review-modal";
import type { LLMProvider } from "../llm/provider";
import { formatNote, continueWriting } from "../editor/writing-assist";
import { solarToLunar } from "../utils/lunar";
import { getDailyMotivation } from "../utils/iching";
import { iconHTML } from "../utils/icons";

export const SPARKS_VIEW_TYPE = "pensea-sparks";

const STATUS_COLUMNS: { status: SparkStatus; icon: string; label: string; style: string; symbol: string }[] = [
  { status: "🫧待孵化", icon: "🫧", label: "待孵化", style: "hatch", symbol: "pw-hatch" },
  { status: "🔥孵化中", icon: "🔥", label: "孵化中", style: "incubate", symbol: "pw-fire" },
  { status: "✅准备好", icon: "✅", label: "准备好", style: "ready", symbol: "pw-check" },
  { status: "📋已立项", icon: "📋", label: "已立项", style: "promoted", symbol: "pw-project" },
  { status: "❌已放弃", icon: "❌", label: "已放弃", style: "abandon", symbol: "pw-x" },
];


type StatusType = "running" | "done" | "error";

export class SparksView extends ItemView {
  private plugin: PenseaPlugin;
  private sparks: Spark[] = [];
  private inboxCount = 0;
  private dueReviews = 0;
  private wikiPages: TFile[] = [];
  private wikiPanel?: WikiPanel;
  private sparkInput?: HTMLInputElement;
  private refreshId = 0;
  private dragSrcPath: string | null = null;
  private statusEl: HTMLElement | null = null;
  private statusText = "";
  private statusType: StatusType = "running";
  private busy = false;
  private boardLayout?: { summary: HTMLElement; list: HTMLElement; footer: HTMLElement };

  constructor(leaf: WorkspaceLeaf, plugin: PenseaPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  private get settings(): PenseaSettings { return this.plugin.settings; }

  getViewType(): string { return SPARKS_VIEW_TYPE; }
  getDisplayText(): string { return "Pensea"; }
  getIcon(): string { return "sparkles"; }

  async onOpen() {
    this.registerEvent(this.app.vault.on("modify", () => this.debouncedRefresh()));
    this.registerEvent(this.app.vault.on("create", () => this.debouncedRefresh()));
    this.registerEvent(this.app.vault.on("delete", () => this.debouncedRefresh()));
    this.registerEvent(this.app.vault.on("rename", () => this.debouncedRefresh()));
    this.registerEvent(this.app.metadataCache.on("changed", () => this.debouncedRefresh()));
    await this.refresh();
  }

  async onClose() {
    this.refreshId++;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.wikiPanel?.dispose();
    this.wikiPanel = undefined;
    this.boardLayout = undefined;
    this.sparkInput = undefined;
    this.contentEl.empty();
  }

  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private debouncedRefresh() {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.refresh(), 500);
  }

  async refresh() {
    const id = ++this.refreshId;
    const sparks = await scanSparks(this.app, this.settings);
    const folder = this.app.vault.getAbstractFileByPath(this.settings.inboxPath);
    const inboxCount = folder instanceof TFolder
      ? folder.children.filter(file => file instanceof TFile && file.extension === "md").length : 0;
    let dueReviews = 0;
    try {
      const srsData = await getSRSData(this.plugin);
      const queue = await buildReviewQueue(this.app, this.settings, srsData);
      dueReviews = queue.length;
    } catch { /* The rest of the dashboard remains available. */ }
    if (id !== this.refreshId) return;
    this.sparks = sparks;
    this.inboxCount = inboxCount;
    this.dueReviews = dueReviews;
    this.wikiPages = this.app.vault.getMarkdownFiles().filter(
      f => isWikiContentPage(f.path, this.settings.wikiPath, this.settings.templatesPath)
    );
    this.render();
  }

  private get provider(): LLMProvider | null {
    return this.plugin.llmProvider;
  }

  // ─── 状态栏 ───

  private setStatus(text: string, type: StatusType = "running") {
    this.statusText = text;
    this.statusType = type;
    this.applyStatus();
  }

  private clearStatus() {
    this.statusText = "";
    if (this.statusEl) this.statusEl.style.display = "none";
  }

  private applyStatus() {
    if (!this.statusEl) return;
    if (!this.statusText) { this.statusEl.style.display = "none"; return; }
    this.statusEl.textContent = this.statusText;
    this.statusEl.className = "pw-status-bar";
    if (this.statusType === "done") this.statusEl.addClass("pw-status-done");
    if (this.statusType === "error") this.statusEl.addClass("pw-status-error");
    this.statusEl.style.display = "block";
  }

  // ─── 渲染 ───

  private render() {
    if (!this.boardLayout || this.boardLayout.summary.parentElement !== this.contentEl) {
      this.contentEl.addClass("pw-dashboard");
      const summary = this.contentEl.createDiv({ cls: "pw-dashboard-region" });
      const list = this.createSparksBoard(this.contentEl);
      this.wikiPanel?.dispose();
      this.wikiPanel = new WikiPanel(this.contentEl, this.app, this.plugin, semantic => this.doLint(semantic));
      const footer = this.contentEl.createDiv({ cls: "pw-dashboard-region" });
      this.boardLayout = { summary, list, footer };
    }
    const { summary, list, footer } = this.boardLayout;
    // Keep the input attached so refreshes preserve the browser's cursor, undo and IME state.
    summary.empty();
    list.empty();
    footer.empty();

    // 状态栏
    this.statusEl = summary.createDiv({ cls: "pw-status-bar" });
    this.applyStatus();

    // 新手引导
    if (!this.settings.onboardingCompleted) {
      this.renderOnboarding(summary);
    }

    // 统计卡片
    const stats = summary.createDiv({ cls: "pw-stats-row" });
    this.stat(stats, "pw-inbox", this.inboxCount, "Inbox", () => this.openInbox());
    this.stat(stats, "pw-spark", this.sparks.length, "Sparks", () => this.sparkInput?.focus());
    this.stat(stats, "pw-review", this.dueReviews, "待复习", () => this.doReview());
    this.stat(stats, "pw-wiki", this.wikiPages.length, "Wiki", () => this.openWikiFile("index.md"));

    // 快捷操作
    const actions = summary.createDiv({ cls: "pw-quick-actions" });
    this.actionBtn(actions, "pw-ingest", "处理 Inbox", () => this.doIngest());
    this.actionBtn(actions, "pw-cards", "复习卡片", () => this.doReview());
    this.actionBtn(actions, "pw-health", "健康检查", () => this.doLint());
    this.actionBtn(actions, "pw-chart", "周报", () => this.doWeekly());
    this.actionBtn(actions, "pw-format", "整理排版", () => this.doFormat());
    this.actionBtn(actions, "pw-pen", "继续写", () => this.doContinue());

    // 过期提醒
    const staleSparks = this.sparks.filter((s) => isStale(s, this.settings) !== "none");
    if (staleSparks.length > 0) {
      const alertSection = summary.createDiv({ cls: "pw-stale-alert" });
      const alertHeader = alertSection.createDiv({ cls: "pw-stale-alert-header" });
      alertHeader.innerHTML = `${iconHTML("pw-health", 14)} ${staleSparks.length} 个灵感需要处理`;
      for (const spark of staleSparks) {
        const row = alertSection.createDiv({ cls: "pw-stale-item" });
        const stale = isStale(spark, this.settings);
        row.createSpan({ cls: `pw-stale-dot ${stale === "hatch" ? "pw-stale-red" : "pw-stale-orange"}` });
        row.appendText(` ${spark.title || spark.filePath.split("/").pop()} · ${spark.staleDays}天`);
        row.addEventListener("click", () =>
          this.app.workspace.openLinkText(spark.filePath, "", false)
        );
      }
    }

    // ─── Sparks 看板 ───
    this.renderSparkList(list);
    this.refreshWikiPanel();

    // ─── 今日概览（固定底部）───
    void this.renderDailyOverview(footer).catch(() => new Notice("今日任务未能读取，请重新打开看板。"));

    // ─── 每日宣言 ───
    this.renderMotivation(footer);
  }

  // ─── 新手引导 ───

  private renderOnboarding(parent: HTMLElement) {
    const guide = parent.createDiv({ cls: "pw-onboarding" });

    const header = guide.createDiv({ cls: "pw-onboarding-header" });
    header.innerHTML = `${iconHTML("pw-spark", 18)} 欢迎使用 Pensea`;

    const steps = [
      { icon: "pw-format", title: "初始化 Vault", desc: "创建 PARA 目录和模板", done: this.checkVaultInitialized() },
      { icon: "pw-spark", title: "创建第一条灵感", desc: "在下方 Sparks 输入框写下想法，回车创建", done: this.sparks.length > 0 },
      { icon: "pw-cards", title: "配置 LLM（可选）", desc: "设置 → Pensea → 填入 API Key", done: !!this.provider, optional: true },
    ];

    for (const step of steps) {
      const row = guide.createDiv({ cls: `pw-onboarding-step ${step.done ? "pw-step-done" : ""}` });
      row.innerHTML = `
        <span class="pw-step-check">${step.done ? "✅" : "⬜"}</span>
        <span class="pw-step-icon">${iconHTML(step.icon, 16)}</span>
        <span class="pw-step-text">
          <span class="pw-step-title">${step.title}</span>
          <span class="pw-step-desc">${step.desc}</span>
        </span>`;
      if (step.title.includes("初始化") && !step.done) {
        row.addEventListener("click", () => {
          // @ts-ignore
          this.app.commands.executeCommandById("pensea:init-vault");
        });
        row.addClass("pw-step-clickable");
      }
    }

    if (steps.every((step) => step.optional || step.done)) {
      const closeBtn = guide.createEl("button", { cls: "pw-onboarding-close", text: "开始使用 ✓" });
      closeBtn.addEventListener("click", async () => {
        closeBtn.disabled = true;
        try {
          await this.plugin.saveSettings({ onboardingCompleted: true });
        } catch {
          closeBtn.disabled = false;
          new Notice("引导状态保存失败，请重试。");
          return;
        }
        this.render();
      });
    }
  }

  private checkVaultInitialized(): boolean {
    const required = [this.settings.inboxPath, this.settings.projectsPath, this.settings.sparksPath, this.settings.dailyPath];
    return required.every((p) => !!this.app.vault.getAbstractFileByPath(normalizePath(p)));
  }

  // ─── 今日概览（月历卡片）───

  private async renderDailyOverview(parent: HTMLElement) {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth(); // 0-indexed
    const todayDate = now.getDate();
    const todayStr = localDateStr(now);
    const lunar = solarToLunar(year, month + 1, todayDate);

    const section = parent.createDiv({ cls: "pw-daily-section" });

    // ─── 头部：月份 · 年份 | 农历年 ───
    const header = section.createDiv({ cls: "pw-daily-header" });
    const monthNames = ["一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"];
    header.createSpan({ cls: "pw-daily-month", text: `${monthNames[month]} ${year}` });
    header.createSpan({ cls: "pw-daily-lunar", text: `${lunar.ganZhi}${lunar.shengXiao}年` });

    // ─── 今日 ───
    const todayRow = section.createDiv({ cls: "pw-daily-today-row" });
    todayRow.createDiv({ cls: "pw-daily-today-num", text: String(todayDate) });
    const todayInfo = todayRow.createDiv({ cls: "pw-daily-today-info" });
    const weekday = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"][now.getDay()];
    todayInfo.createDiv({ cls: "pw-daily-today-weekday", text: weekday });
    todayInfo.createDiv({ cls: "pw-daily-today-lunar", text: `${lunar.monthStr}${lunar.dayStr}` });

    // ─── 月历网格 ───
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const dailyFiles = new Set<string>();
    const folder = this.app.vault.getAbstractFileByPath(normalizePath(this.settings.dailyPath));
    if (folder && (folder as any).children) {
      for (const c of (folder as any).children) {
        if (c.extension === "md" && c.name.startsWith(`${year}-${String(month + 1).padStart(2, "0")}`)) {
          dailyFiles.add(c.name.replace(".md", ""));
        }
      }
    }

    // 星期头
    const calHeader = section.createDiv({ cls: "pw-cal-header" });
    for (const w of ["日", "一", "二", "三", "四", "五", "六"]) {
      calHeader.createDiv({ cls: "pw-cal-weekday", text: w });
    }

    const grid = section.createDiv({ cls: "pw-cal-grid" });

    // 前置空格
    for (let i = 0; i < firstDay; i++) {
      grid.createDiv({ cls: "pw-cal-cell pw-cal-empty" });
    }

    // 日期格子
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const isToday = d === todayDate;
      const hasNote = dailyFiles.has(ds);

      const cell = grid.createDiv({ cls: "pw-cal-cell" });
      if (isToday) cell.addClass("pw-cal-today");
      if (hasNote) cell.addClass("pw-cal-has-note");

      cell.createDiv({ cls: "pw-cal-num", text: String(d) });
      if (hasNote && !isToday) cell.createDiv({ cls: "pw-cal-dot" });

      cell.addEventListener("click", () => this.createDailyNote(ds));
    }

    // ─── 今日任务 ───
    const dailyPath = normalizePath(`${this.settings.dailyPath}/${todayStr}.md`);
    const dailyFile = this.app.vault.getAbstractFileByPath(dailyPath);

    if (dailyFile && dailyFile instanceof TFile) {
      const content = await this.app.vault.cachedRead(dailyFile);
      const tasks = journalTasks(content);
      if (tasks.length > 0) {
        const done = tasks.filter((t) => t.done).length;

        const taskHeader = section.createDiv({ cls: "pw-daily-task-header" });
        taskHeader.createSpan({ text: "今日任务" });
        const pct = Math.round((done / tasks.length) * 100);
        taskHeader.createSpan({ cls: "pw-daily-task-pct", text: `${done}/${tasks.length}` });

        const progressBar = section.createDiv({ cls: "pw-daily-progress-bar" });
        progressBar.createDiv({ cls: "pw-daily-progress-fill" }).style.width = `${pct}%`;

        const taskList = section.createDiv({ cls: "pw-daily-tasks" });
        const pending = tasks.filter((t) => !t.done).slice(0, 5);
        for (const task of pending) {
          const row = taskList.createDiv({ cls: "pw-daily-task" });
          const checkbox = row.createEl("input", { cls: "pw-daily-task-check", type: "checkbox",
            attr: { "aria-label": "完成任务：" + task.text } });
          const text = row.createEl("button", { cls: "pw-daily-task-text", text: task.text });
          text.addEventListener("click", () => this.openExistingFile(dailyFile));
          checkbox.addEventListener("change", async () => {
            if (!checkbox.checked || checkbox.disabled) return;
            checkbox.disabled = true;
            try {
              await completeDashboardTask(this.app, this.settings, dailyFile, content, task);
            } catch (error) {
              checkbox.checked = false;
              new Notice(error instanceof Error ? error.message : "任务未更新，请重试。");
            } finally {
              checkbox.disabled = false;
              await this.refresh();
            }
          });
        }
        if (pending.length === 0 && done > 0) {
          taskList.createDiv({ cls: "pw-daily-task pw-daily-task-all-done", text: "今日任务已全部完成" });
        }
      }
    }
  }

  private async createDailyNote(ds: string) {
    this.busy = true; // Block kanban refresh during creation
    try {
      await openDailyNote(this.app, this.settings, ds);
    } catch (e) {
      new Notice(`创建日记失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  // ─── Sparks 看板（紧凑列表）───

  private createSparksBoard(parent: HTMLElement): HTMLElement {
    const section = parent.createDiv({ cls: "pw-section" });
    const header = section.createDiv({ cls: "pw-section-header" });
    header.innerHTML = `${iconHTML("pw-spark", 14)} Sparks`;

    // 快速输入
    const inputRow = section.createDiv({ cls: "pw-sparks-input" });
    const input = inputRow.createEl("input", {
      type: "text",
      placeholder: "记一个灵感...",
      cls: "pw-sparks-input-field",
    });
    this.sparkInput = input;
    let saving = false;
    let editCount = 0;
    input.addEventListener("input", () => { editCount++; });
    input.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      const text = input.value;
      if (!text.trim() || saving) return;
      const submittedEdit = editCount;
      saving = true;
      try {
        if (!await this.createSpark(text)) return;
      } catch (error) {
        new Notice(`创建灵感失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      } finally {
        saving = false;
      }
      if (submittedEdit === editCount) input.value = "";
      try {
        await this.refresh();
      } catch {
        new Notice("灵感已保存，请重新打开看板以刷新。");
      }
    });

    const hint = section.createDiv({ cls: "pw-sparks-hint" });
    hint.textContent = "回车创建 · 点击名称打开 · 点 → 流转 · 右键全部选项";

    return section.createDiv({ cls: "pw-sparks-list" });
  }

  private renderSparkList(list: HTMLElement) {
    for (const col of STATUS_COLUMNS) {
      const colSparks = this.sparks.filter((s) => s.status === col.status);
      if (colSparks.length === 0) continue;

      // 分组标签
      const groupLabel = list.createDiv({ cls: `pw-sparks-group pw-group-${col.style}` });
      groupLabel.innerHTML = `${iconHTML(col.symbol, 12)} ${col.label} ${colSparks.length}`;

      for (const spark of colSparks) {
        const row = list.createDiv({ cls: `pw-sparks-row pw-row-${col.style}` });
        const stale = isStale(spark, this.settings);
        if (stale === "hatch") row.addClass("stale-hatch");
        if (stale === "incubate") row.addClass("stale-incubate");

        const name = spark.title || spark.filePath.split("/").pop() || "";
        const meta: string[] = [];
        if (spark.area) meta.push(spark.area);
        if (spark.staleDays > 0) meta.push(`${spark.staleDays}天`);
        const metaStr = meta.length > 0 ? ` · ${meta.join(" ")}` : "";

        const textEl = row.createSpan({ text: `${name}${metaStr}` });
        textEl.addEventListener("click", (e) => {
          e.stopPropagation();
          this.app.workspace.openLinkText(spark.filePath, "", false);
        });

        // 流转按钮
        if (spark.status === "🫧待孵化") {
          // 🫧 → 🔥
          const btn = row.createSpan({ cls: "pw-sparks-next" });
          btn.innerHTML = `${iconHTML("pw-fire", 12)} ${iconHTML("pw-arrow-right", 10)}`;
          btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            await updateSparkStatus(this.app, spark.filePath, "🔥孵化中");
            await this.refresh();
          });
        } else if (spark.status === "🔥孵化中") {
          // 🔥 → ✅
          const btn = row.createSpan({ cls: "pw-sparks-next" });
          btn.innerHTML = `${iconHTML("pw-check", 12)} ${iconHTML("pw-arrow-right", 10)}`;
          btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            await updateSparkStatus(this.app, spark.filePath, "✅准备好");
            await this.refresh();
          });
        } else if (spark.status === "✅准备好") {
          // ✅ → 创建项目
          const btn = row.createSpan({ cls: "pw-sparks-next" });
          btn.innerHTML = `${iconHTML("pw-project", 12)} 立项`;
          btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            await this.promoteSparkToProject(spark);
            await this.refresh();
          });
        } else if (spark.status === "📋已立项" && spark.projectPath) {
          const project = this.app.vault.getAbstractFileByPath(spark.projectPath);
          if (project instanceof TFile) {
            const button = row.createEl("button", { cls: "pw-sparks-project", text: "打开项目",
              attr: { "aria-label": "打开关联项目：" + project.basename, title: project.path } });
            button.addEventListener("click", event => {
              event.stopPropagation();
              void this.openExistingFile(project);
            });
          }
        }

        // 右键菜单（桌面）和长按菜单（移动端）
        const showStatusMenu = (e: MouseEvent | TouchEvent) => {
          const menu = new Menu();
          for (const t of STATUS_COLUMNS) {
            const status = t.status;
            if (status !== "📋已立项" && status !== spark.status) {
              menu.addItem((item) => {
                item.setTitle(`${t.icon} → ${t.label}`);
                item.onClick(async () => {
                  await updateSparkStatus(this.app, spark.filePath, status);
                  await this.refresh();
                });
              });
            }
          }
          if (e instanceof MouseEvent) {
            menu.showAtMouseEvent(e);
          } else {
            const touch = e.changedTouches[0];
            menu.showAtPosition({ x: touch?.clientX ?? 0, y: touch?.clientY ?? 0 });
          }
        };

        row.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          showStatusMenu(e);
        });

        // 移动端长按支持
        let longPressTimer: ReturnType<typeof setTimeout> | null = null;
        let longPressFired = false;

        row.addEventListener("touchstart", (e) => {
          longPressFired = false;
          longPressTimer = setTimeout(() => {
            longPressFired = true;
            showStatusMenu(e as unknown as TouchEvent);
          }, 500);
        }, { passive: true });

        row.addEventListener("touchend", () => {
          if (longPressTimer) clearTimeout(longPressTimer);
        });

        row.addEventListener("touchmove", () => {
          if (longPressTimer) clearTimeout(longPressTimer);
        });
      }
    }
  }

  refreshWikiPanel() {
    this.wikiPanel?.refresh(this.wikiPages);
  }

  private async openExistingFile(file: TFile) {
    if (this.app.vault.getAbstractFileByPath(file.path) !== file) {
      new Notice("这篇笔记已移动或删除，请刷新看板。");
      return;
    }
    try { await this.app.workspace.getLeaf(false).openFile(file); }
    catch { new Notice("打开笔记失败：" + file.path); }
  }

  private async openWikiFile(name: "index.md" | "lint-report.md") {
    const path = normalizePath(this.settings.wikiPath + "/" + name);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.openExistingFile(file);
    else new Notice(name === "index.md" ? "Wiki 索引尚未创建：" + path : "还没有体检报告，请先运行健康检查。");
  }

  private async openInbox() {
    const root = normalizePath(this.settings.inboxPath);
    const folder = this.app.vault.getAbstractFileByPath(root);
    if (!(folder instanceof TFolder)) { new Notice("找不到 Inbox 目录：" + root); return; }
    const files = folder.children.filter((f): f is TFile => f instanceof TFile && f.extension === "md")
      .sort((a, b) => a.stat.ctime - b.stat.ctime || a.path.localeCompare(b.path));
    for (const file of files) {
      const content = await this.app.vault.cachedRead(file);
      if (normalizePath(this.settings.inboxPath) !== root) return;
      if (file.parent === folder && isPendingInboxNote(this.app, file, content)) {
        await this.openExistingFile(file);
        return;
      }
    }
    const workspace = this.app.workspace;
    const explorer = workspace.getLeavesOfType("file-explorer")[0]
      ?? await workspace.ensureSideLeaf?.("file-explorer", "left");
    if (explorer) {
      await workspace.revealLeaf(explorer);
      const view = explorer.view as typeof explorer.view & { revealInFolder?(entry: TFolder): void };
      if (view.revealInFolder) { view.revealInFolder(folder); return; }
    }
    new Notice("Inbox 暂无待处理的笔记。目录：" + folder.path);
  }

  // ─── 每日宣言 ───

  private renderMotivation(parent: HTMLElement) {
    const today = new Date();
    const start = new Date(today.getFullYear(), 0, 0);
    const dayOfYear = Math.floor((today.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
    const { hexagram, quote } = getDailyMotivation(dayOfYear);
    const el = parent.createDiv({ cls: "pw-motivation" });
    el.textContent = `〖${hexagram}卦〗${quote}`;
  }

  // ─── 快捷操作执行 ───

  private async doIngest() {
    if (!this.provider) { promptForAISettings(this.app); return; }
    this.busy = true;
    try {
      this.setStatus("📥 正在扫描 Inbox...");
      await processInbox(this.app, this.settings, this.provider);
      await this.refresh();
      this.setStatus(`✅ Inbox 处理完成，剩余 ${this.inboxCount} 个文件`, "done");
      setTimeout(() => this.clearStatus(), 3000);
    } catch (e: unknown) {
      this.setStatus(`❌ ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`, "error");
    } finally {
      this.busy = false;
    }
  }

  private async doReview() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.setStatus("📚 正在加载复习队列...");
      const srsData = await getSRSData(this.plugin);
      const queue = await buildReviewQueue(this.app, this.settings, srsData);
      if (queue.length === 0) {
        this.setStatus("📚 没有需要复习的卡片", "done");
        setTimeout(() => this.clearStatus(), 2000);
        return;
      }
      this.setStatus(`📚 找到 ${queue.length} 张卡片，已打开复习面板`, "done");
      new ReviewModal(this.app, this.plugin, queue, () => this.refresh()).open();
      setTimeout(() => this.clearStatus(), 3000);
    } catch (e: unknown) {
      this.setStatus(`❌ ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`, "error");
    } finally {
      this.busy = false;
    }
  }

  private async doLint(semantic = false) {
    if (this.busy) return;
    const provider = semantic ? this.provider : null;
    if (semantic && !provider) { promptForAISettings(this.app); return; }
    this.busy = true;
    try {
      this.setStatus("🔍 正在扫描 Wiki 页面...");
      const issues = await lintWiki(this.app, this.settings, provider);
      await this.openWikiFile("lint-report.md");
      this.refreshWikiPanel();
      this.setStatus("健康检查完成 · " + issues.length + " 项问题", "done");
      setTimeout(() => this.clearStatus(), 3000);
    } catch (e: unknown) {
      this.setStatus(`❌ ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`, "error");
    } finally {
      this.busy = false;
    }
  }

  private async doWeekly() {
    this.busy = true;
    try {
      this.setStatus("📊 正在收集本周数据...");
      const stats = await collectWeeklyStats(this.app, this.settings, this.plugin);
      this.setStatus("📊 正在生成周报...");
      const path = await generateWeeklyReport(this.app, this.settings, stats);
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file) await this.app.workspace.getLeaf(false).openFile(file as any);
      this.setStatus("✅ 周报已生成并打开", "done");
      setTimeout(() => this.clearStatus(), 3000);
    } catch (e: unknown) {
      this.setStatus(`❌ ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`, "error");
    } finally {
      this.busy = false;
    }
  }

  private async doFormat() {
    if (!this.provider) { promptForAISettings(this.app); return; }
    const { editor, view } = this.getActiveEditor() ?? {};
    if (!editor || !view) { this.setStatus("❌ 请先打开一个笔记", "error"); return; }
    this.busy = true;
    try {
      this.setStatus("✨ 正在整理排版...");
      const result = await formatNote(this.app, editor, view, this.provider);
      if (result === "unchanged") {
        this.setStatus("✅ 排版未变化，笔记格式已良好", "done");
      } else {
        this.setStatus("✅ 排版整理完成", "done");
      }
      setTimeout(() => this.clearStatus(), 3000);
    } catch (e: unknown) {
      this.setStatus(`❌ ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`, "error");
    } finally {
      this.busy = false;
    }
  }

  private async doContinue() {
    if (!this.provider) { promptForAISettings(this.app); return; }
    const { editor, view } = this.getActiveEditor() ?? {};
    if (!editor || !view) { this.setStatus("❌ 请先打开一个笔记", "error"); return; }
    this.busy = true;
    try {
      this.setStatus("✍️ 正在分析笔记...");
      await continueWriting(this.app, editor, view, this.provider);
      this.setStatus("✅ 写作建议已插入", "done");
      setTimeout(() => this.clearStatus(), 3000);
    } catch (e: unknown) {
      this.setStatus(`❌ ${(e instanceof Error ? e.message : String(e)).substring(0, 80)}`, "error");
    } finally {
      this.busy = false;
    }
  }

  // ─── 灵感升级为项目 ───

  private async promoteSparkToProject(spark: Spark) {
    let project: TFile | undefined;
    try {
      project = await promoteSpark(this.app, this.settings, spark);
    } catch (error) {
      new Notice(`立项失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (project) {
      new Notice(`📋 项目已创建：${project.basename}`);
      await this.app.workspace.getLeaf(false).openFile(project);
    }
  }

  // ─── 快速创建灵感 ───

  private async createSpark(text: string): Promise<boolean> {
    const file = await captureNote(this.app, this.settings, "灵感卡片", text);
    new Notice("🫧 灵感已创建：" + file.basename);
    return true;
  }

  // ─── UI 辅助 ───

  private getActiveEditor(): { editor: any; view: MarkdownView } | null {
    // 1. 先尝试当前激活的 markdown 视图
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file && activeView.editor) {
      return { editor: activeView.editor, view: activeView };
    }
    // 2. 点击侧边栏后 SparksView 激活，markdown 视图不再是 active
    //    从主编辑区（.mod-root）找 markdown 面板
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    const mainLeaf = leaves.find((l) =>
      (l as any).containerEl?.closest(".mod-root")
    ) || leaves.find((l) => !(l as any).isFloating) || leaves[0];
    const view = mainLeaf?.view as MarkdownView;
    if (!view?.file || !view.editor) return null;
    return { editor: view.editor, view };
  }

  private stat(parent: HTMLElement, icon: string, value: number, label: string, action: () => void | Promise<void>) {
    const card = parent.createEl("button", { cls: "pw-stat-card", attr: { "aria-label": label + "，" + value } });
    card.addEventListener("click", async () => {
      try { await action(); } catch { new Notice("暂时无法打开 " + label + "，请重试。"); }
    });
    card.createSpan({ cls: "value" }).innerHTML = `${iconHTML(icon, 18)} ${value}`;
    card.createSpan({ cls: "label", text: label });
  }

  private actionBtn(parent: HTMLElement, icon: string, text: string, onClick: () => Promise<void>) {
    const btn = parent.createEl("button", { cls: "pw-action-btn" });
    btn.innerHTML = `${iconHTML(icon, 13)} ${text}`;
    const original = btn.innerHTML;
    btn.addEventListener("click", async () => {
      if (this.busy) return;
      btn.disabled = true;
      btn.addClass("pw-action-loading");
      try {
        await onClick();
      } finally {
        btn.innerHTML = original;
        btn.disabled = false;
        btn.removeClass("pw-action-loading");
      }
    });
  }
}

// Local date string (avoids UTC timezone shift from toISOString)
function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
