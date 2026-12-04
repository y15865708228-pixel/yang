import type { App, TFile } from "obsidian";
import { hasEditorConflict, vaultPath } from "../init/templates";
import type { PenseaSettings } from "../types";
import { localDateStr } from "./daily-note";
import { journalTasks, type JournalTask } from "./tasks";

/** Complete exactly the task shown in the board, preserving all other journal bytes. */
export async function completeDashboardTask(app: App, settings: PenseaSettings, file: TFile,
  snapshot: string, task: JournalTask): Promise<void> {
  await app.vault.process(file, current => {
    const path = vaultPath(settings.dailyPath, localDateStr(new Date()) + ".md");
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) {
      throw new Error("今日的日记文件已变化，请刷新后再勾选。");
    }
    if (current !== snapshot || hasEditorConflict(app, file, current)) {
      throw new Error("日记有新编辑，请保存并刷新看板后再勾选。");
    }
    const lines = current.split("\n"); // Each CR, including in a mixed-EOL note, stays in its source line.
    const line = lines[task.line] ?? "";
    // A comment can precede the visible checkbox. Confirm which occurrence the journal parser actually saw.
    for (const marker of line.matchAll(/\[ \]/g)) {
      const at = marker.index! + 1;
      lines[task.line] = line.slice(0, at) + "x" + line.slice(at + 1);
      const changed = lines.join("\n");
      const checked = journalTasks(changed)[task.index - 1];
      if (checked?.done && !task.done && checked.line === task.line && checked.text === task.text) return changed;
    }
    throw new Error("任务行已变化，请刷新后再勾选。");
  });
}
