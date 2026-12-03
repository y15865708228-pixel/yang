import { App, TFile } from "obsidian";
import type { ParaWavesSettings } from "../types";
import { ensureFolder, hasEditorConflict, hasTemplateSlot, readNote, readVaultTemplate, renderTemplate, vaultPath } from "../init/templates";
import { journalLines, journalTasks, taskTextSignature } from "./tasks";

export function localDateStr(d: Date): string {
  return [String(d.getFullYear()).padStart(4, "0"), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

function parseDay(date: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [y, m, d] = date.split("-").map(Number);
  const day = new Date(0);
  day.setHours(12, 0, 0, 0);
  day.setFullYear(y, m - 1, d);
  return localDateStr(day) === date ? day : null;
}

function adjacent(day: Date, delta: number): string {
  const other = new Date(day);
  other.setDate(other.getDate() + delta);
  return localDateStr(other);
}

function belowProperties(source: string, addition: string): string {
  const header = /^\uFEFF?---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(source);
  const start = header ? header[0].length : 0;
  return source.slice(0, start) + (start ? "\n" : "") + addition + "\n\n" + source.slice(start);
}

function insertCarriedTasks(source: string, tasks: string): string {
  const lines = source.split("\n");
  const visible = Array.from(journalLines(source));
  const blankTask = visible.find(([, line]) => /^ {0,3}[-+*] \[ \]\s*$/.test(line));
  const heading = visible.find(([, line]) => /^(?:#{1,6}\s+|\*\*)(?:今日三件事|今日任务|今日待办|待办(?:事项)?|任务|Tasks)(?:\*\*)?[：:]?\s*$/i.test(line));
  const firstTask = visible.find(([, line]) => /^ {0,3}[-*+] \[[ xX]\]\s+/.test(line));
  const index = heading ? heading[0] + 1 : (blankTask ?? firstTask)?.[0];
  if (index === undefined) return belowProperties(source, tasks);
  lines.splice(index, 0, tasks);
  return lines.join("\n");
}

export async function generateDailyTemplate(app: App, settings: ParaWavesSettings, date: string): Promise<string> {
  const day = parseDay(date);
  if (!day) throw new Error("无效的日记日期：" + date);
  const dir = settings.dailyPath;
  const yesterday = adjacent(day, -1);
  const tomorrow = adjacent(day, 1);
  const link = (ds: string) => "[[" + vaultPath(dir, ds) + "|" + ds + "]]";
  const navigation = "<< " + link(yesterday) + " | " + link(tomorrow) + " >>";
  const template = await readVaultTemplate(app, settings, "日记");
  const eol = template.includes("\r\n") ? "\r\n" : "\n";
  const source = template.replace(/\r\n/g, "\n");
  const prior = app.vault.getAbstractFileByPath(vaultPath(dir, yesterday + ".md"));
  const carried = prior instanceof TFile ? journalTasks(await readNote(app, prior)).filter(t => !t.done)
    .map(task => {
      const origin = task.origin ?? yesterday + "/" + task.index;
      const signature = task.origin ? task.originSignature : taskTextSignature(task.text);
      return "- [ ] " + task.text + " <!-- pensea:carry " + origin + (signature ? " " + signature : "") + " -->";
    }).join("\n") : "";
  let body = renderTemplate(source, date, {
    title: date, 日记导航: navigation, 前一天: link(yesterday), 后一天: link(tomorrow), 昨日未完成: carried,
  });
  if (carried && !hasTemplateSlot(source, "昨日未完成")) body = insertCarriedTasks(body, carried);
  if (!hasTemplateSlot(source, "日记导航") && !(hasTemplateSlot(source, "前一天") && hasTemplateSlot(source, "后一天"))) {
    body = belowProperties(body, navigation);
  }
  return eol === "\r\n" ? body.replace(/\n/g, eol) : body;
}

/** Only a new, entirely empty date file immediately inside the configured journal directory is ours to fill. */
export async function fillNewDailyNote(app: App, settings: ParaWavesSettings, file: TFile): Promise<void> {
  const date = file.basename;
  const path = vaultPath(settings.dailyPath, date + ".md");
  if (file.path !== path || !parseDay(date) || await readNote(app, file) !== "") return;
  const text = await generateDailyTemplate(app, settings, date);
  const skipped = new Error("Journal changed while preparing its template");
  if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) return;
  try {
    await app.vault.process(file, current => {
      if (file.path !== vaultPath(settings.dailyPath, date + ".md") || app.vault.getAbstractFileByPath(path) !== file ||
          current !== "" || hasEditorConflict(app, file, current)) throw skipped;
      return text;
    });
  } catch (error) {
    if (error !== skipped) throw error;
  }
}

export async function openDailyNote(app: App, settings: ParaWavesSettings, date: string): Promise<void> {
  if (!parseDay(date)) throw new Error("无效的日记日期：" + date);
  const path = vaultPath(settings.dailyPath, date + ".md");
  let file = app.vault.getAbstractFileByPath(path);
  if (!file) {
    const text = await generateDailyTemplate(app, settings, date);
    await ensureFolder(app, settings.dailyPath);
    try { file = await app.vault.create(path, text); }
    catch (error) {
      file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw error;
    }
  }
  if (!(file instanceof TFile)) throw new Error("日记路径被目录占用：" + path);
  await app.workspace.getLeaf(false).openFile(file);
}
