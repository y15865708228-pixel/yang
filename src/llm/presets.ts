import type { LLMConfig } from "../types";

export interface ModelPreset {
  id: string;
  label: string;
  base: string;
  model: string;
  protocol?: LLMConfig["provider"];
}

const ali = "https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const glm = "https://open.bigmodel.cn/api/paas/v4";
const silicon = "https://api.siliconflow.cn/v1";
const ollama = "http://localhost:11434/v1";
const studio = "http://localhost:1234/v1";
const gemini = "https://generativelanguage.googleapis.com";
const openai = "https://api.openai.com/v1";

export const chatPresets: ModelPreset[] = [
  { id: "deepseek", label: "DeepSeek（推荐）", base: "https://api.deepseek.com", model: "deepseek-flash" },
  { id: "silicon", label: "硅基流动", base: silicon, model: "Qwen/Qwen3.5-4B" },
  { id: "ali", label: "阿里百炼（北京）", base: ali, model: "qwen3.8-flash" },
  { id: "glm", label: "智谱 GLM（通用 PaaS）", base: glm, model: "glm-5.3-flash" },
  { id: "kimi", label: "Kimi 月之暗面", base: "https://api.moonshot.cn/v1", model: "kimi-k3" },
  { id: "ark", label: "火山豆包", base: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-seed-2-0-mini-260428" },
  { id: "minimax", label: "MiniMax", base: "https://api.minimax.cn/v1", model: "MiniMax-M3.1-Flash" },
  { id: "tencent", label: "腾讯 TokenHub", base: "https://tokenhub.tencentmaas.com/v1", model: "hy4-flash" },
  { id: "baidu", label: "百度千帆", base: "https://qianfan.baidubce.com/v2", model: "ernie-5.5-flash-preview" },
  { id: "step", label: "阶跃星辰", base: "https://api.stepfun.com/v1", model: "step-3.5-flash" },
  { id: "ollama", label: "Ollama（本地）", base: ollama, model: "qwen3:4b" },
  { id: "lmstudio", label: "LM Studio（本地）", base: studio, model: "" },
  { id: "openai", label: "OpenAI", base: openai, model: "gpt-6-luna" },
  { id: "claude", label: "Claude", base: "https://api.anthropic.com", model: "claude-sonnet-5-5", protocol: "claude" },
  { id: "gemini", label: "Gemini", base: gemini, model: "gemini-3.5-flash-lite", protocol: "gemini" },
];

export const embeddingPresets: ModelPreset[] = [
  { id: "silicon", label: "硅基流动 · BAAI/bge-m3（免费推荐）", base: silicon, model: "BAAI/bge-m3" },
  { id: "ali", label: "阿里百炼 · qwen3.7-text-embedding-flash", base: ali, model: "qwen3.7-text-embedding-flash" },
  { id: "glm", label: "智谱 · embedding-3", base: glm, model: "embedding-3" },
  { id: "ollama", label: "Ollama · bge-m3（本地）", base: ollama, model: "bge-m3" },
  { id: "lmstudio", label: "LM Studio · bge-m3（本地）", base: studio, model: "bge-m3" },
  { id: "openai", label: "OpenAI · text-embedding-3-small", base: openai, model: "text-embedding-3-small" },
  { id: "gemini", label: "Gemini · gemini-embedding-2", base: gemini, model: "gemini-embedding-2", protocol: "gemini" },
];

export function matchesPreset(preset: ModelPreset, address: string): boolean {
  const base = address.replace(/\/+$/, "");
  if (preset.base === base) return true;
  if (preset.id === "deepseek") return base === preset.base + "/v1";
  return preset.id === "ali" && /^https:\/\/[a-z0-9-]+\.cn-beijing\.maas\.aliyuncs\.com\/compatible-mode\/v1$/i.test(base);
}
