import { App, TFile, TFolder, normalizePath, parseYaml } from "obsidian";
import type { ParaWavesSettings, Spark, SparkStatus } from "../types";

const SPARK_STATUSES: SparkStatus[] = ["🫧待孵化", "🔥孵化中", "✅准备好", "📋已立项", "❌已放弃"];

export function isSparkStatus(val: string): val is SparkStatus {
  return SPARK_STATUSES.includes(val as SparkStatus);
}

function sparkStatus(fm: Record<string, unknown>): SparkStatus | undefined {
  const value = fm.spark_status;
  if (typeof value !== "string" || !isSparkStatus(value)) return;
  // 0.1.4 recorded a project destination but wrote the abandoned status on promotion.
  if (value === "❌已放弃" && typeof fm.promoted_to === "string" && fm.promoted_to.trim() && !fm.spark_abandoned_on) {
    return "📋已立项";
  }
  return value;
}

// 扫描 vault 中所有灵感卡片
export async function scanSparks(app: App, settings: ParaWavesSettings): Promise<Spark[]> {
  const sparks: Spark[] = [];
  const folder = app.vault.getAbstractFileByPath(normalizePath(settings.sparksPath));
  if (!folder || !(folder instanceof TFolder)) return sparks;

  const files = recursivelyGetMarkdownFiles(folder);
  const today = localDate(new Date());

  for (const file of files) {
    let fm: Record<string, any> | null = null;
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
    if (!fm || !fm.spark_status) continue;

    const status = sparkStatus(fm);
    if (!status) continue;

    const fileCreated = activityDate(new Date(file.stat.ctime));
    const fileModified = activityDate(new Date(file.stat.mtime));
    const created = activityDate(fm.created) ?? fileCreated ?? today;
    let updated = activityDate(fm.updated) ?? created;
    // Newly importing an old card gives it fresh filesystem timestamps. Keep its recorded date.
    if (fileModified && file.stat.mtime > file.stat.ctime && fileModified > updated) updated = fileModified;
    const staleDays = Math.max(0, (Date.parse(today) - Date.parse(updated)) / 86_400_000);

    sparks.push({
      filePath: file.path,
      title: fm.title ?? file.basename,
      status,
      source: fm.source ?? "",
      area: fm.area ?? "",
      project: fm.project ?? "",
      created,
      updated,
      staleDays,
    });
  }

  return sparks;
}

// 检测过期
export function isStale(spark: Spark, settings: ParaWavesSettings): "none" | "hatch" | "incubate" {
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

  await app.fileManager.processFrontMatter(file, (fm) => {
    if (sparkStatus(fm) === newStatus) return;
    fm.spark_status = newStatus;
    fm.updated = localDate(new Date());
    if (newStatus === "❌已放弃") fm.spark_abandoned_on = fm.updated;
  });
}

export async function promoteSpark(app: App, settings: ParaWavesSettings, spark: Spark): Promise<TFile | undefined> {
  const source = app.vault.getAbstractFileByPath(spark.filePath);
  if (!(source instanceof TFile)) throw new Error("找不到原灵感卡片");
  if (sparkStatus(await readFrontMatter(app, source)) !== "✅准备好") return;

  const title = (spark.title || source.basename).replace(/[/\\?%*:|"<>]/g, "-");
  const projectPath = normalizePath(`${settings.projectsPath}/${title}.md`);
  const today = localDate(new Date());
  let project = app.vault.getAbstractFileByPath(projectPath);
  if (!project) {
    const content = [
      "---",
      "type: 项目计划",
      "stage: 规划",
      `area: ${JSON.stringify(spark.area)}`,
      `pensea_spark: ${JSON.stringify(spark.filePath)}`,
      "status: 进行中",
      `date_start: ${today}`,
      "date_end:",
      "tags:",
      "  - 项目",
      `created: ${today}`,
      "---",
      "",
      `> [!target] 目标`,
      `> 由灵感「${spark.title}」孵化而来`,
      "",
      "***",
      "",
      "**成功标准**",
      "- [ ] ",
      "",
      "***",
      "",
      "**关键节点**",
      "- [ ] ",
      "",
      "***",
      "",
      "**下一步**",
      "- [ ] ",
      "",
    ].join("\n");
    try {
      project = await app.vault.create(projectPath, content);
    } catch (error) {
      project = app.vault.getAbstractFileByPath(projectPath);
      if (!project) throw error;
    }
  }
  // A retry can finish a partially saved promotion without overwriting either note.
  if (!(project instanceof TFile) || (await readFrontMatter(app, project)).pensea_spark !== spark.filePath) {
    throw new Error("同名项目已存在");
  }

  const destination = project.path.slice(0, -3);
  await app.fileManager.processFrontMatter(source, fm => {
    if (app.vault.getAbstractFileByPath(projectPath) !== project) {
      throw new Error("项目文件已移动或删除，请检查项目位置");
    }
    const status = sparkStatus(fm);
    if (status === "📋已立项" && fm.promoted_to === destination) return;
    if (status !== "✅准备好") throw new Error("灵感状态已更改，请检查已创建的项目");
    fm.spark_status = "📋已立项";
    fm.promoted_to = destination;
    fm.updated = today;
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

async function readFrontMatter(app: App, file: TFile, allowLegacyTitle = false): Promise<Record<string, any>> {
  const content = await app.vault.read(file);
  const match = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return {};
  const yaml = match[1];
  try {
    return parseYaml(yaml) ?? {};
  } catch (error) {
    // 0.1.4 inserted the input directly between double quotes. Repair it only for display.
    if (!allowLegacyTitle) throw error;
    const readable = yaml.replace(/^title: "(.*)"[ \t]*\r?$/m, (_, title: string) => "title: " + JSON.stringify(title));
    if (readable === yaml) throw error;
    return parseYaml(readable) ?? {};
  }
}
