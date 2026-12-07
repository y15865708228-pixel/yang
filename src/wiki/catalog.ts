import type { TFile } from "obsidian";

/** Only spelling variants and unambiguous synonyms change a page's suggested category. */
const equivalent = [
  ["企业管理", "企管", "企业信息"], ["沟通", "沟通技巧"], ["内容创作", "创作"],
  ["旅行", "旅游", "自驾游"], ["产品开发", "App开发", "应用开发"],
];

function canonical(name: string): string {
  return equivalent.find(group => group.includes(name))?.[0] ?? name;
}

export function preferredCategory(proposed: string, existing: string[]): string {
  const name = proposed.trim();
  return existing.find(item => item === canonical(name)) ??
    existing.find(item => canonical(item) === canonical(name)) ?? (canonical(name) || "未分类");
}

// Broader shelves affect only the table of contents; original frontmatter stays intact.
const shelves: [string, RegExp][] = [
  ["商业与管理", /企业|企管|商业|创业|采购|经营|财务|税务|营销|运营|电商|分销/],
  ["产品与技术", /开发|软件|技术|工具|产品|编程|代码/],
  ["设计与创作", /设计|创作|视觉|排版|内容制作/],
  ["学习与成长", /学习|教育|阅读|思维|职业|心理|沟通|礼仪|书单|行为/],
  ["生活参考", /旅行|旅游|健康|运动|家居|家电|烘焙|影视|生活|美食/],
];

export interface CatalogPage { file: TFile; title: string; category: string; link: string; parent?: string; identity?: string }
const compare = (a: string, b: string) => a.localeCompare(b, "zh-CN") || (a < b ? -1 : a > b ? 1 : 0);

function safeHeading(label: string): string {
  return label.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>#|!]/g, "\\$&").slice(0, 120);
}

function grouped(pages: CatalogPage[], overrides: ReadonlyMap<string, string>) {
  const count = new Map<string, number>();
  const name = (page: CatalogPage) => canonical(overrides.get(page.category) ?? page.category);
  for (const page of pages) count.set(name(page), (count.get(name(page)) ?? 0) + 1);
  const groups = new Map<string, CatalogPage[]>();
  for (const page of pages) {
    const base = name(page);
    let shelf = base;
    if (!base || base === "未分类" || (count.get(base) ?? 0) < (pages.length > 20 ? 3 : 2)) {
      shelf = shelves.find(([, pattern]) => pattern.test(base) || (!!page.parent && pattern.test(page.parent)))?.[0] ?? "其他参考";
    }
    const list = groups.get(shelf) ?? [];
    list.push(page); groups.set(shelf, list);
  }
  for (const [shelf, items] of [...groups]) {
    if (shelf !== "其他参考" && items.length === 1 && groups.size > 1) {
      const other = groups.get("其他参考") ?? [];
      other.push(...items); groups.set("其他参考", other); groups.delete(shelf);
    }
  }
  return groups;
}

const open = "<!-- pensea:catalog ";
const close = "<!-- /pensea:catalog -->";

export async function textHash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text.replace(/\r\n/g, "\n")));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Obsidian rewrites full-path links during a rename. Mask only those link targets,
 * retaining each page's identity and every other byte in the managed directory.
 */
async function catalogShape(body: string, pages: CatalogPage[]): Promise<string | undefined> {
  const ids = new Map<CatalogPage, string>();
  const seenIds = new Map<string, number>();
  const byLink = new Map<string, CatalogPage>();
  for (const page of pages) {
    const id = page.identity ?? JSON.stringify([page.file.stat.ctime, page.title]);
    ids.set(page, id);
    seenIds.set(id, (seenIds.get(id) ?? 0) + 1);
    if (page.link) byLink.set("- " + page.link, page);
  }
  const shape: string[][] = [];
  const visited = new Set<CatalogPage>();
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    if (!/^- \[\[/.test(line)) {
      shape.push(["text", line]);
      continue;
    }
    const page = byLink.get(line);
    if (!page || visited.has(page)) return;
    visited.add(page);
    const id = ids.get(page)!;
    // Duplicate identities are safe only while their exact paths stay unaltered.
    shape.push(["link", id, seenIds.get(id) === 1 ? "" : page.file.path]);
  }
  return textHash(JSON.stringify(shape));
}

export async function buildCatalog(previous: string | null, pages: CatalogPage[], overrides: ReadonlyMap<string, string> = new Map()) {
  const groups = grouped(pages, overrides);
  const nl = previous?.includes("\r\n") ? "\r\n" : "\n";
  const sections = [...groups].sort(([a], [b]) => a === "其他参考" ? 1 : b === "其他参考" ? -1 : compare(a, b))
    .map(([group, items]) => "## " + safeHeading(group) + nl + nl + items.sort((a, b) => compare(a.title, b.title) || compare(a.file.path, b.file.path))
      .map(page => "- " + (page.link || safeHeading(page.title))).join(nl));
  const body = sections.join(nl + nl) || "尚无 Wiki 内容页。";
  const shape = await catalogShape(body, pages);
  const block = open + await textHash(body) + (shape ? " " + shape : "") + " -->" + nl + body + nl + close;
  let source = previous ?? "# Wiki 索引\n";
  if (source.includes(open) || source.includes(close)) {
    const match = /^<!-- pensea:catalog ([0-9a-f]{64})(?: ([0-9a-f]{64}))? -->\r?\n([\s\S]*?)\r?\n<!-- \/pensea:catalog -->(?=\r?$)/m.exec(source);
    if (!match || source.split(open).length !== 2 || source.split(close).length !== 2 || (await textHash(match[3]) !== match[1] && (!match[2] || await catalogShape(match[3], pages) !== match[2]))) {
      return { text: source, categories: groups.size, pending: ["索引的自动区有手写修改，已保留。"] };
    }
    return { text: source.slice(0, match.index) + block + source.slice(match.index + match[0].length), categories: groups.size, pending: [] };
  }
  // Legacy Waves used no ownership marks. Restrict unmarked removal to exact stock section and row syntax.
  const stock = /^> 由 (?:Pensea|waves) 自动维护的内容索引[ \t]*\r?$/im.test(source);
  const paths = new Map(pages.map(p => [p.file.path.slice(0, -3), p]));
  const names = new Map<string, CatalogPage[]>();
  for (const page of pages) {
    const matches = names.get(page.file.basename) ?? [];
    matches.push(page); names.set(page.file.basename, matches);
  }
  const unlisted: string[] = [];
  const maybeStock = new Set<number>();
  let sources = false, insideFence = "";
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const kept = lines.filter((line, i) => {
    const trim = line.trimEnd();
    const fence = /^ {0,3}(\x60{3,}|~{3,})/.exec(trim);
    if (fence) {
      if (!insideFence) insideFence = fence[1];
      else if (fence[1].startsWith(insideFence)) insideFence = "";
      return true;
    }
    if (insideFence) return true;
    if (/^#{1,2}\s/.test(trim)) sources = trim === "## 来源";
    if (stock && ["## 概念", "## 实体", "## 来源"].includes(trim)) maybeStock.add(i);
    const row = /^- \[\[([^\]|#]+)\]\] — ([^<[\]\r\n]+?)(?: <!-- pensea:ingest ([a-f0-9]{64}) -->)?$/.exec(trim);
    if (!row || (!row[3] && !(stock && sources))) return true;
    const name = row[1].replace(/\.md$/i, "");
    const matches = paths.has(name) ? [paths.get(name)!] : names.get(name) ?? [];
    if (matches.length === 1) {
      // Captions added by hand can look like old generated rows. Only an exact category is owned.
      if (!row[3] && matches[0].category !== row[2]) return true;
    } else {
      if (!row[3] && !/^[\p{L}\p{N}]{1,16}$/u.test(row[2])) return true;
      unlisted.push(row[1] + " — " + row[2]);
    }
    return false;
  });
  // Keep any original section that has authored content. Do not touch headings in fenced examples.
  const empty = new Set<string>();
  for (const i of maybeStock) {
    const line = lines[i];
    if (lines.filter(l => l === line).length !== 1) continue;
    const start = kept.indexOf(line);
    let next = start + 1;
    while (next < kept.length && !kept[next].trim()) next++;
    if (next === kept.length || /^#{1,2}\s/.test(kept[next])) empty.add(line);
  }
  source = kept.filter(line => !empty.has(line)).join("");
  const archive = unlisted.length ? nl + nl + "## 旧索引待核对" + nl + nl + unlisted.map(item => "- " + safeHeading(item)).join(nl) : "";
  return {
    text: source + (source.endsWith(nl + nl) ? "" : source.endsWith(nl) ? nl : nl + nl) + block + archive + nl,
    categories: groups.size, pending: unlisted.map(x => "旧索引待核对 · " + x)
  };
}
