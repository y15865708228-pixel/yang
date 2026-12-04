import { asRecord } from "../utils/records";
import type { LLMConfig } from "../types";
import { apiBase, bearer, isLoopback, parseBase, postJson, sameCredentialScope } from "./transport";

export type EmbeddingPurpose = "document" | "query";

function service(config: LLMConfig) {
  const address = config.embeddingBaseURL?.trim() || config.baseURL;
  const host = parseBase(address)?.hostname;
  const protocol = config.embeddingProtocol ?? (host === "generativelanguage.googleapis.com"
    || (!config.embeddingBaseURL && config.provider === "gemini") ? "gemini" : "openai-compat");
  return { address, protocol, model: config.embeddingModel?.trim() ?? "" };
}

function credential(config: LLMConfig, address: string): string {
  return config.embeddingApiKey?.trim() || (sameCredentialScope(config.baseURL, address) ? config.apiKey.trim() : "");
}

export function embeddingServiceIdentity(config: LLMConfig): string {
  const { address, protocol, model } = service(config);
  const url = parseBase(address);
  return JSON.stringify([protocol, url?.origin ?? "", url?.pathname.replace(/\/+$/, "") ?? "", model]);
}

export function embeddingAvailable(config: LLMConfig): boolean {
  const { address, model } = service(config);
  const url = parseBase(address);
  if (!model || config.embeddingEnabled === false || !url) return false;
  if (!config.embeddingBaseURL && config.provider === "claude") return false;
  return !!credential(config, address) || isLoopback(url);
}

function limits(host: string, model: string, nativeGemini: boolean) {
  // A UTF-8 byte bound conservatively fits token limits without shipping model tokenizers.
  if (nativeGemini) return { batch: 32, bytes: model === "gemini-embedding-2" ? 8192 : 2048 };
  if (host === "open.bigmodel.cn") return { batch: 64, bytes: model === "embedding-3" ? 3072 : 512 };
  if (host.endsWith(".maas.aliyuncs.com") || host === "dashscope.aliyuncs.com") {
    if (model.startsWith("qwen3.7-text-embedding")) return { batch: 20, bytes: 128000 };
    return { batch: 10, bytes: /text-embedding-v[34]/.test(model) ? 8192 : 2048 };
  }
  if (host === "tokenhub.tencentmaas.com") return { batch: 32, bytes: 2000 };
  if (host === "qianfan.baidubce.com") {
    if (model === "tao-8k") return { batch: 1, bytes: 8192 };
    if (model.startsWith("qwen3-embedding-")) return { batch: 16, bytes: 8192 };
    return { batch: 16, bytes: model === "embedding-v1" ? 384 : 512 };
  }
  if (host === "api.baichuan-ai.com") return { batch: 16, bytes: 512 };
  if (host === "api.openai.com") return { batch: 32, bytes: 8191 };
  if (host === "api.siliconflow.cn" && model === "BAAI/bge-m3") return { batch: 8, bytes: 8192 };
  return { batch: 1, bytes: 2048 };
}

function chunks(text: string, maxBytes: number): string[] {
  const result: string[] = [];
  let start = 0, offset = 0, size = 0;
  for (const letter of text) {
    const cp = letter.codePointAt(0)!;
    const bytes = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (size + bytes > maxBytes) {
      result.push(text.slice(start, offset));
      start = offset;
      size = 0;
    }
    size += bytes;
    offset += letter.length;
  }
  if (offset > start) result.push(text.slice(start));
  return result;
}

function vectorsInOrder(result: Record<string, unknown>, count: number, nativeGemini: boolean): unknown[] {
  const rows = nativeGemini ? result.embeddings : result.data;
  if (!Array.isArray(rows) || rows.length !== count) throw new Error("Embedding 返回向量数量与输入不符。");
  if (nativeGemini) return rows.map((row: unknown) => asRecord(row).values);
  const ordered: unknown[] = new Array(count);
  const seen = new Set<number>();
  for (const item of rows) {
    const row = asRecord(item);
    const position = row.index ?? (count === 1 ? 0 : undefined);
    if (typeof position !== "number" || !Number.isInteger(position) || position < 0 || position >= count || seen.has(position)) {
      throw new Error("Embedding 返回的序号缺失、重复或越界。");
    }
    seen.add(position);
    ordered[position] = row.embedding;
  }
  return ordered;
}

export async function embedTexts(config: LLMConfig, texts: string[], purpose: EmbeddingPurpose, beforeSend?: () => void): Promise<number[][]> {
  const { address, protocol, model } = service(config);
  if (!model || config.embeddingEnabled === false) throw new Error("请先启用并选择 Embedding 模型。");
  if (!config.embeddingBaseURL && config.provider === "claude") throw new Error("请填写独立的 Embedding API 地址。");
  const base = apiBase(address);
  const url = new URL(base);
  const key = credential(config, base);
  if (!key && !isLoopback(url)) throw new Error("请为该向量服务填写 Embedding API Key。");
  const native = protocol === "gemini";
  const { batch, bytes } = limits(url.hostname, model, native);
  // Gemini Embedding 2 encodes retrieval purpose in the input, not in taskType.
  const prefix = native && model === "gemini-embedding-2"
    ? (purpose === "query" ? "task: search result | query: " : "title: none | text: ") : "";
  const pieces: { text: string; source: number }[] = [];
  for (let i = 0; i < texts.length; i++) {
    if (!texts[i]?.trim()) throw new Error("Embedding 输入不能为空。");
    for (const text of chunks(texts[i], bytes - prefix.length)) pieces.push({ text, source: i });
  }
  const vectors: number[][] = [];
  let dimension = 0;
  const headers = native ? { "x-goog-api-key": key } : bearer(key);
  const endpoint = native ? base + "/v1beta/models/" + encodeURIComponent(model) + ":batchEmbedContents" : base + "/embeddings";
  for (let i = 0; i < pieces.length; i += batch) {
    const input = pieces.slice(i, i + batch).map(piece => prefix + piece.text);
    const body = native
      ? { requests: input.map(text => ({ model: "models/" + model, content: { parts: [{ text }] },
          ...(model === "gemini-embedding-2" ? {} : { taskType: purpose === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT" }) })) }
      : { model, input };
    beforeSend?.();
    const response = await postJson(endpoint, headers, body, "Embedding");
    for (const vector of vectorsInOrder(response, input.length, native)) {
      if (!Array.isArray(vector) || !vector.length || (dimension && dimension !== vector.length)
          || !vector.every((x: unknown): x is number => typeof x === "number" && Number.isFinite(x)) || !vector.some(x => x !== 0)) {
        throw new Error("Embedding 返回空向量、无效数值或不一致的维度。");
      }
      dimension = vector.length;
      vectors.push(vector);
    }
  }
  // A source can exceed a service limit. Keep exactly one result per original input.
  const result: number[][] = [];
  for (let i = 0; i < pieces.length;) {
    const start = i;
    while (i < pieces.length && pieces[i].source === pieces[start].source) i++;
    if (i === start + 1) { result.push(vectors[start]); continue; }
    const sum: number[] = new Array<number>(dimension).fill(0);
    let total = 0;
    for (let j = start; j < i; j++) {
      const weight = pieces[j].text.length;
      total += weight;
      vectors[j].forEach((v, k) => { sum[k] += v * weight; });
    }
    const pooled = sum.map(value => value / total);
    if (!pooled.every(Number.isFinite) || !pooled.some(value => value !== 0)) throw new Error("Embedding 无法合并分段向量。");
    result.push(pooled);
  }
  return result;
}
