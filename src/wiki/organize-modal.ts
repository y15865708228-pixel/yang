import { App, Modal, Notice } from "obsidian";
import type { PenseaPlugin } from "../types";
import { uiAction } from "../utils/ui-action";
import { previewWikiOrganization, type WikiOrganizationPlan } from "./organize";
import { latestOrganizationBackup, restoreOrganizationBackup, saveOrganizationBackup } from "./organize-backup";
import { applyWikiEdits } from "./wiki-changes";

export function confirmWikiSummary(app: App, previous: string, proposed: string): Promise<boolean> {
  return new Promise(resolve => {
    class SummaryChoice extends Modal {
      onOpen() {
        this.titleEl.setText("更新这篇 Wiki 的摘要？");
        this.contentEl.createEl("h3", { text: "现有摘要" });
        this.contentEl.createEl("pre", { cls: "pw-wiki-preview-text", text: previous });
        this.contentEl.createEl("h3", { text: "建议摘要" });
        this.contentEl.createEl("pre", { cls: "pw-wiki-preview-text", text: proposed });
        const actions = this.contentEl.createDiv({ cls: "modal-button-container" });
        actions.createEl("button", { text: "保留原文" }).onclick = () => this.close();
        actions.createEl("button", { text: "应用新摘要", cls: "mod-cta" }).onclick = () => { resolve(true); this.close(); };
      }
      onClose() { resolve(false); this.contentEl.empty(); }
    }
    new SummaryChoice(app).open();
  });
}

export class WikiOrganizeModal extends Modal {
  private revision = 0;
  private applying = false;
  constructor(app: App, private plugin: PenseaPlugin) { super(app); }

  onOpen() {
    this.titleEl.setText("整理 Wiki 目录与关联");
    void this.preview(false);
  }

  private async preview(useAI: boolean) {
    const revision = ++this.revision;
    const root = this.contentEl;
    root.empty();
    const status = root.createDiv({ attr: { "aria-live": "polite" }, text: "正在核对目录、来源与相关页面…" });
    try {
      const provider = useAI ? this.plugin.llmProvider : null;
      if (useAI && !provider) throw new Error("请先配置 Chat。");
      const checkPreview = () => {
        if (revision !== this.revision) throw new Error("整理预览已关闭");
      };
      const plan = await previewWikiOrganization(this.app, this.plugin.settings, provider, undefined, checkPreview);
      if (revision !== this.revision) return;
      status.setText(plan.edits.length
        ? "将更新 " + plan.edits.length + " 个文件，目录共 " + plan.categories + " 类。"
        : "目录与关联已是最新，无需写入。");
      root.createEl("p", { text: "新增双向关联 " + plan.relations + " 对 · 修复旧来源 " + plan.restoredSources + " 项 · 补齐来源链 " + (plan.repairedSources - plan.restoredSources) + " 项 · 待核对来源 " + plan.unresolvedSources + " 项" });
      if (plan.edits.length) {
        root.createEl("p", { text: "应用前会在插件数据中保存恢复快照，仅保留最近一次。同步插件设置时，快照也可能同步。" });
      }
      if (plan.details.length) {
        const detail = root.createEl("details", { cls: "pw-wiki-preview-details" });
        detail.createEl("summary", { text: "查看改动与依据" });
        const list = detail.createEl("ul");
        for (const line of plan.details) list.createEl("li", { text: line });
      }
      const buttons = root.createDiv({ cls: "modal-button-container" });
      if (!useAI && this.plugin.llmProvider) {
        const ai = buttons.createEl("button", { text: "用 AI 复核关联", attr: { title: "向当前 Chat 服务提交候选标题、分类和短摘录" } });
        ai.onclick = uiAction(() => this.preview(true));
      }
      const apply = buttons.createEl("button", { cls: "mod-cta", text: "应用整理" });
      apply.disabled = !plan.edits.length;
      apply.onclick = uiAction(() => this.apply(plan, revision));
      const snapshot = await latestOrganizationBackup(this.app, this.plugin).catch((error: unknown) => {
        if (revision === this.revision) root.createEl("p", { text: "读取上次恢复记录失败：" + (error instanceof Error ? error.message : String(error)) });
        return null;
      });
      if (snapshot && revision === this.revision) {
        const restore = root.createEl("details", { cls: "pw-wiki-preview-details" });
        restore.createEl("summary", { text: "恢复上次整理" });
        restore.createEl("p", { text: new Date(snapshot.time).toLocaleString() + " · " + snapshot.entries.length + " 个文件" });
        restore.createEl("button", { text: "恢复本次备份" }).onclick = uiAction(async () => {
          if (this.applying || revision !== this.revision) return;
          this.applying = true;
          try {
            const count = await restoreOrganizationBackup(this.app, snapshot);
            new Notice("已恢复 " + count + " 个文件。");
            this.close();
          } finally { this.applying = false; }
        });
      }
    } catch (error) {
      if (revision === this.revision) status.setText("预览提示：" + (error instanceof Error ? error.message : String(error)));
    }
  }

  private async apply(plan: WikiOrganizationPlan, revision: number) {
    if (this.applying || revision !== this.revision || !plan.edits.length) return;
    this.applying = true;
    const assertCurrent = () => {
      if (revision !== this.revision || this.plugin.settings.wikiPath !== plan.wikiPath) throw new Error("预览已关闭或 Wiki 目录已改变。");
      plan.assertCurrent();
    };
    try {
      await applyWikiEdits(this.app, plan.edits, assertCurrent,
        () => saveOrganizationBackup(this.app, this.plugin, plan.edits));
      if (this.revision === revision) {
        ++this.revision;
        this.contentEl.empty();
        this.contentEl.createEl("p", { text: "已整理 " + plan.edits.length + " 个文件。" });
        this.contentEl.createEl("p", { cls: "pw-wiki-preview-text", text: "已保存恢复快照。需要撤回时，请重新打开「整理」并选择「恢复上次整理」。" });
        this.contentEl.createEl("button", { text: "完成", cls: "mod-cta" }).onclick = () => this.close();
      }
    } finally { this.applying = false; }
  }

  onClose() { ++this.revision; this.contentEl.empty(); }
}
