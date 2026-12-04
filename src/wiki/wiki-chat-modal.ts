import { uiAction } from "../utils/ui-action";
import { App, Modal, Notice } from "obsidian";
import type { PenseaPlugin } from "../types";
import type { LLMProvider } from "../llm/provider";
import { pageCurrent } from "./local-search";
import { queryWiki, wikiAnswerText, wikiAnswerParts, WikiTurn } from "./query";

export class WikiChatModal extends Modal {
  private turns: WikiTurn[] = [];
  private session = 0;

  constructor(app: App, private plugin: PenseaPlugin, private provider: LLMProvider,
      private initialQuestion = "") { super(app); }

  onOpen() {
    const session = ++this.session;
    this.turns = [];
    this.contentEl.empty();
    this.contentEl.addClass("pw-wiki-chat");
    this.titleEl.setText("Wiki 问答");
    const messages = this.contentEl.createDiv({ cls: "messages", attr: { "aria-live": "polite" } });
    messages.createDiv({ cls: "message assistant", text: "我是 Pensea 知识库助手。想从 Wiki 查什么？" });
    const row = this.contentEl.createDiv({ cls: "input-row" });
    const input = row.createEl("input", { type: "text", placeholder: "向 Wiki 提问…", attr: { "aria-label": "向 Wiki 提问" } });
    const send = row.createEl("button", { text: "发送", cls: "mod-cta" });

    const submit = async () => {
      const question = input.value.trim();
      if (!question || send.disabled || this.session !== session) return;
      send.disabled = true;
      input.value = "";
      messages.createDiv({ cls: "message user", text: question });
      const reply = messages.createDiv({ cls: "message assistant", text: "正在查找依据…" });
      try {
        const turn = await queryWiki(this.app, this.plugin, this.provider, question, this.turns, { isOpen: () => this.session === session });
        if (this.session !== session) return;
        reply.empty();
        this.showAnswer(reply, turn);
        this.turns.push(turn);
        if (this.turns.length > 3) this.turns.shift();
      } catch (error) {
        if (this.session === session) reply.setText(error instanceof Error ? error.message : "问答未完成，请重试。");
      } finally {
        if (this.session === session) {
          send.disabled = false;
          messages.scrollTop = messages.scrollHeight;
          input.focus();
        }
      }
    };
    send.addEventListener("click", uiAction(submit));
    input.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void submit(); }
    });
    input.focus();
    if (this.initialQuestion) {
      input.value = this.initialQuestion;
      this.initialQuestion = "";
      void submit();
    }
  }

  private showAnswer(container: HTMLElement, turn: WikiTurn) {
    let p = container.createEl("p");
    for (const { text, source } of wikiAnswerParts(turn)) {
      if (source) {
        const link = p.createEl("a", { cls: "internal-link", text: source.page.title,
          href: "#", attr: { "aria-label": "打开来源：" + source.page.path, title: source.page.path } });
        link.addEventListener("click", uiAction(async event => {
          event.preventDefault();
          if (!pageCurrent(this.app, this.plugin.settings, source.page)) {
            new Notice("来源已变化，请重新提问。");
            return;
          }
          try {
            const leaf = this.app.workspace.getLeaf(false);
            await leaf.openFile(source.page.file);
            this.close();
            this.app.workspace.setActiveLeaf(leaf, { focus: true });
          } catch { new Notice("打开来源失败，请重试。"); }
        }));
      } else {
        const lines = text.split("\n");
        lines.forEach((line, index) => {
          if (index) p = container.createEl("p");
          p.appendText(line);
        });
      }
    }
    container.createEl("small", { cls: "setting-item-description", text: turn.method });
    const copy = container.createEl("button", { cls: "mod-muted", text: "复制回答" });
    copy.addEventListener("click", uiAction(async () => {
      if (copy.disabled) return;
      let text: string;
      try { text = wikiAnswerText(this.app, this.plugin.settings, turn); }
      catch (error) { new Notice(error instanceof Error ? error.message : "复制失败，请重试。"); return; }
      const clipboard = copy.ownerDocument.defaultView?.navigator.clipboard;
      if (!clipboard) { new Notice("当前窗口无法使用剪贴板。"); return; }
      copy.disabled = true;
      try {
        await clipboard.writeText(text);
        new Notice("已复制");
      } catch {
        new Notice("复制失败，请检查剪贴板权限后重试。");
      } finally {
        copy.disabled = false;
      }
    }));
  }

  onClose() {
    ++this.session;
    this.turns = [];
    this.contentEl.empty();
  }
}
