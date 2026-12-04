import { App, Modal, Notice } from "obsidian";
import type { ReviewCard, PenseaPlugin } from "../types";
import { applyReview } from "./review-scheduler";
import { previewInterval, formatInterval } from "./sm2";

export class ReviewModal extends Modal {
  private cards: ReviewCard[];
  private currentIdx = 0;
  private plugin: PenseaPlugin;
  private onComplete: () => void;

  constructor(
    app: App,
    plugin: PenseaPlugin,
    cards: ReviewCard[],
    onComplete: () => void
  ) {
    super(app);
    this.plugin = plugin;
    this.cards = cards;
    this.onComplete = onComplete;
  }

  onOpen() {
    this.showCard();
  }

  private showCard() {
    if (this.currentIdx >= this.cards.length) {
      this.showComplete();
      return;
    }

    const card = this.cards[this.currentIdx];
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pw-review-modal");

    // 进度
    const progress = contentEl.createDiv({ cls: "pw-review-progress" });
    progress.style.cssText = "text-align:center;color:var(--text-muted);font-size:0.85em;margin-bottom:12px;";
    progress.textContent = `${this.currentIdx + 1} / ${this.cards.length}`;

    // 标题
    const heading = contentEl.createDiv({ cls: "pw-review-heading" });
    heading.createEl("h3", { text: card.title });
    const sourceButton = heading.createEl("button", { text: "打开原笔记", cls: "pw-review-source" });
    sourceButton.addEventListener("click", async () => {
      if (this.app.vault.getAbstractFileByPath(card.file.path) !== card.file) {
        new Notice("原笔记已移除，请重新打开复习队列。");
        return;
      }
      try {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(card.file);
        this.close();
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
      } catch { new Notice("打开原笔记失败，请重试。"); }
    });
    const stageEl = contentEl.createEl("span", {
      cls: "pw-review-stage",
      text: `复习方式 · ${card.stage}`,
    });
    stageEl.style.cssText = "color:var(--text-muted);font-size:0.85em;margin-bottom:16px;display:block;";

    const study = contentEl.createDiv();
    if (card.cardType === "flashcard") {
      // ─── 闪卡模式：先看正面，翻转看背面 ───
      const front = study.createDiv({ cls: "card-front" });
      front.style.cssText = "padding:16px;background:var(--background-secondary);border-radius:8px;margin-bottom:16px;white-space:pre-wrap;";
      front.textContent = card.frontContent;

      const revealBtn = study.createEl("button", { text: "显示答案", cls: "mod-cta" });
      revealBtn.style.cssText = "display:block;margin:0 auto 16px;";
      revealBtn.addEventListener("click", () => {
        revealBtn.remove();
        // 显示背面
        const back = study.createDiv({ cls: "card-back" });
        back.style.cssText = "padding:16px;background:var(--background-primary-alt);border-radius:8px;margin-bottom:16px;border-top:2px solid var(--interactive-accent);white-space:pre-wrap;";
        back.textContent = card.backContent || "";
        // 显示评分按钮
        this.showRatingButtons(study, card);
      });
    } else {
      const showNote = () => {
        study.empty();
        study.createDiv({ cls: "card-front", text: card.frontContent || "（无内容）" });
        this.showRatingButtons(study, card);
      };
      if (card.stage === "费曼") {
        study.createEl("p", { cls: "pw-review-prompt", text: "先试着用自己的话讲一遍" });
        study.createEl("button", { text: "展开原文核对", cls: "mod-cta" }).addEventListener("click", showNote);
      } else {
        showNote();
      }
    }

    // 跳过按钮
    const skipBtn = contentEl.createEl("button", { text: "跳过", cls: "mod-muted" });
    skipBtn.style.cssText = "display:block;margin:12px auto 0;";
    skipBtn.addEventListener("click", () => {
      this.currentIdx++;
      this.showCard();
    });
  }

  private showRatingButtons(contentEl: HTMLElement, card: ReviewCard) {
    const btnRow = contentEl.createDiv({ cls: "rating-buttons" });
    const isFirst = card.reviewData.repetitions === 0;

    const ratings: { label: string; cls: string; value: number; firstHint: string }[] = [
      { label: "忘了", cls: "again", value: 1, firstHint: "重头再来" },
      { label: "模糊", cls: "hard", value: 2, firstHint: "重头再来" },
      { label: "记得", cls: "good", value: 3, firstHint: "→ 6天后再见" },
      { label: "轻松", cls: "easy", value: 4, firstHint: "→ 间隔更长" },
    ];

    for (const r of ratings) {
      const btn = btnRow.createEl("button", { cls: `rating-btn ${r.cls}` });
      btn.createDiv({ cls: "rating-label", text: r.label });
      if (isFirst) {
        btn.createDiv({ cls: "rating-hint", text: r.firstHint });
      } else {
        const days = previewInterval(card.reviewData, r.value as any);
        btn.createDiv({ cls: "rating-hint", text: formatInterval(days) });
      }
      btn.addEventListener("click", async () => {
        const filePath = card.file.path;
        const cardId = filePath + card.cardId.slice(card.filePath.length);
        await applyReview(this.plugin, cardId, filePath, r.value);
        this.currentIdx++;
        this.showCard();
      });
    }
  }

  private showComplete() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "复习完成！" });
    contentEl.createEl("p", { text: `本轮共复习 ${this.cards.length} 张卡片。` });
    const closeBtn = contentEl.createEl("button", { text: "关闭", cls: "mod-cta" });
    closeBtn.addEventListener("click", () => {
      this.close();
      this.onComplete();
    });
  }
}
