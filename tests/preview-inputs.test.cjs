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

test("template date formatting type-checks when the reviewer has no host Moment typings", () => {
  const ts = require("typescript");
  const root = resolve(__dirname, "..");
  const { options } = ts.parseJsonConfigFileContent(JSON.parse(read("tsconfig.json")), ts.sys, root);
  const compilerOptions = { ...options, noEmit: true, skipLibCheck: true };
  const host = ts.createCompilerHost(compilerOptions);
  const sdk = require.resolve("obsidian/obsidian.d.ts");
  let simulated = false;
  host.readFile = filename => {
    const source = ts.sys.readFile(filename);
    if (resolve(filename) !== sdk) return source;
    const declaration = "export const moment: typeof Moment;";
    assert.ok(source.includes(declaration), "Update the host Moment fixture for this SDK");
    simulated = true;
    return source.replace(declaration, "export const moment: unknown;");
  };
  const inputs = ["src/init/templates.ts", "src/markdown.d.ts"].map(name => resolve(root, name));
  const program = ts.createProgram(inputs, compilerOptions, host);
  const errors = ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  assert.ok(simulated, "Expected the compiler to read the host Moment fixture");
  assert.deepEqual(errors, []);
});

test("the bundled plugin graph imports no Node runtime modules", () => {
  const { buildSync } = require("esbuild");
  const { isBuiltin } = require("node:module");
  const result = buildSync({
    absWorkingDir: resolve(__dirname, ".."), entryPoints: ["src/main.ts"],
    write: false, bundle: true, minify: true, format: "cjs", platform: "browser",
    packages: "external", loader: { ".md": "text" }, metafile: true,
  });
  const deps = Object.values(result.metafile.outputs).flatMap(o => o.imports.map(i => i.path));
  assert.ok(deps.includes("obsidian"));
  assert.deepEqual(deps.filter(isBuiltin), []);
});
