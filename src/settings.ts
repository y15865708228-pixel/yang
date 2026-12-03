import { App, Modal, Notice, PluginSettingTab, Setting, TextComponent } from "obsidian";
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
const tabs = new WeakMap<App, PenseaSettingTab>();

export function openPenseaSettings(app: App, section: AISection = "chat"): void {
  const manager = (app as App & { setting: { open(): void; openTabById(id: string): void } }).setting;
  manager.open();
  manager.openTabById("pensea");
  tabs.get(app)?.focusSection(section);
}

export function promptForAISettings(app: App, section: AISection = "chat"): void {
  const fragment = document.createDocumentFragment();
  fragment.appendText(section === "chat"
    ? "这项功能需要 Chat 模型。请配置服务密钥，或选择已启动的本地模型。 "
    : "这项功能需要向量模型。你也可以继续使用内置中文检索。 ");
  const button = fragment.createEl("button", { text: section === "chat" ? "打开 Chat 设置" : "打开 Embedding 设置" });
  const notice = new Notice(fragment, 15000);
  button.onclick = () => { notice.hide(); openPenseaSettings(app, section); };
}

export class PenseaSettingTab extends PluginSettingTab {
  private vectorOpen = false;
  private advancedOpen = false;
  private chatField?: HTMLSelectElement;
  private embeddingField?: HTMLSelectElement;
  private embeddingDetails?: HTMLDetailsElement;

  constructor(app: App, private plugin: PenseaPlugin) {
    super(app, plugin);
    tabs.set(app, this);
  }

  focusSection(section: AISection): void {
    if (section === "embedding" && this.embeddingDetails) {
      this.vectorOpen = true;
      this.embeddingDetails.open = true;
    }
    const field = section === "embedding" ? this.embeddingField : this.chatField;
    field?.focus();
    field?.scrollIntoView({ block: "nearest" });
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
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

    containerEl.createEl("h2", { text: "Pensea 设置" });
    const chatPreset = chatPresets.find(p => matchesPreset(p, config.baseURL));
    const changedModel = !!chatPreset?.model && chatPreset.model !== config.model;
    new Setting(containerEl).setName("Chat 服务").addDropdown(dd => {
      chatPresets.forEach(p => dd.addOption(p.id, p.label));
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
        this.display();
      });
    });

    new Setting(containerEl).setName("Chat API Key").setDesc("本机运行的模型可留空。").addText(text => {
      chatKey = text;
      text.inputEl.type = "password";
      text.setValue(config.apiKey).onChange(async value => { config.apiKey = value.trim(); await save(); });
    });
    const advanced = containerEl.createEl("details");
    advanced.open = this.advancedOpen || !chatPreset || !config.model || config.baseURL.includes("{");
    advanced.createEl("summary", { text: "Chat 模型与 API 地址" });
    advanced.ontoggle = () => { if (advanced.isConnected) this.advancedOpen = advanced.open; };
    new Setting(advanced).setName("Chat API 地址").setDesc(chatPreset?.id === "ali"
      ? "将 {WorkspaceId} 替换为北京地域业务空间 ID。" : "填写服务的 Base URL。").addText(text =>
      text.setValue(config.baseURL).onChange(async value => {
        const address = value.trim();
        const moved = !sameCredentialScope(config.baseURL, address);
        setChatAddress(address);
        if (moved) config.provider = detectProvider(address);
        await save();
      }));
    new Setting(advanced).setName("Chat 模型 ID").addText(text =>
      text.setValue(config.model).onChange(async value => { config.model = value.trim(); await save(); }));
    if (changedModel) {
      new Setting(advanced).setName("服务当前预设").setDesc(chatPreset!.model).addButton(btn =>
        btn.setButtonText("使用这个模型").onClick(async () => {
          config.model = chatPreset!.model;
          await save();
          this.display();
        }));
    }
    new Setting(advanced).setName("温度").setDesc("支持自定义采样的模型使用此设置。").addSlider(slider =>
      slider.setLimits(0, 1, 0.1).setValue(config.temperature ?? 0.3).setDynamicTooltip().onChange(async value => {
        config.temperature = value;
        await save();
      }));
    new Setting(containerEl).addButton(button => button.setButtonText("测试 Chat").onClick(async () => {
      const provider = createChatProvider(config);
      if (!provider) { new Notice("请检查 Chat 模型、API 地址与密钥。本机服务可免 Key。"); return; }
      button.setDisabled(true);
      try {
        await provider.chat([{ role: "user", content: "请仅回复 OK。" }]);
        new Notice("Chat 连接成功。");
      } catch (error) { new Notice(String(error)); } finally { button.setDisabled(false); }
    }));

    const details = containerEl.createEl("details");
    this.embeddingDetails = details;
    details.open = this.vectorOpen;
    details.ontoggle = () => { if (details.isConnected) this.vectorOpen = details.open; };
    details.createEl("summary", { text: "语义向量检索（Embedding，可选）" });
    const enabled = config.embeddingEnabled ?? Boolean(config.embeddingModel);
    const vectorAddress = config.embeddingBaseURL || config.baseURL;
    const vectorPreset = embeddingPresets.find(p => matchesPreset(p, vectorAddress) && p.model === config.embeddingModel);
    new Setting(details).setName("检索方式").addDropdown(dd => {
      dd.addOption("off", "不启用（使用内置中文全文与双链检索 — 推荐）");
      embeddingPresets.forEach(p => dd.addOption(p.id, p.label));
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
        this.display();
      });
    });
    if (enabled) {
      new Setting(details).setName("Embedding API 地址").setDesc(vectorPreset?.id === "ali"
        ? "将 {WorkspaceId} 替换为实际业务空间 ID。" : "历史配置沿用已有地址。留空时使用 Chat 地址。").addText(text =>
        text.setValue(config.embeddingBaseURL ?? "").onChange(async value => {
          setVectorAddress(value.trim());
          config.embeddingProtocol = detectProvider(config.embeddingBaseURL || config.baseURL) === "gemini"
            ? "gemini" : "openai-compat";
          await save();
        }));
      new Setting(details).setName("Embedding 模型 ID").addText(text =>
        text.setValue(config.embeddingModel ?? "").onChange(async value => { config.embeddingModel = value.trim(); await save(); }));
      new Setting(details).setName("Embedding API Key").setDesc("同一服务可沿用 Chat 密钥，本机服务可留空。").addText(text => {
        vectorKey = text;
        text.inputEl.type = "password";
        text.setValue(config.embeddingApiKey ?? "").onChange(async value => { config.embeddingApiKey = value.trim(); await save(); });
      });
      new Setting(details).addButton(button => button.setButtonText("测试 Embedding").onClick(async () => {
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
      }));
    }

    const vaultDetails = containerEl.createEl("details");
    vaultDetails.createEl("summary", { text: "笔记库、模板与复习设置" });
    // ─── Vault 路径 ───
    vaultDetails.createEl("h3", { text: "Vault 路径配置" });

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
      new Setting(vaultDetails)
        .setName(ps.label)
        .addText((text) =>
          text
            .setValue(this.plugin.settings[ps.key] as string)
            .onChange(async (value) => {
              (this.plugin.settings[ps.key] as string) = value;
              await this.plugin.saveSettings();
            })
        );
    }

    new Setting(vaultDetails)
      .setName("模板管理")
      .setDesc("查看默认模板的升级状态，或按需安装人物、习惯、清单和通用笔记模板。")
      .addButton(button => button.setButtonText("查看模板").onClick(() => this.showTemplates()));

    // ─── Sparks ───
    vaultDetails.createEl("h3", { text: "Sparks 灵感池" });

    new Setting(vaultDetails)
      .setName("🫧 过期天数")
      .setDesc("超过此天数未处理则标红")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.staleThresholdHatch))
          .onChange(async (value) => {
            this.plugin.settings.staleThresholdHatch = Number(value) || 3;
            await this.plugin.saveSettings();
          })
      );

    new Setting(vaultDetails)
      .setName("🔥 过期天数")
      .setDesc("超过此天数未推进则标橙")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.staleThresholdIncubate))
          .onChange(async (value) => {
            this.plugin.settings.staleThresholdIncubate = Number(value) || 7;
            await this.plugin.saveSettings();
          })
      );

    // ─── 间隔重复 ───
    vaultDetails.createEl("h3", { text: "间隔重复" });

    new Setting(vaultDetails)
      .setName("默认难度因子")
      .setDesc("SM-2 初始 ease factor（建议 2.5）")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.defaultEaseFactor))
          .onChange(async (value) => {
            this.plugin.settings.defaultEaseFactor = Number(value) || 2.5;
            await this.plugin.saveSettings();
          })
      );

    // ─── 重置 ───
    vaultDetails.createEl("h3", { text: "重置" });

    new Setting(vaultDetails)
      .setName("恢复默认设置")
      .addButton((btn) =>
        btn.setButtonText("重置").onClick(async () => {
          Object.assign(this.plugin.settings, DEFAULT_SETTINGS, { llm: { ...DEFAULT_SETTINGS.llm } });
          await this.plugin.saveSettings();
          this.display();
        })
      );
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
        modal.contentEl.createEl("h3", { text: label });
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
