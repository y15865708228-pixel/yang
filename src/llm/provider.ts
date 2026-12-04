import { asRecord } from "../utils/records";
import type { LLMConfig, LLMMessage } from "../types";
import { embedTexts, embeddingAvailable } from "./embeddings";
import type { EmbeddingPurpose } from "./embeddings";
import { apiBase, bearer, isLoopback, parseBase, postJson, requestApi } from "./transport";

export { sameApiOrigin } from "./transport";
export { embeddingServiceIdentity } from "./embeddings";

export interface LLMProvider {
  assertActive?(): void;
  chat(messages: LLMMessage[], systemPrompt?: string, maxTokens?: number): Promise<string>;
  chatTurn?(messages: LLMMessage[], systemPrompt?: string, maxTokens?: number): Promise<LLMMessage>;
  stream(messages: LLMMessage[], systemPrompt?: string): AsyncGenerator<string, void, unknown>;
  embed(texts: string[], purpose?: EmbeddingPurpose, beforeSend?: () => void): Promise<number[][]>;
}

export function detectProvider(baseURL: string): LLMConfig["provider"] {
  const host = parseBase(baseURL)?.hostname;
  if (host === "api.anthropic.com") return "claude";
  if (host === "generativelanguage.googleapis.com") return "gemini";
  return "openai-compat";
}

export function createProvider(config: LLMConfig): LLMProvider {
  return new Provider(config);
}

export function createChatProvider(config: LLMConfig, checkActive?: () => void): LLMProvider | null {
  const url = parseBase(config.baseURL);
  return url && config.model.trim() && (config.apiKey.trim() || isLoopback(url)) ? new Provider({ ...config }, checkActive) : null;
}

export function createEmbeddingProvider(config: LLMConfig, checkActive?: () => void): LLMProvider | null {
  return embeddingAvailable(config) ? new Provider({ ...config }, checkActive) : null;
}

const privateTag = /<(\/?)(think|thinking)>/ig;
function visibleText(value: string): string {
  // Some compatible endpoints still mix <think> blocks into the visible content field.
  let position = 0, depth = 0, result = "";
  for (const match of value.matchAll(privateTag)) {
    const start = match.index;
    if (match[1] && !depth) result = ""; // A provider can omit its initial opening tag.
    else if (!depth) result += value.slice(position, start);
    depth = match[1] ? Math.max(0, depth - 1) : depth + 1;
    position = start + match[0].length;
  }
  return depth ? result : result + value.slice(position);
}

function completedText(value: unknown, reason: unknown): string {
  if (reason === "length" || reason === "max_tokens" || reason === "MAX_TOKENS") {
    throw new Error("模型输出达到长度上限，请缩短输入或提高输出限额。");
  }
  if (reason === "content_filter" || reason === "SAFETY" || reason === "refusal") {
    throw new Error("模型未提供可用的回答。");
  }
  const text = typeof value === "string" ? visibleText(value) : "";
  if (!text.trim()) throw new Error("模型未返回可见正文，请检查模型和输出限额。");
  return text;
}

function firstEntry(value: unknown): Record<string, unknown> {
  return Array.isArray(value) ? asRecord(value[0]) : {};
}

function textParts(parts: unknown, gemini = false): string {
  if (!Array.isArray(parts)) return "";
  return parts.map((item: unknown) => {
    const part = asRecord(item);
    const visible = gemini ? !part.thought : part.type === "text";
    return visible && typeof part.text === "string" ? part.text : "";
  }).join("");
}

type WireCall = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

class Provider implements LLMProvider {
  // Wire-only history is tied to this provider and garbage-collected when the window discards a turn.
  private readonly history = new WeakMap<LLMMessage, { endpoint: string; model: string; reasoning: string }>();

  constructor(private config: LLMConfig, private checkActive?: () => void) {}

  assertActive(): void { this.checkActive?.(); }

  private request(messages: LLMMessage[], system: string, maxTokens: number, stream: boolean): WireCall {
    const { model, provider, apiKey } = this.config;
    const base = apiBase(this.config.baseURL);
    const text = messages.map(({ role, content }) => ({ role, content }));
    const systemText = [system, ...text.filter(m => m.role === "system").map(m => m.content)].filter(Boolean).join("\n\n");
    const turns = text.filter(m => m.role !== "system");
    if (provider === "claude") {
      return { url: base + "/v1/messages", headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: { model, messages: turns, max_tokens: maxTokens, ...(systemText ? { system: systemText } : {}), ...(stream ? { stream } : {}) } };
    }
    if (provider === "gemini") {
      return { url: base + "/v1beta/models/" + encodeURIComponent(model) + (stream ? ":streamGenerateContent?alt=sse" : ":generateContent"),
        headers: { "x-goog-api-key": apiKey }, body: {
          contents: turns.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
          generationConfig: { maxOutputTokens: maxTokens },
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        } };
    }

    const finalMessages: object[] = messages.map(m => {
      const retained = this.history.get(m);
      if (retained && retained.endpoint === base && retained.model === model) {
        return { role: m.role, content: m.content, reasoning_content: retained.reasoning };
      }
      return { role: m.role, content: m.content };
    });
    if (system) finalMessages.unshift({ role: "system", content: system });
    const openAIReasoning = /^(?:gpt-[56]|o[1-9])(?:[.-]|$)/i.test(model);
    const fixedSampling = /(?:^|\/)(?:kimi-k[23]|MiniMax-M[23]|deepseek-(?:flash|reasoner|v4)|glm-5)/i.test(model) || openAIReasoning;
    return { url: base + "/chat/completions", headers: bearer(apiKey), body: {
      model, messages: finalMessages,
      [openAIReasoning ? "max_completion_tokens" : "max_tokens"]: maxTokens,
      ...(fixedSampling || this.config.temperature == null ? {} : { temperature: this.config.temperature }),
      ...(/^MiniMax-M[23]/i.test(model) ? { reasoning_split: true } : {}),
      ...(stream ? { stream } : {}),
    } };
  }

  async chat(messages: LLMMessage[], systemPrompt?: string, maxTokens?: number): Promise<string> {
    return (await this.chatTurn(messages, systemPrompt, maxTokens)).content;
  }

  async chatTurn(messages: LLMMessage[], systemPrompt = "", maxTokens = this.config.maxTokens ?? 4096): Promise<LLMMessage> {
    const { provider, model } = this.config;
    const call = this.request(messages, systemPrompt, maxTokens, false);
    this.checkActive?.();
    const result = await postJson(call.url, call.headers, call.body, "Chat");
    this.checkActive?.();
    let raw: unknown, reason: unknown, reasoning: unknown;
    if (provider === "claude") {
      raw = textParts(result.content);
      reason = result.stop_reason;
    } else if (provider === "gemini") {
      const candidate = firstEntry(result.candidates);
      raw = textParts(asRecord(candidate.content).parts, true);
      reason = candidate?.finishReason;
    } else {
      const choice = firstEntry(result.choices);
      const message = asRecord(choice.message);
      const content = message.content;
      raw = Array.isArray(content) ? textParts(content) : content;
      reason = choice?.finish_reason;
      if (/^(?:.*\/)?kimi-k3/i.test(model)) reasoning = message.reasoning_content;
    }
    const turn: LLMMessage = { role: "assistant", content: completedText(raw, reason) };
    if (typeof reasoning === "string") {
      this.history.set(turn, { endpoint: call.url.slice(0, -"/chat/completions".length), model, reasoning });
    }
    return turn;
  }

  async *stream(messages: LLMMessage[], systemPrompt = ""): AsyncGenerator<string, void, unknown> {
    const call = this.request(messages, systemPrompt, this.config.maxTokens ?? 4096, true);
    this.checkActive?.();
    const response = await requestApi(call.url, call.headers, call.body, "流式 Chat");
    let raw = "";
    let finished = false;
    for (const event of sseEvents(response.text)) {
      this.checkActive?.();
      if (event === "[DONE]") { finished = true; break; }
      const data = asRecord(JSON.parse(event));
      if (data.error || data.type === "error") throw new Error("模型服务返回了流式错误。");
      let chunk: unknown, reason: unknown;
      if (this.config.provider === "claude") {
        const delta = asRecord(data.delta);
        if (data.type === "content_block_delta" && delta.type === "text_delta") chunk = delta.text;
        if (data.type === "message_delta") reason = delta.stop_reason;
        if (data.type === "message_stop") finished = true;
      } else if (this.config.provider === "gemini") {
        const candidate = firstEntry(data.candidates);
        chunk = textParts(asRecord(candidate.content).parts, true);
        reason = candidate.finishReason;
      } else {
        const choice = firstEntry(data.choices);
        chunk = asRecord(choice.delta).content;
        reason = choice.finish_reason;
      }
      if (typeof chunk === "string") raw += chunk;
      if (reason) { completedText(raw, reason); finished = true; }
    }
    if (!finished) throw new Error("模型响应中断，请重试。");
    // Some compatible servers omit an opening think tag. Only the completed frame can safely be shown.
    this.checkActive?.();
    yield completedText(raw, undefined);
  }

  embed(texts: string[], purpose: EmbeddingPurpose = "document", beforeSend?: () => void): Promise<number[][]> {
    return embedTexts(this.config, texts, purpose, () => { this.checkActive?.(); beforeSend?.(); });
  }
}

// requestUrl decodes UTF-8 after the entire reply arrives. Preserve SSE event and data-line boundaries.
function* sseEvents(body: string): Generator<string> {
  let data: string[] = [];
  for (const line of body.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)) {
    if (!line && data.length) {
      yield data.join("\n");
      data = [];
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length) yield data.join("\n");
}
