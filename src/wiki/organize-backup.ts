import { App, TFile } from "obsidian";
import type { PenseaPlugin } from "../types";
import { isRecord } from "../utils/records";
import { applyWikiEdits, safeNotePath, type WikiChange, type WikiEdit } from "./wiki-changes";

interface Entry {
  path: string;
  beforeHash: string | null;
  afterHash: string;
  // Store only the changed middle. Restore the shared prefix and suffix from the verified current file.
  prefix: number;
  suffix: number;
  original: string;
}
interface Snapshot { version: 1; vault: string; time: string; entries: Entry[] }

export async function contentHash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
}

async function snapshotEntry(edit: WikiEdit): Promise<Entry> {
  const before = edit.before ?? "";
  let prefix = 0, suffix = 0;
  const max = Math.min(before.length, edit.after.length);
  while (prefix < max && before[prefix] === edit.after[prefix]) prefix++;
  while (suffix < max - prefix && before[before.length - 1 - suffix] === edit.after[edit.after.length - 1 - suffix]) suffix++;
  return { path: edit.path, beforeHash: edit.before === null ? null : await contentHash(before),
    afterHash: await contentHash(edit.after), prefix, suffix, original: before.slice(prefix, before.length - suffix) };
}

const recoveryKey = "wikiRecovery";
const digest = /^[a-f0-9]{64}$/;

function parseSnapshot(data: unknown, vault: string): Snapshot {
  if (!isRecord(data) || data.version !== 1 || data.vault !== vault || typeof data.time !== "string" ||
      !Number.isFinite(Date.parse(data.time)) || !Array.isArray(data.entries)) {
    throw new Error("快照格式或所属笔记库不匹配。");
  }
  const entries: Entry[] = [];
  for (const value of data.entries as unknown[]) {
    if (!isRecord(value) || typeof value.path !== "string" || !safeNotePath(value.path) ||
      !(value.beforeHash === null || (typeof value.beforeHash === "string" && digest.test(value.beforeHash))) ||
      typeof value.afterHash !== "string" || !digest.test(value.afterHash) ||
      typeof value.original !== "string" || typeof value.prefix !== "number" || typeof value.suffix !== "number" ||
      !Number.isSafeInteger(value.prefix) || !Number.isSafeInteger(value.suffix) || value.prefix < 0 || value.suffix < 0) {
      throw new Error("快照中有无效的文件记录。");
    }
    entries.push({ path: value.path, beforeHash: value.beforeHash, afterHash: value.afterHash,
      prefix: value.prefix, suffix: value.suffix, original: value.original });
  }
  return { version: 1, vault, time: data.time, entries };
}

export async function saveOrganizationBackup(app: App, plugin: PenseaPlugin, edits: readonly WikiEdit[]): Promise<() => Promise<void>> {
  const snapshot: Snapshot = {
    version: 1, vault: app.vault.getName(), time: new Date().toISOString(),
    entries: await Promise.all(edits.map(snapshotEntry)),
  };
  // Share the plugin's serialized save queue with settings, review history and embeddings.
  let previous: unknown;
  await plugin.updatePluginData(data => {
    previous = data[recoveryKey];
    data[recoveryKey] = snapshot;
  });
  const expected = JSON.stringify(snapshot);
  const undo = () => plugin.updatePluginData(data => {
    if (JSON.stringify(data[recoveryKey]) !== expected) return false;
    if (previous === undefined) delete data[recoveryKey];
    else data[recoveryKey] = previous;
  });
  try {
    const saved = await latestOrganizationBackup(app, plugin);
    if (JSON.stringify(saved) !== expected) throw new Error("整理快照校验失败，未开始写入笔记。");
  } catch (error) {
    await undo();
    throw error;
  }
  return undo;
}

export async function latestOrganizationBackup(app: App, plugin: PenseaPlugin): Promise<Snapshot | null> {
  const snapshot = (await plugin.readPluginData())?.[recoveryKey];
  return snapshot == null ? null : parseSnapshot(snapshot, app.vault.getName());
}

export async function restoreOrganizationBackup(app: App, snapshot: Snapshot): Promise<number> {
  if (snapshot.vault !== app.vault.getName()) throw new Error("这个恢复快照属于其他笔记库。");
  const edits: WikiChange[] = [];
  for (const item of snapshot.entries) {
    const file = app.vault.getAbstractFileByPath(item.path);
    if (file && !(file instanceof TFile)) throw new Error("恢复路径被占用：" + item.path);
    const current = file ? await app.vault.read(file) : null;
    const hash = current === null ? null : await contentHash(current);
    if (hash === item.beforeHash) continue; // Includes interrupted batches that never reached this file.
    if (hash !== item.afterHash || current === null) throw new Error("整理后有新编辑，已保留：" + item.path);
    const original = item.beforeHash === null ? null :
      current.slice(0, item.prefix) + item.original + current.slice(current.length - item.suffix);
    if (original !== null && await contentHash(original) !== item.beforeHash) throw new Error("快照校验失败：" + item.path);
    edits.push({ path: item.path, before: current, after: original });
  }
  await applyWikiEdits(app, edits);
  return edits.length;
}
