import { asRecord } from "../utils/records";
import { App, TFile, TFolder, normalizePath, parseYaml } from "obsidian";
import { addNoteLinks, hasNoteLink, noteProperties, resolveNoteLink } from "../init/note-properties";
import { ensureFolder, hasEditorConflict } from "../init/templates";
import { createRelated, flowName, relatedAreas } from "./flow-notes";
import type { PenseaSettings, Spark, SparkStatus } from "../types";

const SPARK_STATUSES: SparkStatus[] = ["🫧待孵化", "🔥孵化中", "✅准备好", "📋已立项", "❌已放弃"];

export function isSparkStatus(val: string): val is SparkStatus {
  return SPARK_STATUSES.some(status => status === val);
}

function sparkStatus(fm: Record<string, unknown>): SparkStatus | undefined {
  const value = fm.spark_status;
  if (typeof value !== "string" || !isSparkStatus(value)) {
    if (fm.type !== "灵感卡片") return;
    return SPARK_STATUSES.find(status => status === fm.stage || status.replace(/^[^\u4e00-\u9fff]+/u, "") === fm.stage);
  }
  // 0.1.4 recorded a project destination but wrote the abandoned status on promotion.
  if (value === "❌已放弃" && typeof fm.promoted_to === "string" && fm.promoted_to.trim() && !fm.spark_abandoned_on) {
    return "📋已立项";
  }
  return value;
}

// 扫描 vault 中所有灵感卡片
export async function scanSparks(app: App, settings: PenseaSettings): Promise<Spark[]> {
  const sparks: Spark[] = [];
  const folder = app.vault.getAbstractFileByPath(normalizePath(settings.sparksPath));
  if (!folder || !(folder instanceof TFolder)) return sparks;

  const files = recursivelyGetMarkdownFiles(folder);
  const today = localDate(new Date());

  const templates = normalizePath(settings.templatesPath) + "/";
  let findProject: ReturnType<typeof projectLookup> | undefined;
  for (const file of files) {
    if (file.path.startsWith(templates)) continue;
    let fm: Record<string, unknown> | null = null;
    const cache = app.metadataCache.getFileCache(file);
    if (cache?.frontmatter?.spark_status) {
      fm = cache.frontmatter;
    } else {
      // Fallback: 直接读文件解析 frontmatter
      try {
        fm = await readFrontMatter(app, file, true);
      } catch {
        continue;
      }
    }
    if (!fm) continue;

    const status = sparkStatus(fm);
    if (!status) continue;

    const fileCreated = activityDate(new Date(file.stat.ctime));
    const fileModified = activityDate(new Date(file.stat.mtime));
    const created = activityDate(fm.created) ?? fileCreated ?? today;
    let updated = activityDate(fm.updated) ?? created;
    // Newly importing an old card gives it fresh filesystem timestamps. Keep its recorded date.
    if (fileModified && file.stat.mtime > file.stat.ctime && fileModified > updated) updated = fileModified;
    const staleDays = Math.max(0, (Date.parse(today) - Date.parse(updated)) / 86_400_000);

    if (status === "📋已立项") findProject ??= projectLookup(app, settings);
    sparks.push({
      filePath: file.path,
      title: typeof fm.title === "string" ? fm.title : file.basename,
      status,
      source: displayRelation(fm.source),
      area: displayRelation(fm.area),
      project: displayRelation(fm.project),
      projectPath: status === "📋已立项" ? findProject?.(file, fm)?.path : undefined,
      created,
      updated,
      staleDays,
    });
  }

  return sparks;
}

function stringLinks(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((link): link is string => typeof link === "string" && !!link.trim());
}

function projectLookup(app: App, settings: PenseaSettings) {
  const projects = normalizePath(settings.projectsPath) + "/";
  const templates = normalizePath(settings.templatesPath) + "/";
  const files = app.vault.getMarkdownFiles();
  const byBasename = new Map<string, TFile[]>();
  for (const file of files) {
    const namesakes = byBasename.get(file.basename);
    if (namesakes) namesakes.push(file);
    else byBasename.set(file.basename, [file]);
  }
  const reverse = new Map<TFile, Set<TFile>>();
  const projectFiles = new Set<TFile>();
  const unclaimed = new Set<TFile>();
  for (const candidate of files) {
    if (candidate.path.startsWith(templates)) continue;
    const fm = app.metadataCache.getFileCache(candidate)?.frontmatter;
    const type: unknown = fm?.type;
    const isProject = type === "项目计划" || type === "项目" || type === "project" || (!type && candidate.path.startsWith(projects));
    if (!isProject) continue;
    projectFiles.add(candidate);
    // 0.1.5 recorded the spark path as a plain string; 0.1.6+ projects link it from source.
    const legacy = stringLinks(fm?.pensea_spark);
    const origins = legacy.length ? legacy : stringLinks(fm?.source);
    if (!origins.length) unclaimed.add(candidate);
    for (const raw of origins) {
      const origin = resolveNoteLink(app, raw, candidate.path, byBasename);
      if (!origin || origin === candidate) continue;
      const matches = reverse.get(origin);
      if (matches) matches.add(candidate);
      else reverse.set(origin, new Set([candidate]));
    }
  }

  return (spark: TFile, fields: Record<string, unknown>): TFile | undefined => {
    const matches = reverse.get(spark);
    if (matches) return matches.size === 1 ? [...matches][0] : undefined;
    const linked = new Set<TFile>();
    for (const raw of stringLinks(fields.project)) {
      const target = resolveNoteLink(app, raw, spark.path, byBasename);
      if (target && target !== spark && projectFiles.has(target)) linked.add(target);
    }
    if (linked.size) return linked.size === 1 ? [...linked][0] : undefined;

    // Only the older abandoned-state migration has no authoritative backlink.
    if (fields.spark_status === "❌已放弃" && typeof fields.promoted_to === "string") {
      const target = resolveNoteLink(app, fields.promoted_to, spark.path, byBasename);
      if (target && target !== spark && unclaimed.has(target)) return target;
    }
  };
}

function displayRelation(value: unknown): string {
  const strings = (Array.isArray(value) ? value : [value]).filter((entry): entry is string => typeof entry === "string");
  return strings.map(raw => raw.replace(/^\[\[([^|\]]+)(?:\|([^\]]+))?\]\]$/, (_, path: string, alias: string) => alias || path.split("/").pop() || path)).join("、");
}

// 检测过期
export function isStale(spark: Spark, settings: PenseaSettings): "none" | "hatch" | "incubate" {
  if (spark.status === "🫧待孵化" && spark.staleDays > settings.staleThresholdHatch) {
    return "hatch";
  }
  if (spark.status === "🔥孵化中" && spark.staleDays > settings.staleThresholdIncubate) {
    return "incubate";
  }
  return "none";
}

// 更新 spark_status frontmatter
export async function updateSparkStatus(
  app: App,
  filePath: string,
  newStatus: Exclude<SparkStatus, "📋已立项">
): Promise<void> {
  const file = app.vault.getAbstractFileByPath(normalizePath(filePath));
  if (!file || !(file instanceof TFile)) return;

  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    if (sparkStatus(fm) === newStatus) return;
    fm.spark_status = newStatus;
    fm.updated = localDate(new Date());
    if (newStatus === "❌已放弃") fm.spark_abandoned_on = fm.updated;
  });
}

export async function promoteSpark(app: App, settings: PenseaSettings, spark: Spark): Promise<TFile | undefined> {
  const source = app.vault.getAbstractFileByPath(spark.filePath);
  if (!(source instanceof TFile)) throw new Error("找不到原灵感卡片");
  const fields = await noteProperties(app, source);
  if (sparkStatus(fields) !== "✅准备好") return;
  const title = flowName(spark.title || source.basename);
  const projectPath = normalizePath(settings.projectsPath + "/" + title + ".md");
  const ownsProject = (properties: Record<string, unknown>, candidate: TFile) =>
    (properties.type === "项目计划" && hasNoteLink(app, properties.source, candidate.path, source))
    || hasNoteLink(app, properties.pensea_spark, candidate.path, source);

  // A completed first write can survive an interrupted promotion and even be moved.
  const templatesRoot = normalizePath(settings.templatesPath) + "/";
  const linkedProjects = app.vault.getMarkdownFiles().filter(candidate => {
    if (candidate.path.startsWith(templatesRoot)) return false;
    const fm = app.metadataCache.getFileCache(candidate)?.frontmatter;
    return fm && ownsProject(fm, candidate);
  });
  if (linkedProjects.length > 1) throw new Error("此灵感已有多份关联项目，请先核对");
  const previous = linkedProjects[0];
  await ensureFolder(app, settings.projectsPath);
  const project = previous && ownsProject(await noteProperties(app, previous), previous) ? previous
    : await createRelated(app, settings, "项目计划", projectPath, {
      title, source, areas: relatedAreas(app, fields.area, source),
    }, ownsProject);

  if (app.vault.getAbstractFileByPath(source.path) !== source || hasEditorConflict(app, source, await app.vault.read(source))) {
    throw new Error("灵感已移动、删除或有未保存的编辑，请保存后重试");
  }
  await app.fileManager.processFrontMatter(source, (fm: Record<string, unknown>) => {
    if (app.vault.getAbstractFileByPath(project.path) !== project) throw new Error("项目位置已变更，请重试");
    const status = sparkStatus(fm);
    if (status === "📋已立项" && hasNoteLink(app, fm.project, source.path, project)) return;
    if (status !== "✅准备好") throw new Error("灵感状态已更改，请检查已创建的项目");
    addNoteLinks(app, fm, "project", source.path, [project]);
    fm.spark_status = "📋已立项";
    fm.updated = localDate(new Date());
  });
  return project;
}

function recursivelyGetMarkdownFiles(folder: TFolder): TFile[] {
  const result: TFile[] = [];
  for (const child of folder.children) {
    if (child instanceof TFile && child.extension === "md") {
      result.push(child);
    } else if (child instanceof TFolder) {
      result.push(...recursivelyGetMarkdownFiles(child));
    }
  }
  return result;
}

function localDate(day: Date): string {
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")].join("-");
}

function activityDate(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? localDate(value) : undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/i.test(value)) return;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return;
  if (value.length === 10) return parsed.toISOString().startsWith(value + "T") ? value : undefined;
  return localDate(parsed);
}

async function readFrontMatter(app: App, file: TFile, allowLegacyTitle = false): Promise<Record<string, unknown>> {
  const content = await app.vault.read(file);
  const match = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return {};
  const yaml = match[1];
  try {
    return asRecord(parseYaml(yaml));
  } catch (error) {
    // 0.1.4 inserted the input directly between double quotes. Repair it only for display.
    if (!allowLegacyTitle) throw error;
    const readable = yaml.replace(/^title: "(.*)"[ \t]*\r?$/m, (_, title: string) => "title: " + JSON.stringify(title));
    if (readable === yaml) throw error;
    return asRecord(parseYaml(readable));
  }
}
