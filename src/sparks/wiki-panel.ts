import { uiAction } from "../utils/ui-action";
import { App, Notice, TFile, normalizePath } from "obsidian";
import type { PenseaPlugin } from "../types";
import { reportIssueCount } from "../wiki/health-report";
import { isSearchablePage, searchLocalWiki } from "../wiki/local-search";
import { WikiOrganizeModal } from "../wiki/organize-modal";
import { WikiChatModal } from "../wiki/wiki-chat-modal";

/** Keep the editable DOM node alive across dashboard refreshes, including IME composition. */
export class WikiPanel {
  private input: HTMLInputElement;
  private clear: HTMLButtonElement;
  private results: HTMLElement;
  private recent: HTMLElement;
  private issues: HTMLElement;
  private reportRevision = 0;
  private revision = 0;
  private scope = "";
  private disposed = false;

  constructor(parent: HTMLElement, private app: App, private plugin: PenseaPlugin) {
    const panel = parent.createEl("section", { cls: "pw-wiki-panel", attr: { "aria-label": "Wiki 知识库" } });
    const header = panel.createDiv({ cls: "pw-wiki-header" });
    header.createEl("h3", { cls: "pw-wiki-heading", text: "Wiki 知识库" });
    const actions = header.createDiv({ cls: "pw-wiki-header-actions" });
    actions.createEl("button", { cls: "pw-wiki-index", text: "整理", attr: { "aria-label": "整理 Wiki 目录与关联" } })
      .addEventListener("click", () => new WikiOrganizeModal(this.app, this.plugin).open());
    actions.createEl("button", { cls: "pw-wiki-index", text: "索引", attr: { "aria-label": "打开 Wiki 索引" } })
      .addEventListener("click", uiAction(() => this.openIndex()));
    const row = panel.createDiv({ cls: "pw-wiki-search-row" });
    this.input = row.createEl("input", { cls: "pw-wiki-input", type: "text",
      placeholder: "向 Wiki 提问或搜索…", attr: { "aria-label": "向 Wiki 提问或搜索", enterkeyhint: "search" } });
    this.clear = row.createEl("button", { cls: "pw-wiki-clear", text: "清空", attr: { "aria-label": "清空 Wiki 搜索" } });
    this.clear.hidden = true;
    this.results = panel.createDiv({ cls: "pw-wiki-results", attr: { "aria-live": "polite" } });
    this.results.hidden = true;
    this.recent = panel.createDiv({ cls: "pw-wiki-recent" });
    this.issues = panel.createDiv({ cls: "pw-wiki-issues-row" });
    this.issues.hidden = true;
    this.input.addEventListener("input", () => this.resetResults());
    this.clear.addEventListener("click", () => {
      this.input.value = "";
      this.resetResults();
      this.input.focus();
    });
    this.input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing || event.repeat) return;
      event.preventDefault();
      void this.submit();
    });
  }

  private systemFile(name: string) {
    const folder = this.plugin.settings.wikiPath;
    if (!folder?.trim()) return null;
    const file = this.app.vault.getAbstractFileByPath(normalizePath(folder + "/" + name));
    return file instanceof TFile ? file : null;
  }

  private async openIndex() {
    const index = this.systemFile("index.md");
    if (!index) { new Notice("这个 Wiki 目录还没有索引页。"); return; }
    try { await this.app.workspace.getLeaf(false).openFile(index); }
    catch { new Notice("无法打开 Wiki 索引，请重试。"); }
  }

  private resetResults() {
    this.revision++;
    this.results.empty();
    this.results.hidden = true;
    this.clear.hidden = !this.input.value;
  }

  private async submit() {
    const question = this.input.value.trim();
    if (!question || this.disposed) return;
    this.resetResults();
    const provider = this.plugin.llmProvider;
    if (provider) {
      new WikiChatModal(this.app, this.plugin, provider, question).open();
      this.input.value = "";
      this.clear.hidden = true;
      return;
    }

    const revision = this.revision;
    this.results.hidden = false;
    this.results.setText("正在搜索…");
    try {
      const search = await searchLocalWiki(this.app, this.plugin.settings, question);
      if (this.revision !== revision) return;
      this.results.empty();
      const paths = search.paths.slice(0, 5);
      if (!paths.length) this.results.setText("没有找到匹配的 Wiki 页面。");
      for (const path of paths) {
        const page = search.pages.get(path)!;
        this.pageLink(this.results, page.file, page.title);
      }
    } catch (error) {
      if (this.revision === revision) this.results.setText(error instanceof Error ? error.message : "Wiki 搜索未完成，请重试。");
    }
  }

  private pageLink(parent: HTMLElement, file: TFile, label: string) {
    const path = file.path;
    const link = parent.createEl("a", { cls: "pw-wiki-link", text: label, href: "#", attr: { title: path } });
    link.addEventListener("click", uiAction(async event => {
      event.preventDefault();
      if (!isSearchablePage(path, this.plugin.settings) || file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file) {
        new Notice("这篇笔记已移动或删除，请重新选择。");
        return;
      }
      try { await this.app.workspace.getLeaf(false).openFile(file); }
      catch { new Notice("无法打开 Wiki 笔记，请重试。"); }
    }));
  }

  refresh(pages: readonly TFile[]) {
    if (this.disposed) return;
    const settings = this.plugin.settings;
    const scope = JSON.stringify([settings.wikiPath, settings.templatesPath]);
    if (scope !== this.scope) {
      this.scope = scope;
      this.resetResults();
    }
    void this.refreshIssues();
    this.recent.empty();
    this.recent.hidden = !pages.length;
    if (!pages.length) return;
    this.recent.createSpan({ text: "最近更新" });
    const latest = [...pages].sort((a, b) => b.stat.mtime - a.stat.mtime || a.path.localeCompare(b.path)).slice(0, 3);
    for (const file of latest) this.pageLink(this.recent, file, file.basename);
  }

  private async refreshIssues() {
    const revision = ++this.reportRevision;
    this.issues.empty();
    this.issues.hidden = true;
    const report = this.systemFile("lint-report.md");
    if (!report) return;
    let count: number;
    try {
      count = reportIssueCount(await this.app.vault.cachedRead(report));
    } catch { return; } // An unreadable report cannot establish an outstanding issue.
    if (revision !== this.reportRevision || this.disposed || this.systemFile("lint-report.md") !== report ||
        !Number.isSafeInteger(count) || count <= 0) return;
    this.issues.hidden = false;
    const button = this.issues.createEl("button", { cls: "pw-wiki-issues", text: "上次体检有 " + count + " 项问题" });
    button.addEventListener("click", uiAction(async () => {
      if (revision !== this.reportRevision || this.disposed || this.systemFile("lint-report.md") !== report) return;
      try { await this.app.workspace.getLeaf(false).openFile(report); }
      catch { new Notice("无法打开体检报告，请重试。"); }
    }));
  }

  dispose() {
    this.disposed = true;
    this.revision++;
  }
}
