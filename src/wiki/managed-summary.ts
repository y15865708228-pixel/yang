type ConfirmSummary = (current: string, proposed: string) => Promise<boolean>;
export type { ConfirmSummary };

export async function fingerprint(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
}

const open = "<!-- pensea:summary ";
const close = "<!-- /pensea:summary -->";

export function cleanSummary(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("模型未返回有效摘要");
  const text = raw.replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%/g, "")
    .replace(/!?\[\[([^\]\r\n|]+)(?:\|([^\]\r\n]+))?\]\]/g, (_: string, target: string, label?: string) => label ?? target)
    .replace(/!?\[([^\]\r\n]*)\]\([^)\r\n]*\)/g, "$1")
    .replace(/<[^>\r\n]+>/g, "").replace(/\s+/g, " ").trim();
  if (!text || /(?:<!--|-->|\[\[|\]\])/.test(text)) throw new Error("模型返回的摘要包含无效标记");
  return text;
}

export async function summaryBlock(summary: string, newline: string): Promise<string> {
  return [open + await fingerprint(summary) + " -->", summary, close].join(newline);
}

export async function updateSummary(text: string, originalSummary: string, summary: string, confirm?: ConfirmSummary) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const matches = Array.from(text.matchAll(/^<!-- pensea:summary ([a-f0-9]{64}) -->\r?\n([\s\S]*?)\r?\n<!-- \/pensea:summary -->(?=\r?$)/gm));
  const block = await summaryBlock(summary, newline);
  if (!matches.length && !text.includes(open) && !text.includes(close)) {
    if (!confirm || !await confirm(originalSummary, summary)) throw new Error("已保留原摘要。可在原笔记中再次执行「提炼 / 更新到 Wiki」");
    // Legacy summaries have no ownership boundary. Keep every byte of the original.
    return text + newline + newline + "## 更新摘要" + newline + newline + block + newline;
  }
  const match = matches[0];
  if (matches.length !== 1 || text.split(open).length !== 2 || text.split(close).length !== 2 || match.index === undefined) {
    throw new Error("摘要区域标记不完整，请先核对 Wiki 页");
  }
  if (await fingerprint(match[2].replace(/\r\n/g, "\n")) !== match[1] && (!confirm || !await confirm(match[2], summary))) {
    throw new Error("已保留手写摘要。可在原笔记中再次执行「提炼 / 更新到 Wiki」");
  }
  return text.slice(0, match.index) + block + text.slice(match.index + match[0].length);
}
