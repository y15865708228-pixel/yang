import { requestUrl } from "obsidian";
import { asRecord, isRecord } from "../utils/records";

export function parseBase(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || /[{}]/.test(url.hostname)
        || url.username || url.password || url.hash || url.search) return null;
    return url;
  } catch {
    return null;
  }
}

export function sameApiOrigin(first: string, second: string): boolean {
  const a = parseBase(first);
  return a !== null && a.origin === parseBase(second)?.origin;
}

export function sameCredentialScope(first: string, second: string): boolean {
  if (!sameApiOrigin(first, second)) return false;
  const coding = (value: string) => {
    const url = parseBase(value)!;
    return url.hostname === "open.bigmodel.cn" && url.pathname.startsWith("/api/coding/");
  };
  return coding(first) === coding(second);
}

export function isLoopback(url: URL): boolean {
  return ["localhost", "[::1]"].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
}

export function apiBase(value: string): string {
  const url = parseBase(value);
  if (!url) throw new Error("请填写完整的 API 地址（百炼需填写实际业务空间 ID）");
  return url.href.replace(/\/+$/, "");
}

export function bearer(key?: string): Record<string, string> {
  return key?.trim() ? { Authorization: "Bearer " + key.trim() } : {};
}

export async function requestApi(url: string, headers: Record<string, string>, body: unknown, operation: string) {
  let response;
  try {
    response = await requestUrl({ url, method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body), throw: false });
  } catch {
    throw new Error(operation + "网络请求失败，请检查地址、网络和服务状态。");
  }
  if (response.status < 200 || response.status >= 300) {
    let detail = "请检查模型名称和请求配置。";
    if (response.status === 401 || response.status === 403) detail = "请检查该服务的密钥和使用权限。";
    if (response.status === 429) detail = "服务限流或额度不足，请稍后重试。";
    if (response.status >= 500) detail = "服务暂不可用，请稍后重试。";
    throw new Error(operation + " HTTP " + response.status + " · " + detail);
  }
  return response;
}

export async function postJson(url: string, headers: Record<string, string>, body: unknown, operation: string) {
  const response = await requestApi(url, headers, body, operation);
  let result: unknown;
  try { result = response.json; } catch { throw new Error(operation + "响应不是有效 JSON。"); }
  const status = isRecord(result) ? asRecord(result.base_resp).status_code : undefined;
  if (!isRecord(result) || result.error || (status != null && status !== 0)) {
    throw new Error(operation + "服务未返回有效结果，请核对模型和账户状态。");
  }
  return result;
}
