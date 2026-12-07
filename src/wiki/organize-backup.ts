import { App, FileSystemAdapter, Platform, TFile } from "obsidian";
import { isRecord } from "../utils/records";
import { applyWikiEdits, safeNotePath, type WikiChange, type WikiEdit } from "./wiki-changes";

interface Entry {
  path: string;
  beforeHash: string | null;
  afterHash: string;
  // Undo the changed middle, retaining the common prefix and suffix on restricted devices.
  prefix: number;
  suffix: number;
  original: string;
}
interface Snapshot { version: 1; vault: string; time: string; entries: Entry[] }

export async function contentHash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
}

async function snapshotEntry(edit: WikiEdit, compact: boolean): Promise<Entry> {
  const before = edit.before ?? "";
  let prefix = 0, suffix = 0;
  if (compact) {
    const max = Math.min(before.length, edit.after.length);
    while (prefix < max && before[prefix] === edit.after[prefix]) prefix++;
    while (suffix < max - prefix && before[before.length - 1 - suffix] === edit.after[edit.after.length - 1 - suffix]) suffix++;
  }
  return { path: edit.path, beforeHash: edit.before === null ? null : await contentHash(before),
    afterHash: await contentHash(edit.after), prefix, suffix, original: before.slice(prefix, before.length - suffix) };
}

function vaultIdentity(app: App) {
  const adapter = app.vault.adapter;
  if (adapter instanceof FileSystemAdapter) return adapter.getBasePath();
  return app.vault.getName() + "/" + adapter.getResourcePath(app.vault.configDir).split("?")[0];
}

function parseSnapshot(raw: string, vault: string): Snapshot {
  const data: unknown = JSON.parse(raw);
  if (!isRecord(data) || data.version !== 1 || data.vault !== vault || typeof data.time !== "string" || !Array.isArray(data.entries)) {
    throw new Error("快照格式或所属笔记库不匹配。");
  }
  const entries: Entry[] = [];
  for (const value of data.entries as unknown[]) {
    if (!isRecord(value) || typeof value.path !== "string" || !safeNotePath(value.path) ||
      !(value.beforeHash === null || typeof value.beforeHash === "string") || typeof value.afterHash !== "string" ||
      typeof value.original !== "string" || typeof value.prefix !== "number" || typeof value.suffix !== "number" ||
      !Number.isSafeInteger(value.prefix) || !Number.isSafeInteger(value.suffix) || value.prefix < 0 || value.suffix < 0) {
      throw new Error("快照中有无效的文件记录。");
    }
    entries.push({ path: value.path, beforeHash: value.beforeHash, afterHash: value.afterHash,
      prefix: value.prefix, suffix: value.suffix, original: value.original });
  }
  return { version: 1, vault, time: data.time, entries };
}

async function deviceSnapshot(key: string, write?: string): Promise<string | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = window.indexedDB.open("pensea-wiki-recovery", 1);
    req.onupgradeneeded = () => { req.result.createObjectStore("latest"); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error("无法打开本机恢复存储。"));
  });
  try {
    return await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction("latest", write === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("latest");
      const req = write === undefined ? store.get(key) : store.put(write, key);
      tx.oncomplete = () => {
        const result: unknown = req.result;
        resolve(typeof result === "string" ? result : null);
      };
      tx.onabort = tx.onerror = () => reject(new Error("本机恢复快照读写失败，请检查可用空间。"));
    });
  } finally { db.close(); }
}

function codeIs(error: unknown, ...codes: string[]) {
  return isRecord(error) && typeof error.code === "string" && codes.includes(error.code);
}

async function diskStore(app: App) {
  if (Platform.isDesktop) {
    if (!Platform.isDesktopApp || !(app.vault.adapter instanceof FileSystemAdapter)) return null;
    const [fs, path, os] = await Promise.all([import("fs/promises"), import("path"), import("os")]);
    const vault = await fs.realpath(app.vault.adapter.getBasePath());
    const appData = os.platform() === "win32" ? ["AppData", "Local"] :
      os.platform() === "darwin" ? ["Library", "Application Support"] : [".local", "state"];
    const dir = path.join(os.homedir(), ...appData, "Pensea", "Backups", "Wiki", (await contentHash(vault)).slice(0, 24));
    const outside = (target: string) => {
      const rel = path.relative(vault, target);
      return path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep);
    };
    // Resolve the nearest existing ancestor before creating anything, including through symlinks.
    let parent = dir;
    for (;;) {
      try {
        const real = await fs.realpath(parent);
        if (!outside(path.resolve(real, path.relative(parent, dir)))) return null;
        break;
      } catch (error) {
        if (!codeIs(error, "ENOENT") || path.dirname(parent) === parent) throw error;
        parent = path.dirname(parent);
      }
    }
    return { fs, path, dir };
  }
  return null;
}

export async function saveOrganizationBackup(app: App, edits: readonly WikiEdit[]): Promise<string> {
  const vault = vaultIdentity(app);
  const time = new Date().toISOString();
  try {
    const disk = await diskStore(app);
    if (disk) {
      await disk.fs.mkdir(disk.dir, { recursive: true, mode: 0o700 });
      const file = disk.path.join(disk.dir, time.replace(/:/g, "-") + "-" + crypto.randomUUID() + ".json");
      const snapshot: Snapshot = { version: 1, vault, time, entries: await Promise.all(edits.map(e => snapshotEntry(e, false))) };
      const serialized = JSON.stringify(snapshot);
      const pending = file + ".part";
      await disk.fs.writeFile(pending, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
      if (await disk.fs.readFile(pending, "utf8") !== serialized) throw new Error("本机备份校验失败。");
      await disk.fs.rename(pending, file);
      return file;
    }
  } catch (error) {
    if (!codeIs(error, "EACCES", "EPERM", "EROFS")) throw error;
  }
  const snapshot: Snapshot = { version: 1, vault, time, entries: await Promise.all(edits.map(e => snapshotEntry(e, true))) };
  const serialized = JSON.stringify(snapshot);
  await deviceSnapshot(vault, serialized);
  if (await deviceSnapshot(vault) !== serialized) throw new Error("本机恢复快照校验失败。");
  return "此设备的最近一次恢复快照";
}

export async function latestOrganizationBackup(app: App): Promise<Snapshot | null> {
  const vault = vaultIdentity(app);
  let diskCopy: Snapshot | null = null;
  try {
    const disk = await diskStore(app);
    if (disk) {
      const names = (await disk.fs.readdir(disk.dir)).filter(name => /^\d{4}-[\w.-]+\.json$/.test(name)).sort();
      const name = names.pop();
      if (name) diskCopy = parseSnapshot(await disk.fs.readFile(disk.path.join(disk.dir, name), "utf8"), vault);
    }
  } catch (error) { if (!codeIs(error, "ENOENT", "EACCES", "EPERM", "EROFS")) throw error; }
  let raw: string | null;
  try { raw = await deviceSnapshot(vault); }
  catch (error) { if (diskCopy) return diskCopy; throw error; }
  const device = raw ? parseSnapshot(raw, vault) : null;
  return device && (!diskCopy || device.time > diskCopy.time) ? device : diskCopy;
}

export async function restoreOrganizationBackup(app: App, snapshot: Snapshot): Promise<number> {
  if (snapshot.vault !== vaultIdentity(app)) throw new Error("这个恢复快照属于其他笔记库。");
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
