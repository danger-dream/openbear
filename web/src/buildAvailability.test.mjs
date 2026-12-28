import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";
import {brotliDecompressSync, gunzipSync} from "node:zlib";
import {build} from "vite";
import config from "../vite.config.js";

// Exercise Vite's actual prepareOutDir, public copy, Rollup hooks and compression
// on a tiny entry without compiling App.vue or invoking npm's version bump.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "openbear output-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const write = (file, data) => {
    mkdirSync(dirname(join(root, file)), {recursive: true});
    writeFileSync(join(root, file), data);
  };
  const read = file => readFileSync(join(root, "dist", file), "utf8");
  write("index.html", '<!doctype html><html><head></head><body><script type="module" src="/entry.js"></script></body></html>');
  write("public/manifest.webmanifest", "new manifest");
  write("dist/index.html", "old entry");
  write("dist/build-info.json", "old identity");
  write("dist/manifest.webmanifest", "old manifest");
  for (const suffix of ["", ".br", ".gz"]) write(`dist/assets/lazy-ABCD1234.js${suffix}`, `legacy${suffix}`);
  const old = () => {
    assert.equal(read("index.html"), "old entry");
    assert.equal(read("build-info.json"), "old identity");
    assert.equal(read("manifest.webmanifest"), "old manifest");
    assert.equal(read("assets/lazy-ABCD1234.js"), "legacy");
  };
  const run = (id, hooks = {}, options = {}) => {
    write("entry.js", `console.log(__OPENBEAR_BUILD_ID__, "${id.repeat(2000)}");`);
    return build({
      root, configFile: false, envFile: false, logLevel: "silent", define: config.define,
      plugins: [config.plugins.filter(p => p.name?.startsWith("openbear-") && p.name !== "openbear-preload-app"),
        {name: "observe-build", ...hooks}],
      build: {...config.build, minify: false, reportCompressedSize: false, ...options},
    });
  };
  return {root, read, write, run, old};
}

function checkBuild(dir) {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const {buildId} = JSON.parse(readFileSync(join(dir, "build-info.json"), "utf8"));
  assert.ok(html.includes(buildId));
  assert.equal(readFileSync(join(dir, "assets/build-id.txt"), "utf8"), buildId);
  const entry = /src="\/(assets\/[^"/]+\.js)"/.exec(html)[1];
  const script = readFileSync(join(dir, entry));
  assert.ok(script.includes(buildId));
  assert.deepEqual(brotliDecompressSync(readFileSync(join(dir, entry + ".br"))), script);
  assert.deepEqual(gunzipSync(readFileSync(join(dir, entry + ".gz"))), script);
  return entry;
}

test("live build keeps the old entry through compression and retains one previous asset generation", async t => {
  const f = fixture(t);
  f.write("public/assets/pwa/manifest.webmanifest", "small");
  f.write("dist/assets/pwa/manifest.webmanifest", "previous");
  f.write("dist/assets/pwa/manifest.webmanifest.br", "obsolete");
  let staged, checked = false;
  await f.run("first", {
    generateBundle() { f.old(); }, // after Vite emptied the output and copied public/
    writeBundle({dir}) { staged = dir; },
    closeBundle() {
      if (!staged) return;
      f.old();
      checkBuild(staged);
      checked = true;
    },
  });
  assert.ok(checked);
  assert.equal(existsSync(staged), false);
  const first = checkBuild(join(f.root, "dist"));
  assert.equal(f.read("assets/pwa/manifest.webmanifest"), "small");
  assert.ok(!existsSync(join(f.root, "dist/assets/pwa/manifest.webmanifest.br")));
  assert.equal(f.read("manifest.webmanifest"), "new manifest");
  for (const suffix of ["", ".br", ".gz"]) assert.equal(f.read(`assets/lazy-ABCD1234.js${suffix}`), `legacy${suffix}`);
  await f.run("second");
  const second = checkBuild(join(f.root, "dist"));
  assert.notEqual(first, second);
  for (const suffix of ["", ".br", ".gz"]) {
    assert.ok(existsSync(join(f.root, "dist", first + suffix)));
    assert.ok(!existsSync(join(f.root, "dist/assets/lazy-ABCD1234.js" + suffix)));
  }
  const marker = JSON.parse(f.read(".openbear-assets.json"));
  assert.ok(marker.active.includes(second.slice("assets/".length)));
  assert.ok(marker.retained.includes(first.slice("assets/".length)));
});

test("a failed generation or compression never promotes partial output when Rollup closes the bundle", async t => {
  const f = fixture(t);
  const before = readdirSync(f.root);
  await assert.rejects(f.run("bad", {generateBundle() { throw new Error("failed generation"); }}), /failed generation/);
  f.old();
  await assert.rejects(f.run("bad", {
    writeBundle({dir}) { renameSync(join(dir, "assets"), join(dir, "missing")); },
  }), /ENOENT/);
  f.old();
  await assert.rejects(f.run("bad", {
    writeBundle({dir}) { writeFileSync(join(dir, "build-info.json"), '{"buildId":"wrong"}'); },
  }), /Mismatched frontend/);
  f.old();
  assert.deepEqual(readdirSync(f.root).filter(name => name !== "entry.js"), before);
});

test("overlapping live builds cannot clear or publish over each other's output", async t => {
  const f = fixture(t);
  await f.run("first", {async generateBundle() {
    await assert.rejects(f.run("second"), /already in progress/);
    f.old();
  }});
  const entry = checkBuild(join(f.root, "dist"));
  assert.ok(f.read(entry).includes("firstfirst"));
});

test("an explicit release outDir is clean, precompressed and independent of live dist", async t => {
  const f = fixture(t);
  f.write("out/dist/assets/obsolete-12345678.js", "obsolete");
  f.write("out/dist/.openbear-assets.json", "obsolete");
  const outDir = join(f.root, "out/dist");
  await f.run("release", {}, {outDir});
  f.old();
  checkBuild(outDir);
  assert.ok(!existsSync(join(outDir, "assets/obsolete-12345678.js")));
  assert.ok(!existsSync(join(outDir, ".openbear-assets.json")));
});
