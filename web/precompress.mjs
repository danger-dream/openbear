import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

// The server sends file.br / file.gz in place of file when the browser accepts
// them. Plain-HTTP origins (a mesh address) are offered gzip only, never br.
const COMPRESSIBLE = /\.(?:js|mjs|css|wasm|json|svg|ttf|otf|webmanifest|map)$/i;
const MIN_BYTES = 1024;

// Above 1 MB, quality 10 is within ~2% of 11 in half the time; the editor's
// multi-megabyte workers set how long every build waits for this step.
const LARGE_BYTES = 1024 * 1024;

function compress(data) {
  const br = brotliCompressSync(data, {params: {
    [constants.BROTLI_PARAM_QUALITY]: data.length > LARGE_BYTES ? 10 : constants.BROTLI_MAX_QUALITY,
    [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
  }});
  const gz = gzipSync(data, {level: constants.Z_BEST_COMPRESSION});
  return {br: br.length < data.length ? br : null, gz: gz.length < data.length ? gz : null};
}

if (!isMainThread && parentPort) {
  parentPort.on("message", async (file) => {
    try {
      const {br, gz} = compress(await readFile(file));
      await Promise.all([br && writeFile(file + ".br", br), gz && writeFile(file + ".gz", gz)]);
      parentPort.postMessage({file});
    } catch (error) {
      parentPort.postMessage({file, error: String(error?.stack || error)});
    }
  });
}

async function listFiles(dir) {
  const files = [];
  for (const name of await readdir(dir, {recursive: true})) {
    if (!COMPRESSIBLE.test(name)) continue;
    const path = join(dir, name);
    const info = await stat(path);
    if (info.isFile() && info.size >= MIN_BYTES) files.push({path, size: info.size});
  }
  // Largest first, so the slowest file never starts last.
  return files.sort((a, b) => b.size - a.size).map((f) => f.path);
}

export async function precompressDir(dir) {
  const queue = await listFiles(dir);
  const count = queue.length;
  const workers = Math.max(1, Math.min(availableParallelism(), count, 16));
  await Promise.all(Array.from({length: workers}, () => new Promise((done, fail) => {
    const worker = new Worker(new URL(import.meta.url));
    const next = () => {
      const file = queue.shift();
      if (file) worker.postMessage(file);
      else worker.terminate().then(() => done(), fail);
    };
    worker.on("message", ({file, error}) => {
      if (error) {
        queue.length = 0;
        worker.terminate();
        fail(new Error(`precompress ${file}: ${error}`));
      } else next();
    });
    worker.on("error", fail);
    next();
  })));
  return count;
}

export function precompress() {
  return {
    name: "openbear-precompress",
    apply: "build",
    // closeBundle also runs on failed writes. Compress only complete output,
    // before the live output plugin can mark it ready for publication.
    writeBundle: {
      order: "post",
      sequential: true,
      async handler({dir}) {
        const started = Date.now();
        const count = await precompressDir(join(dir, "assets"));
        console.log(`precompressed ${count} assets in ${Date.now() - started} ms`);
      },
    },
  };
}
