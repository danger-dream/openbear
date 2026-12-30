import {randomUUID} from "node:crypto";
import {copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {dirname, join, relative, resolve} from "node:path";

const INDEX = "index.html", INFO = "build-info.json", MARKER = ".openbear-assets.json";

// One writer per live dist. Announce our own unique directory before looking
// for other writers; a losing build can only ever clean up its own output.
function claim(stage) {
  const root = dirname(stage);
  mkdirSync(stage, {recursive: true});
  for (const name of readdirSync(root)) {
    const pid = /^\.dist-build-(\d+)-[\da-f-]{36}$/.exec(name)?.[1];
    if (!pid || join(root, name) === stage) continue;
    try {
      process.kill(Number(pid), 0); // liveness probe, no signal sent
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      rmSync(join(root, name), {recursive: true, force: true});
      continue;
    }
    throw new Error(`Frontend build already in progress (pid ${pid})`);
  }
}

// Marker paths are relative to assets/ and use URL separators on all hosts.
function files(dir, prefix = "") {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = prefix + entry.name;
    if (entry.isDirectory()) return files(join(dir, entry.name), path + "/");
    if (!entry.isFile()) throw new Error(`Unexpected build output: ${path}`);
    return [path];
  });
}

function publish(stage, dist, expected) {
  const incoming = new Set(files(stage));
  const {buildId} = JSON.parse(readFileSync(join(stage, INFO), "utf8"));
  if (!buildId || !readFileSync(join(stage, INDEX), "utf8").includes(buildId)) throw new Error("Mismatched frontend entry and build identity");
  mkdirSync(dist, {recursive: true});
  if (!lstatSync(dist).isDirectory()) throw new Error(`Expected directory: ${dist}`);
  const current = new Set(files(dist));
  const assets = names => [...names].filter(name => name.startsWith("assets/")).map(name => name.slice(7)).sort();
  const active = assets(incoming);
  const previous = assets(current);
  // Same contract as scripts/release_validation.py: retain only the previous
  // active files, including lazy chunks and their .br/.gz representations.
  let prior;
  try { prior = JSON.parse(readFileSync(join(dist, MARKER), "utf8")); } catch { /* legacy dist */ }
  const old = new Set(Array.isArray(prior?.active) ? prior.active : previous);
  // Repairing the same prepared bundle is not a new asset generation. If
  // the previous writer already committed its marker, keep its retained set.
  if (expected === buildId && Array.isArray(prior?.active) && Array.isArray(prior.retained)
      && prior.active.length === active.length && active.every((name, i) => name === prior.active[i])) {
    for (const name of prior.retained) old.add(name);
  }
  const replaced = name => incoming.has("assets/" + name.replace(/\.(br|gz)$/, ""));
  const retained = previous.filter(name => old.has(name) && !replaced(name));
  const keep = new Set([...active, ...retained]);
  writeFileSync(join(stage, MARKER), JSON.stringify({schema: 1, active, retained}) + "\n");

  // Same-filesystem renames never truncate a file being served. Do all
  // directory preparation before touching the live files, then switch HTML
  // last, immediately after the small version handshake.
  for (const name of [...incoming, MARKER]) {
    const target = join(dist, name);
    if (!current.has(name) && existsSync(target)) throw new Error(`Expected a file: ${target}`);
    mkdirSync(dirname(target), {recursive: true});
  }
  const move = name => renameSync(join(stage, name), join(dist, name));
  const info = join(dist, INFO);
  const previousInfo = existsSync(info) ? readFileSync(info) : null;
  // A stable public URL may now be too small to compress. Retire any stale
  // encoding before that URL changes, leaving the plain file available.
  for (const name of previous) if (!keep.has(name) && replaced(name)) rmSync(join(dist, "assets", name));
  for (const name of incoming) if (name !== INDEX && name !== INFO && name !== MARKER) move(name);
  move(INFO);
  try {
    move(INDEX);
  } catch (error) {
    if (previousInfo) {
      writeFileSync(join(stage, INFO), previousInfo);
      move(INFO);
    } else rmSync(info);
    throw error;
  }

  // Cleanup cannot invalidate a committed build. Delete only paths seen on
  // disk, never arbitrary paths read from a previous installation's marker.
  try {
    move(MARKER);
    for (const name of previous) if (!keep.has(name) && !replaced(name)) rmSync(join(dist, "assets", name));
  } catch (error) {
    console.warn("Frontend asset cleanup failed:", error.message);
  }
}

// publish() uses renames, so old links remain valid until the client pointer commits.
function publishTogether(stage, dist, commit, expected) {
  const backup = stage + '-prior';
  const prior = new Set(existsSync(dist) ? files(dist) : []);
  let restored = true;
  try {
    for (const name of prior) {
      const saved = join(backup, name);
      mkdirSync(dirname(saved), {recursive: true});
      try { linkSync(join(dist, name), saved); }
      catch { copyFileSync(join(dist, name), saved); }
    }
    try {
      publish(stage, dist, expected);
      commit();
    } catch (error) {
      restored = false;
      const restore = name => { if (prior.has(name)) renameSync(join(backup, name), join(dist, name)); };
      for (const name of prior) if (name !== INDEX && name !== INFO) restore(name);
      restore(INFO);
      restore(INDEX);
      if (existsSync(dist)) {
        for (const name of files(dist)) if (!prior.has(name)) rmSync(join(dist, name));
      }
      restored = true;
      throw error;
    }
  } finally {
    if (restored) {
      try { rmSync(backup, {recursive: true, force: true}); }
      catch (error) { console.warn('Cannot remove previous build links:', error.message); }
    } else console.error(`Previous frontend preserved in ${backup}`);
  }
}

export function publishPrepared(source, expected, root = process.cwd(), commit) {
  const dist = resolve(root, "dist");
  const stage = resolve(root, `.dist-build-${process.pid}-${randomUUID()}`);
  try {
    claim(stage);
    const info = join(dist, INFO);
    const live = existsSync(info) ? JSON.parse(readFileSync(info, "utf8")).buildId : "";
    if (live !== expected) throw new Error("Frontend changed during desktop build");
    if (!lstatSync(source).isDirectory()) throw new Error("Expected a prepared frontend");
    cpSync(source, stage, {recursive: true});
    if (commit) publishTogether(stage, dist, commit, expected);
    else publish(stage, dist, expected);
  } finally {
    try { rmSync(stage, {recursive: true, force: true}); }
    catch (error) { console.warn(`Cannot remove ${stage}: ${error.message}`); }
  }
}

export const buildOutput = {
  name: "openbear-build-output",
  apply: "build",
  enforce: "post",
  config({root = process.cwd(), build = {}}) {
    const dist = resolve(root, "dist");
    // Release builds use a separate --outDir. Let Vite clean and populate it
    // normally; neither retained assets nor local state belong in a package.
    if (build.write === false || relative(dist, resolve(root, build.outDir ?? "dist"))) return;
    const stage = resolve(root, `.dist-build-${process.pid}-${randomUUID()}`);
    return {build: {outDir: stage}, openbearOutput: {stage, dist}};
  },
  applyToEnvironment({config}) {
    if (!config.openbearOutput) return false;
    const {stage, dist} = config.openbearOutput;
    let ready = false;
    return {
      name: "openbear-publish-output",
      buildStart() { claim(stage); },
      // Rollup still closes a bundle if generation, writing or compression
      // failed. Only a successful final write hook arms the commit.
      writeBundle: {order: "post", sequential: true, handler() { ready = true; }},
      closeBundle: {
        order: "post", sequential: true,
        handler(error) {
          try {
            if (ready && !error) publish(stage, dist);
          } finally {
            ready = false;
            try { rmSync(stage, {recursive: true, force: true}); }
            catch (cleanupError) { console.warn(`Cannot remove ${stage}: ${cleanupError.message}`); }
          }
        },
      },
    };
  },
};
