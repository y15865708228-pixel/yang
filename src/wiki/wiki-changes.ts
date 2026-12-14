import { App, TFile, normalizePath, requireApiVersion } from "obsidian";
import { isGenericName } from "../editor/auto-title";
import { ensureFolder, hasEditorConflict, recordCleanEditorRefresh } from "../init/templates";

export interface WikiEdit {
  path: string;
  before: string | null;
  after: string;
}

export interface WikiChange {
  path: string;
  before: string | null;
  after: string | null;
}

const jobs = new WeakMap<App, Promise<void>>();

// Only generic names can trigger background naming. A new object also invalidates
// callbacks queued before the write, including model replies still in flight.
const titleVersions = new WeakMap<TFile, { writing?: boolean; after?: string }>();

export function wikiWriteVersion(file: TFile) {
  return titleVersions.get(file);
}

export function safeNotePath(path: string): boolean {
  return path.endsWith(".md") && path === normalizePath(path) && !path.includes(":") &&
    path.split("/").every(segment => segment.length > 0 && !segment.startsWith("."));
}

function conflict(path: string): Error {
  return new Error("文件已改变或有未保存的编辑，请重新预览：" + path);
}

function manualTrash(path: string) {
  return new Error("请先将本次整理新建的文件移入回收站，再恢复其他笔记：" + path);
}

async function assertBefore(app: App, change: WikiChange) {
  const file = app.vault.getAbstractFileByPath(change.path);
  if (change.before === null) {
    if (file) throw conflict(change.path);
    return;
  }
  if (!(file instanceof TFile) || await app.vault.read(file) !== change.before ||
      file.path !== change.path || hasEditorConflict(app, file, change.before)) throw conflict(change.path);
  // A legacy confirmation dialog can outlive our content check while sync or the editor is active.
  if (change.after === null && !requireApiVersion("1.6.6")) throw manualTrash(change.path);
}

async function writeOne(app: App, change: WikiChange) {
  const { path, before, after } = change;
  if (before === null && after !== null) {
    const slash = path.lastIndexOf("/");
    if (slash >= 0) await ensureFolder(app, path.slice(0, slash));
    if (app.vault.getAbstractFileByPath(path)) throw conflict(path);
    const created = await app.vault.create(path, after);
    if (created instanceof TFile && isGenericName(created.basename)) titleVersions.set(created, { after });
    return;
  }
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) throw conflict(path);
  if (after === null) {
    await assertBefore(app, change);
    if (app.vault.getAbstractFileByPath(path) !== file) throw conflict(path);
    if (requireApiVersion("1.6.6")) {
      if (!await app.fileManager.trashFile(file)) throw new Error("无法移入回收站：" + path);
    } else {
      throw manualTrash(path);
    }
    return;
  }
  const previous = titleVersions.get(file);
  const marker = { writing: true, after };
  let undoRefresh: (() => void) | undefined;
  try {
    await app.vault.process(file, current => {
      if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file ||
          current !== before || hasEditorConflict(app, file, current)) throw conflict(path);
      undoRefresh = recordCleanEditorRefresh(app, file, current, after);
      if (isGenericName(file.basename)) titleVersions.set(file, marker);
      return after;
    });
  } catch (error) {
    undoRefresh?.();
    if (titleVersions.get(file) === marker) titleVersions.set(file, previous ?? {});
    throw error;
  } finally {
    marker.writing = false;
  }
}

/** Serialize vault writes, compare each preimage again at commit, and undo only our own changes. */
export function applyWikiEdits(app: App, input: readonly WikiChange[], assertCurrent?: () => void,
  beforeWrite?: () => Promise<void | (() => Promise<void>)>): Promise<void> {
  const edits = input.filter(e => e.before !== e.after);
  const run = async () => {
    if (!edits.length) return;
    const seen = new Set<string>();
    for (const edit of edits) {
      if (!safeNotePath(edit.path) || seen.has(edit.path)) throw new Error("整理计划含无效或重复路径：" + edit.path);
      seen.add(edit.path);
      const file = app.vault.getAbstractFileByPath(edit.path);
      if (file instanceof TFile && isGenericName(file.basename)) titleVersions.set(file, { ...titleVersions.get(file) });
    }
    for (const edit of edits) await assertBefore(app, edit);
    assertCurrent?.();
    const undoBackup = await beforeWrite?.();
    const written: WikiChange[] = [];
    try {
      assertCurrent?.();
      for (const edit of edits) {
        await writeOne(app, edit);
        written.push(edit);
      }
    } catch (error) {
      const conflicts: string[] = [];
      for (const item of written.reverse()) {
        try { await writeOne(app, { path: item.path, before: item.after, after: item.before }); }
        catch { conflicts.push(item.path); }
      }
      if (conflicts.length) throw new Error("写入中断，有新编辑的文件已保留，请核对：" + conflicts.join("、"));
      // Keep the new snapshot if rollback was incomplete. Otherwise keep the previous undo point.
      await undoBackup?.();
      throw error;
    }
  };
  const previous = jobs.get(app) ?? Promise.resolve();
  const job = previous.then(run, run);
  jobs.set(app, job);
  return job.finally(() => { if (jobs.get(app) === job) jobs.delete(app); });
}
