const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const test = require("node:test");

const read = filename => readFileSync(resolve(__dirname, "..", filename), "utf8");

test("community preview accepts the manifest version and all release metadata agrees", () => {
  const manifest = JSON.parse(read("manifest.json"));
  const versions = JSON.parse(read("versions.json"));
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  const numericVersion = /^\d+\.\d+\.\d+$/;
  assert.match(manifest.version, numericVersion, "manifest version must contain three numeric components");
  assert.match(manifest.minAppVersion, numericVersion);
  assert.equal(versions[manifest.version], manifest.minAppVersion);
  assert.equal(pkg.version, manifest.version);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
});

test("shipped CSS avoids :has() selectors", () => {
  // Ignore comments and quoted strings, including attribute values or generated content.
  const css = read("styles.css").replace(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, " ");
  assert.doesNotMatch(css, /:has\(/i);
});
