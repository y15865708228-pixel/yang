const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

class TFolder {
  constructor(path, children = []) { this.path = path; this.children = children; }
  get name() { return path.posix.basename(this.path); }
}
class TFile {
  constructor(path) { this.path = path; }
  get name() { return path.posix.basename(this.path); }
  get basename() { return path.posix.basename(this.path, ".md"); }
}
const obsidian = {
  Plugin: class {}, PluginSettingTab: class {}, ItemView: class {}, Modal: class {},
  FuzzySuggestModal: class {}, Notice: class {}, TFile, TFolder, addIcon() {},
};
const bundle = buildSync({
  stdin: {
    resolveDir: path.join(__dirname, ".."),
    contents: `
      export { default as Plugin } from "./src/main";
      export * from "./src/srs/review-scheduler";
      export { ReviewModal } from "./src/srs/review-modal";
    `,
  },
  write: false, bundle: true, format: "cjs", platform: "node", external: ["obsidian"],
});
const entry = { exports: {} };
compileFunction(bundle.outputFiles[0].text, ["module", "exports", "require"])(
  entry, entry.exports, name => name === "obsidian" ? obsidian : require(name),
);
const { Plugin, ReviewModal, getSRSData, buildReviewQueue, applyReview } = entry.exports;

async function openVault(data, notes = []) {
  let stored = structuredClone(data);
  let writes = 0;
  const events = {};
  const plugin = new Plugin();
  plugin.loadData = async () => structuredClone(stored);
  plugin.saveData = async data => { stored = structuredClone(data); writes++; };
  const app = plugin.app = {
    vault: {
      on(event, fn) { events[event] = fn; },
      getMarkdownFiles: () => notes,
      cachedRead: async file => file.content,
    },
    metadataCache: { getFileCache: () => ({ frontmatter: { stage: "学习" } }) },
    workspace: { on() {} },
  };
  for (const method of ["registerView", "registerEvent", "addCommand", "addSettingTab", "addRibbonIcon"]) {
    plugin[method] = () => {};
  }
  await plugin.onload();
  return {
    plugin, stored: () => structuredClone(stored), writes: () => writes,
    queue: async () => buildReviewQueue(app, plugin.settings, await getSRSData(plugin)),
    rename(file, newPath) {
      const oldPath = file.path;
      file.path = newPath;
      events.rename(file, oldPath);
    },
  };
}

function review(filePath, changes = {}) {
  return {
    filePath, repetitions: 5, easeFactor: 2.25, interval: 23,
    lastReview: "2026-03-01", nextReview: "2099-03-24", extensionField: [7, 8],
    ...changes,
  };
}

test("folder and consecutive note moves preserve legacy record fields and exact flashcard IDs", async () => {
  const original = "A/组#1/卡#片.md";
  const neighbor = "AA/组#1/卡#片.md";
  const unrelated = { keep: "other plugin data" };
  const data = {
    srsData: {
      [original]: review(original), [original + "#s"]: review(original, { repetitions: 4 }),
      [original + "#t"]: review(original, { interval: 18 }), [neighbor]: review(neighbor),
    }, unrelated,
  };
  const vault = await openVault(data);
  const file = new TFile(original);
  const subfolder = new TFolder("A/组#1", [file]);
  const folder = new TFolder("A", [subfolder]);
  vault.rename(folder, "搬迁");
  vault.rename(subfolder, "搬迁/组#1");
  vault.rename(file, "搬迁/组#1/卡#片.md");
  vault.rename(file, "搬迁/组#1/更名.md");
  vault.rename(file, "终点/资料.md");
  const reviews = await getSRSData(vault.plugin);
  assert.deepEqual(reviews, {
    [file.path]: review(file.path), [file.path + "#s"]: review(file.path, { repetitions: 4 }),
    [file.path + "#t"]: review(file.path, { interval: 18 }), [neighbor]: review(neighbor),
  });
  assert.deepEqual(vault.stored().unrelated, unrelated);
  const writes = vault.writes();
  vault.rename(new TFile("untracked.md"), "other.md");
  await getSRSData(vault.plugin);
  assert.equal(vault.writes(), writes);
});

test("score, rename and score from an already open flashcard review join the same history", async () => {
  const file = new TFile("old.md");
  file.content = "---\nstage: 学习\n---\n甲::一\n乙::二";
  const vault = await openVault({ srsData: {} }, [file]);
  const [first, second] = await vault.queue();
  const oldPath = file.path;
  const pending = applyReview(vault.plugin, first.cardId, oldPath, 4);
  const preMoveId = first.cardId;
  const secondId = second.cardId;
  vault.rename(file, "新/名#称.md");
  const modal = new ReviewModal(vault.plugin.app, vault.plugin, [first], () => {});
  modal.showCard = () => {};
  const buttons = {};
  const row = { createEl(tag, options) {
    return { createDiv() {}, addEventListener(event, action) { buttons[options.cls] = action; } };
  } };
  modal.showRatingButtons({ createDiv: () => row }, first);
  await buttons["rating-btn good"]();
  await pending;
  const reviews = await getSRSData(vault.plugin);
  const expectedId = file.path + preMoveId.slice(oldPath.length);
  assert.deepEqual(Object.keys(reviews), [expectedId]);
  assert.equal(reviews[expectedId].repetitions, 2);
  assert.equal(reviews[expectedId].interval, 6);
  assert.equal(reviews[expectedId].filePath, file.path);
  const reopened = await openVault(vault.stored(), [file]);
  const remaining = await reopened.queue();
  assert.deepEqual(remaining.map(card => card.cardId), [file.path + secondId.slice(oldPath.length)]);
});

test("an existing destination history is retained separately when its card key is reused", async () => {
  const source = "之前.md", destination = "复用.md";
  const stale = review(destination, { repetitions: 1, interval: 1 });
  const vault = await openVault({ srsData: { [source]: review(source), [destination]: stale } });
  vault.rename(new TFile(source), destination);
  assert.deepEqual(await getSRSData(vault.plugin), { [destination]: review(destination) });
  assert.deepEqual(vault.stored().srsRenameConflicts, [{ cardId: destination, review: stale }]);
});

test("an ungraded note reusing a deleted note's path starts with its own empty history", async () => {
  const destination = "已删除的笔记.md";
  const stale = review(destination);
  const file = new TFile("未评分.md");
  file.content = "---\nstage: 学习\n---\n整篇复习";
  const vault = await openVault({ srsData: { [destination]: stale } }, [file]);
  vault.rename(file, destination);
  const [card] = await vault.queue();
  assert.equal(card.reviewData.repetitions, 0);
  assert.deepEqual(await getSRSData(vault.plugin), {});
  assert.deepEqual(vault.stored().srsRenameConflicts, [{ cardId: destination, review: stale }]);
});

for (const order of ["root first", "children first"]) {
  test(`folder, nested folder, and file notifications (${order}) detach only the previous occupant's cards`, async () => {
    const oldPath = "A/N/file.md", newPath = "B/N/file.md";
    const file = new TFile(oldPath);
    const nested = new TFolder("A/N", [file]);
    const root = new TFolder("A", [nested]);
    const own = review(oldPath, { repetitions: 7 });
    const stale = review(newPath, { repetitions: 2 });
    const vault = await openVault({ srsData: {
      [oldPath + "#known"]: own,
      [newPath + "#fresh"]: stale,
      [newPath + "#known"]: stale,
    } }, [file]);
    const events = [[root, "B"], [nested, "B/N"], [file, newPath]];
    if (order === "children first") events.reverse();
    for (const [item, dest] of events) vault.rename(item, dest);
    assert.deepEqual(await getSRSData(vault.plugin), { [newPath + "#known"]: { ...own, filePath: newPath } });
    assert.deepEqual(vault.stored().srsRenameConflicts, [
      { cardId: newPath + "#fresh", review: stale }, { cardId: newPath + "#known", review: stale },
    ]);
    assert.equal(vault.writes(), 1);
  });
}

test("a future-due file renamed midway through a queue scan stays out of the queue", async () => {
  const first = new TFile("first.md");
  const second = new TFile("second.md");
  first.content = second.content = "---\nstage: 学习\n---\n整篇复习";
  const vault = await openVault({
    srsData: { [first.path]: review(first.path), [second.path]: review(second.path) },
  }, [first, second]);
  const initialRead = vault.plugin.app.vault.cachedRead;
  vault.plugin.app.vault.cachedRead = async file => {
    if (file === first) vault.rename(second, "归档/新笔记名.md");
    return initialRead(file);
  };
  assert.deepEqual(await vault.queue(), []);
  assert.deepEqual((await getSRSData(vault.plugin))[second.path], review(second.path));
});

test("a read overtaken by a queued rename re-reads the committed review paths", async () => {
  const file = new TFile("before.md");
  const vault = await openVault({ srsData: { [file.path]: review(file.path) } });
  const read = vault.plugin.loadData;
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  vault.plugin.loadData = async () => {
    vault.plugin.loadData = read;
    const stale = await read();
    started();
    await paused;
    return stale;
  };
  const pending = getSRSData(vault.plugin);
  await reading;
  vault.rename(file, "after.md");
  resume();
  assert.deepEqual(await pending, { [file.path]: review(file.path) });
});
