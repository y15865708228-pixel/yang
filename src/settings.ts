import { App, Modal, Notice, PluginSettingTab, Setting, TextComponent, requireApiVersion } from "obsidian";
import type { SettingDefinitionItem } from "obsidian";
import type PenseaPlugin from "./main";
import { DEFAULT_SETTINGS } from "./types";
import type { PenseaSettings } from "./types";
import { createChatProvider, createEmbeddingProvider, detectProvider } from "./llm/provider";
import { chatPresets, embeddingPresets, matchesPreset } from "./llm/presets";
import { sameCredentialScope } from "./llm/transport";
import { defaultTemplateNames, optionalTemplateNames } from "./init/template-catalog";
import { inspectTemplate } from "./init/templates";
import type { TemplateStatus } from "./init/templates";
import { installSelectedTemplate } from "./init/scaffolder";

type AISection = "chat" | "embedding";
type Field = { name: string; desc?: string; render: (row: Setting) => void };
type Group = { type: "group"; heading: string; items: Field[] };
type Page = { type: "page"; name: string; items: (Group | Field)[] };
const advancedTitle = "Chat 模型与 API 地址";
const vectorTitle = "语义向量检索（Embedding，可选）";
const tabs = new WeakMap<App, PenseaSettingTab>();

export function openPenseaSettings(app: App, section: AISection = "chat"): void {
  const manager = (app as App & { setting: { open(): void; openTabById(id: string): void } }).setting;
  manager.open();
  manager.openTabById("pensea");
  tabs.get(app)?.focusSection(section);
}

export function promptForAISettings(app: App, section: AISection = "chat"): void {
  const fragment = createFragment();
  fragment.appendText(section === "chat"
    ? "这项功能需要 Chat 模型。请配置服务密钥，或选择已启动的本地模型。 "
    : "这项功能需要向量模型。你也可以继续使用内置中文检索。 ");
  const button = fragment.createEl("button", { text: section === "chat" ? "打开 Chat 设置" : "打开 Embedding 设置" });
  const notice = new Notice(fragment, 15000);
  button.onclick = () => { notice.hide(); openPenseaSettings(app, section); };
}

export class PenseaSettingTab extends PluginSettingTab {
  private vectorOpen = false;
  private directVector = false;
  private advancedOpen = false;
  private chatField?: HTMLSelectElement;
  private embeddingField?: HTMLSelectElement;
  private embeddingDetails?: HTMLDetailsElement;

  constructor(app: App, private plugin: PenseaPlugin) {
    super(app, plugin);
    tabs.set(app, this);
  }

  focusSection(section: AISection): void {
    if (section === "embedding") {
      this.vectorOpen = true;
      if (this.embeddingDetails) this.embeddingDetails.open = true;
      else {
        this.directVector = true;
        this.refreshSettings();
      }
    }
    const field = section === "embedding" ? this.embeddingField : this.chatField;
    field?.focus();
    field?.scrollIntoView({ block: "nearest" });
  }

  hide(): void {
    this.directVector = false;
    this.embeddingDetails = undefined;
    this.chatField = undefined;
    this.embeddingField = undefined;
  }

  private refreshSettings(): void {
    if (requireApiVersion("1.13.0")) this.update();
    else this.renderLegacySettings();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return this.settingsLayout().flatMap((item): SettingDefinitionItem[] => {
      // When opened from a missing-key notice, put the requested fields directly on screen.
      if (item.type === "page" && item.name === vectorTitle && this.directVector) return item.items;
      if (item.type === "page" && item.name === advancedTitle && this.needsAdvancedFields()) return item.items;
      return [item];
    });
  }

  private needsAdvancedFields(): boolean {
    const config = this.plugin.settings.llm;
    return this.advancedOpen || !config.model || config.baseURL.includes("{") ||
      !chatPresets.some(preset => matchesPreset(preset, config.baseURL));
  }

  // Earlier app versions render the same fields with native details/summary disclosures.
  display(): void {
    this.renderLegacySettings();
  }

  private renderLegacySettings(): void {
    const { containerEl } = this;
    containerEl.empty();
    const render = (container: HTMLElement, item: Group | Page | Field): void => {
      if (!("type" in item)) {
        const row = new Setting(container).setName(item.name);
        if (item.desc) row.setDesc(item.desc);
        item.render(row);
        return;
      }
      if (item.type === "group") {
        new Setting(container).setName(item.heading).setHeading();
        item.items.forEach(field => render(container, field));
        return;
      }
      const details = container.createEl("details");
      details.createEl("summary", { text: item.name });
      if (item.name === vectorTitle) {
        this.embeddingDetails = details;
        details.open = this.vectorOpen;
        details.ontoggle = () => { if (details.isConnected) this.vectorOpen = details.open; };
      } else if (item.name === advancedTitle) {
        details.open = this.needsAdvancedFields();
        details.ontoggle = () => { if (details.isConnected) this.advancedOpen = details.open; };
      }
      item.items.forEach(child => render(details, child));
    };
    this.settingsLayout().forEach(item => render(containerEl, item));
  }

  private settingsLayout(): (Group | Page)[] {
    const chat: Field[] = [], advanced: Field[] = [], vector: Field[] = [], vault: Field[] = [];
    const sparks: Field[] = [], review: Field[] = [], reset: Field[] = [];
    const config = this.plugin.settings.llm;
    const save = () => this.plugin.saveSettings();
    let chatKey: TextComponent | undefined, vectorKey: TextComponent | undefined;
    const setChatAddress = (address: string) => {
      if (config.baseURL !== address && !sameCredentialScope(config.baseURL, address)) {
        // Pin inherited vector addresses before repointing Chat to a different service.
        if (config.embeddingModel || config.embeddingApiKey) {
          const previous = config.embeddingBaseURL || config.baseURL;
          if (!config.embeddingBaseURL) {
            config.embeddingBaseURL = previous;
            config.embeddingProtocol ??= config.provider === "gemini" ? "gemini" : "openai-compat";
          }
          if (!config.embeddingApiKey && sameCredentialScope(config.baseURL, previous)) {
            config.embeddingApiKey = config.apiKey;
          }
          vectorKey?.setValue(config.embeddingApiKey ?? "");
        }
        config.apiKey = "";
        chatKey?.setValue("");
      }
      config.baseURL = address;
    };
    const setVectorAddress = (address: string) => {
      const previous = config.embeddingBaseURL || config.baseURL;
      if (previous !== address && !sameCredentialScope(previous, address)) {
        config.embeddingApiKey = "";
        vectorKey?.setValue("");
      }
      config.embeddingBaseURL = address;
    };

    const chatPreset = chatPresets.find(p => matchesPreset(p, config.baseURL));
    const changedModel = !!chatPreset?.model && chatPreset.model !== config.model;
    chat.push({ name: "Chat 服务", render: row => { row.addDropdown(dd => {
      for (const p of chatPresets) dd.addOption(p.id, p.label);
      dd.addOption("custom", "自定义兼容服务").setValue(chatPreset?.id ?? "custom");
      this.chatField = dd.selectEl;
      dd.onChange(async id => {
        const preset = chatPresets.find(p => p.id === id);
        const address = preset ? (matchesPreset(preset, config.embeddingBaseURL || "") && preset.id === "ali"
          ? config.embeddingBaseURL! : preset.base) : "";
        setChatAddress(address);
        config.provider = preset?.protocol ?? "openai-compat";
        config.model = preset?.model ?? "";
        this.advancedOpen = !preset || preset.id === "ali" || !config.model;
        await save();
        this.refreshSettings();
      });
    }); } });

    chat.push({ name: "Chat API Key", desc: "本机运行的模型可留空。", render: row => { row.addText(text => {
      chatKey = text;
      text.inputEl.type = "password";
      text.setValue(config.apiKey).onChange(async value => { config.apiKey = value.trim(); await save(); });
    }); } });
    advanced.push({ name: "Chat API 地址", desc: chatPreset?.id === "ali"
      ? "将 {WorkspaceId} 替换为北京地域业务空间 ID。" : "填写服务的 Base URL。", render: row => { row.addText(text =>
      text.setValue(config.baseURL).onChange(async value => {
        const address = value.trim();
        const moved = !sameCredentialScope(config.baseURL, address);
        setChatAddress(address);
        if (moved) config.provider = detectProvider(address);
        await save();
      })); } });
    advanced.push({ name: "Chat 模型 ID", render: row => { row.addText(text =>
      text.setValue(config.model).onChange(async value => { config.model = value.trim(); await save(); })); } });
    if (changedModel) {
      advanced.push({ name: "服务当前预设", desc: chatPreset.model, render: row => { row.addButton(btn =>
        btn.setButtonText("使用这个模型").onClick(async () => {
          config.model = chatPreset.model;
          await save();
          this.refreshSettings();
        })); } });
    }
    advanced.push({ name: "温度", desc: "支持自定义采样的模型使用此设置。", render: row => { row.addSlider(slider =>
      slider.setLimits(0, 1, 0.1).setValue(config.temperature ?? 0.3).onChange(async value => {
        config.temperature = value;
        await save();
      })); } });
    chat.push({ name: "Chat 连接", render: row => { row.addButton(button => button.setButtonText("测试 Chat").onClick(async () => {
      const provider = createChatProvider(config);
      if (!provider) { new Notice("请检查 Chat 模型、API 地址与密钥。本机服务可免 Key。"); return; }
      button.setDisabled(true);
      try {
        await provider.chat([{ role: "user", content: "请仅回复 OK。" }]);
        new Notice("Chat 连接成功。");
      } catch (error) { new Notice(String(error)); } finally { button.setDisabled(false); }
    })); } });

    const enabled = config.embeddingEnabled ?? Boolean(config.embeddingModel);
    const vectorAddress = config.embeddingBaseURL || config.baseURL;
    const vectorPreset = embeddingPresets.find(p => matchesPreset(p, vectorAddress) && p.model === config.embeddingModel);
    vector.push({ name: "检索方式", render: row => { row.addDropdown(dd => {
      dd.addOption("off", "不启用（使用内置中文全文与双链检索 — 推荐）");
      for (const p of embeddingPresets) dd.addOption(p.id, p.label);
      dd.addOption("custom", "自定义兼容服务");
      dd.setValue(enabled ? vectorPreset?.id ?? "custom" : "off");
      this.embeddingField = dd.selectEl;
      dd.onChange(async id => {
        this.vectorOpen = true;
        config.embeddingEnabled = id !== "off";
        const preset = embeddingPresets.find(p => p.id === id);
        if (preset) {
          const address = preset.id === "ali" && matchesPreset(preset, config.baseURL) ? config.baseURL : preset.base;
          setVectorAddress(address);
          config.embeddingModel = preset.model;
          config.embeddingProtocol = preset.protocol === "gemini" ? "gemini" : "openai-compat";
        } else if (id === "custom" && vectorPreset) {
          // Reuse the editable provider address; the selected model is supplied by the user.
          config.embeddingModel = "";
          config.embeddingProtocol = "openai-compat";
        }
        await save();
        this.refreshSettings();
      });
    }); } });
    if (enabled) {
      vector.push({ name: "Embedding API 地址", desc: vectorPreset?.id === "ali"
        ? "将 {WorkspaceId} 替换为实际业务空间 ID。" : "历史配置沿用已有地址。留空时使用 Chat 地址。", render: row => { row.addText(text =>
        text.setValue(config.embeddingBaseURL ?? "").onChange(async value => {
          setVectorAddress(value.trim());
          config.embeddingProtocol = detectProvider(config.embeddingBaseURL || config.baseURL) === "gemini"
            ? "gemini" : "openai-compat";
          await save();
        })); } });
      vector.push({ name: "Embedding 模型 ID", render: row => { row.addText(text =>
        text.setValue(config.embeddingModel ?? "").onChange(async value => { config.embeddingModel = value.trim(); await save(); })); } });
      vector.push({ name: "Embedding API Key", desc: "同一服务可沿用 Chat 密钥，本机服务可留空。", render: row => { row.addText(text => {
        vectorKey = text;
        text.inputEl.type = "password";
        text.setValue(config.embeddingApiKey ?? "").onChange(async value => { config.embeddingApiKey = value.trim(); await save(); });
      }); } });
      vector.push({ name: "Embedding 连接", render: row => { row.addButton(button => button.setButtonText("测试 Embedding").onClick(async () => {
        const provider = createEmbeddingProvider(config);
        if (!provider) { new Notice("请检查 Embedding 模型、API 地址与密钥。本机服务可免 Key。"); return; }
        button.setDisabled(true);
        try {
          const docs = await provider.embed(["苹果是一种水果。", "修理自行车需要扳手。"], "document");
          const [query] = await provider.embed(["哪种水果？"], "query");
          if (docs.length !== 2 || !query || docs.some(v => v.length !== query.length)) {
            throw new Error("文档和查询向量的数量或维度不匹配。");
          }
          new Notice("Embedding 连接成功（" + query.length + " 维）。");
        } catch (error) { new Notice(String(error)); } finally { button.setDisabled(false); }
      })); } });
    }

    const pathSettings: { key: keyof PenseaSettings; label: string }[] = [
      { key: "inboxPath", label: "Inbox 路径" },
      { key: "projectsPath", label: "Projects 路径" },
      { key: "areasPath", label: "Areas 路径" },
      { key: "resourcesPath", label: "Resources 路径" },
      { key: "archivePath", label: "Archive 路径" },
      { key: "sparksPath", label: "Sparks 路径" },
      { key: "dailyPath", label: "日记目录" },
      { key: "templatesPath", label: "模板目录" },
      { key: "wikiPath", label: "LLM Wiki 路径" },
    ];

    for (const ps of pathSettings) {
      vault.push({ name: ps.label, render: row => { row.addText((text) =>
          text
            .setValue(this.plugin.settings[ps.key] as string)
            .onChange(async (value) => {
              (this.plugin.settings[ps.key] as string) = value;
              await this.plugin.saveSettings();
            })
        ); } });
    }

    vault.push({ name: "模板管理", desc: "查看默认模板的升级状态，或按需安装人物、习惯、清单和通用笔记模板。", render: row => { row.addButton(button => button.setButtonText("查看模板").onClick(() => this.showTemplates())); } });

    // ─── Sparks ───

    sparks.push({ name: "🫧 过期天数", desc: "超过此天数未处理则标红", render: row => { row.addText((text) =>
        text
          .setValue(String(this.plugin.settings.staleThresholdHatch))
          .onChange(async (value) => {
            this.plugin.settings.staleThresholdHatch = Number(value) || 3;
            await this.plugin.saveSettings();
          })
      ); } });

    sparks.push({ name: "🔥 过期天数", desc: "超过此天数未推进则标橙", render: row => { row.addText((text) =>
        text
          .setValue(String(this.plugin.settings.staleThresholdIncubate))
          .onChange(async (value) => {
            this.plugin.settings.staleThresholdIncubate = Number(value) || 7;
            await this.plugin.saveSettings();
          })
      ); } });

    // ─── 间隔重复 ───

    review.push({ name: "默认难度因子", desc: "SM-2 初始 ease factor（建议 2.5）", render: row => { row.addText((text) =>
        text
          .setValue(String(this.plugin.settings.defaultEaseFactor))
          .onChange(async (value) => {
            this.plugin.settings.defaultEaseFactor = Number(value) || 2.5;
            await this.plugin.saveSettings();
          })
      ); } });

    // ─── 重置 ───

    reset.push({ name: "恢复默认设置", render: row => { row.addButton((btn) =>
        btn.setButtonText("重置").onClick(async () => {
          Object.assign(this.plugin.settings, DEFAULT_SETTINGS, { llm: { ...DEFAULT_SETTINGS.llm } });
          await this.plugin.saveSettings();
          this.refreshSettings();
        })
      ); } });
    return [
      { type: "group", heading: "聊天模型", items: chat },
      { type: "page", name: advancedTitle, items: advanced },
      { type: "page", name: vectorTitle, items: vector },
      { type: "page", name: "笔记库、模板与复习设置", items: [
        { type: "group", heading: "Vault 路径配置", items: vault },
        { type: "group", heading: "Sparks 灵感池", items: sparks },
        { type: "group", heading: "间隔重复", items: review },
        { type: "group", heading: "重置", items: reset },
      ] },
    ];
  }

  private showTemplates(): void {
    const modal = new Modal(this.app);
    const descriptions: Record<TemplateStatus, string> = {
      missing: "目录中缺少这份模板，可以单独安装。",
      current: "已安装当前原稿。",
      historical: "与旧版原稿全文匹配，可以升级。",
      custom: "保留自定义模板。",
      draft: "有尚未保存的编辑，保留模板。",
      blocked: "同名目录占用了模板文件路径。",
    };
    const render = async () => {
      modal.contentEl.empty();
      for (const [label, names] of [["默认模板", defaultTemplateNames], ["可选模板", optionalTemplateNames]] as const) {
        new Setting(modal.contentEl).setName(label).setHeading();
        for (const name of names) {
          const status = await inspectTemplate(this.app, this.plugin.settings, name);
          const row = new Setting(modal.contentEl).setName(name).setDesc(descriptions[status]);
          if (status !== "missing" && status !== "historical") continue;
          row.addButton(button => button.setButtonText(status === "missing" ? "安装" : "升级").onClick(async () => {
            button.setDisabled(true);
            try {
              await installSelectedTemplate(this.app, this.plugin, name);
              await render();
            } catch (error) {
              new Notice(String(error));
              button.setDisabled(false);
            }
          }));
        }
      }
    };
    modal.titleEl.textContent = "Pensea 模板";
    modal.onOpen = () => { void render().catch(error => new Notice(String(error))); };
    modal.open();
  }
}
