import spark from "./stock-templates/灵感卡片.md";
import webClip from "./stock-templates/网页剪藏.md";
import project from "./stock-templates/项目计划.md";
import meeting from "./stock-templates/会议记录.md";
import daily from "./stock-templates/日记.md";
import weekly from "./stock-templates/每周回顾.md";
import learning from "./stock-templates/学习笔记.md";
import concept from "./stock-templates/概念卡片.md";
import retrospective from "./stock-templates/项目复盘.md";
import person from "./stock-templates/人物卡片.md";
import habit from "./stock-templates/习惯追踪.md";
import checklist from "./stock-templates/检查清单.md";
import general from "./stock-templates/通用笔记.md";

export const stockTemplates = {
  "灵感卡片": spark,
  "网页剪藏": webClip,
  "项目计划": project,
  "会议记录": meeting,
  "日记": daily,
  "每周回顾": weekly,
  "学习笔记": learning,
  "概念卡片": concept,
  "项目复盘": retrospective,
  "人物卡片": person,
  "习惯追踪": habit,
  "检查清单": checklist,
  "通用笔记": general,
};

export type TemplateName = keyof typeof stockTemplates;
export const defaultTemplateNames: readonly TemplateName[] = [
  "灵感卡片", "网页剪藏", "项目计划", "会议记录", "日记", "每周回顾", "学习笔记", "概念卡片", "项目复盘",
];
export const optionalTemplateNames: readonly TemplateName[] = ["人物卡片", "习惯追踪", "检查清单", "通用笔记"];

// SHA-256 of complete factory Markdown. The two journal entries also have 0.1.5 variants.
// Retired templates remain recognizable for weekly note counts but are never overwritten.
const historicalHashes: Readonly<Record<string, readonly string[]>> = {
  "通用笔记": ["2bf09fee515abd4346fda48bdbcbc709ec2560e8111a6f8710329e643f4efcb5"],
  "读书笔记": ["c8dec8927f584e7b957da078eb9506e29cf4efcf71ac86476c68ef6ca537ac74"],
  "概念卡片": ["fa9853ce93ab71070ea022c081a6307c6cbc84df45124576a3aa3dc7a0b7a3a6"],
  "课程笔记": ["336239286c8dc6b644ec56fa5d1c20eaba76880d544c3dcc1fb72be6ee84895f"],
  "灵感卡片": ["336461c69f002966bd6bd9ba9a57fd1119c92dae2d21009149613a2b5036b42a"],
  "项目计划": ["4bbf35aad09b3584907afe778293f5d9ece7a0638e87c11d4e9ebc54519fd6e6"],
  "项目复盘": ["1a5577331afa6617abaf7d752478a8054c43ab7ab35177543ea8f4032cb37fa1"],
  "会议记录": ["dc149c8f3bd3dee07ce06c6fa1ba148aec10d55f9c4c3477e4491c25f7f48349"],
  "每周回顾": ["24459330da36da1cf816746b6b7920a2eb5ba3677c68dff9f365a8b294b8edda", "b8552dca20499975c7f02eee0b9bc360aa4fb9d7a5e60823dbbfbd9862c77b6e"],
  "日记": ["3c728e1a6aaa857c84dad9c772047cd4ab24dcdbceda856925ec36f4e2d70a46", "a53b74b6084794d8c7e5fbe21dc825fb0abc65dc8b5aa4e47dd284b80f45cab1"],
  "网页剪藏": ["8c13fdf7af46da9460f8292d7240e530755acac10e93a43774669a398a3cb73c"],
  "人物卡片": ["7f89c25b4f0748bca84e3abd1f170cd5cdca7d023a2c1e502e179d4d4bb59482"],
  "习惯追踪": ["0b7997c5b3006ed3b81920a40f8d59d1c9641b6463f1f8123fa9d6f85cd56b23"],
  "检查清单": ["9c3475c55300c8f281fbdefd7ecdf5a27bd8a7438a65468f07fe408816100c28"],
};

export const historicalTemplateNames = Object.keys(historicalHashes);

export function normalizedStock(source: string): string {
  return source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n$/, "");
}

export type FactoryState = "current" | "historical" | "custom";

export async function factoryState(name: string, source: string): Promise<FactoryState> {
  const normalized = normalizedStock(source);
  if (Object.prototype.hasOwnProperty.call(stockTemplates, name) &&
      normalized === normalizedStock(stockTemplates[name as TemplateName])) return "current";
  if (!Object.prototype.hasOwnProperty.call(historicalHashes, name)) return "custom";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return historicalHashes[name].includes(hex) ? "historical" : "custom";
}
