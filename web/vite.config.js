import { build, defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createBuildInfo } from "./buildIdentity.mjs";
import { precompress } from "./precompress.mjs";
import { buildOutput } from "./buildOutput.mjs";
import { createRequire } from 'node:module';
const {desktopSurface} = createRequire(import.meta.url)('./desktopFiles.cjs');
import { globalComponents } from "./globalComponents.mjs";

const webRoot = fileURLToPath(new URL(".", import.meta.url));
const buildInfo = createBuildInfo(webRoot);

// Android OS and browser versions are independent. Chrome 87 is an explicit
// older-engine build target, not a claim about every Android 11 installation.
export const browserTargets = ["safari15", "chrome87"];

// Monaco has its own dynamic language imports. Do not let its manual chunk
// absorb Vite's shared preload helper: that would make every lazy page (and
// the chat entry itself) statically import the full editor again.
export function manualChunk(id) {
  // Keep API patches independent and ahead of vendor evaluation. Shared CJS
  // helpers must not pull vendor/Monaco back into this compatibility chunk.
  if (id.includes("/node_modules/core-js/") || id.endsWith("/src/browserCompatibility.js") || id === "\0commonjsHelpers.js") return "compatibility";
  if (id === "\0vite/preload-helper.js") return "vendor";
  if (id.includes("/node_modules/monaco-editor/") && !id.includes("?worker")) return "monaco";
  if (/\/node_modules\/(?:vue|element-plus)\//.test(id)) return "vendor";
}

// Gateway visitors have no application session. Keep their two public files
// independent of the console bundle, its bootstrap and its private asset URLs.
export async function buildGuest() {
  const {output} = await build({
    root: webRoot, configFile: false, publicDir: false, logLevel: "warn", plugins: [vue()],
    build: {
      write: false, target: browserTargets, cssTarget: browserTargets, cssCodeSplit: false,
      rollupOptions: {
        input: `${webRoot}src/innerApps/share/guestEntry.js`,
        output: {inlineDynamicImports: true, entryFileNames: "guest.js", assetFileNames: "guest.[ext]"},
      },
    },
  });
  if (output.map(item => item.fileName).sort().join() !== "guest.css,guest.js") throw new Error("Expected a standalone visitor bundle");
  return output;
}

const buildIdentity = {
  name: "openbear-build-identity",
  transformIndexHtml() {
    return [{tag: "meta", attrs: {name: "openbear-build", content: buildInfo.buildId}, injectTo: "head"}];
  },
  async generateBundle() {
    for (const asset of await buildGuest()) {
      this.emitFile({type: "asset", fileName: `inner-apps/${asset.fileName}`, source: asset.type === "chunk" ? asset.code : asset.source});
    }
    // Source edits for built-in views must work in installations without web/src.
    for (const name of ['breakdown', 'compare', 'trend', 'relation', 'chart', 'styles', 'localSdk']) {
      this.emitFile({type: 'asset', fileName: `inner-apps/${name}.js`, source: readFileSync(`${webRoot}src/innerApps/render/${name}.js`)});
    }
    this.emitFile({type: 'asset', fileName: 'inner-apps/tableValues.js', source: readFileSync(`${webRoot}src/tableValues.js`)});
    this.emitFile({type: "asset", fileName: "build-info.json", source: JSON.stringify(buildInfo) + "\n"});
    this.emitFile({type: "asset", fileName: "assets/build-id.txt", source: buildInfo.buildId});
  },
};

// @novnc/novnc 1.7.0 has a single top-level await in core/util/browser.js to probe
// WebCodecs H.264 decode support. Resolving it asynchronously keeps browserTargets
// (safari15 / chrome87) compatible without blocking module evaluation.
const noVncCompat = {
  name: "openbear-novnc-compat",
  transform(code, id) {
    if (id.includes("/@novnc/novnc/") && id.endsWith("/core/util/browser.js") && code.includes("await _checkWebCodecsH264DecodeSupport()")) {
      return {
        code: code.replace(
          "supportsWebCodecsH264Decode = await _checkWebCodecsH264DecodeSupport();",
          "_checkWebCodecsH264DecodeSupport().then(v => { supportsWebCodecsH264Decode = v; }).catch(() => {});",
        ),
        map: null,
      };
    }
    if (id.includes("/@novnc/novnc/") && id.endsWith("/core/util/cursor.js") && code.includes("this._target.style.cursor = 'none';")) {
      return {
        code: code.replace("this._target.style.cursor = 'none';", "this._target.style.cursor = 'default';"),
        map: null,
      };
    }
  },
};

// Installed updaters check every quoted "./x.js"-style string in the bundle as a file
// next to the chunk; up to 0.15.0 they also count an object key, and wasm-bindgen
// names the Wasm import namespace "./rdp_client_bg.js" this way. As a computed key
// split in two it is the same property, and no longer a reference those check.
const QUOTED_RESOURCE_KEY = /([{,]\s*)(["'])((?:\.\/|\.\.\/|\/assets\/)[^'"\\\s]+)(\.(?:js|mjs|css|wasm|json|ttf|otf|eot|woff|woff2|svg|png|jpe?g|gif|webp|ico|map))\2(\s*:)/gi;

export function splitResourceKeys(code) {
  return code.replace(QUOTED_RESOURCE_KEY, (_, before, q, stem, ext, colon) => `${before}[${q}${stem}${q}+${q}${ext}${q}]${colon}`);
}

// After minification, which would fold the halves back together.
const resourceKeys = {
  name: "openbear-resource-keys",
  enforce: "post",
  renderChunk: {
    order: "post",
    handler(code) {
      const out = splitResourceKeys(code);
      return out === code ? null : {code: out, map: null};
    },
  },
};

// markdown-it-texmath falls back to require('katex') when no engine is passed;
// bundling turns that into a static import of all of KaTeX. The renderer
// always passes its own (lazily loading) engine.
const TEXMATH_NO_KATEX = "\0openbear-texmath-no-katex";
const texmathWithoutKatex = {
  name: "openbear-texmath-without-katex",
  enforce: "pre",
  resolveId(source, importer) {
    if (source === "katex" && /[\\/]node_modules[\\/]markdown-it-texmath[\\/]/.test(importer || "")) return TEXMATH_NO_KATEX;
  },
  load(id) {
    if (id === TEXMATH_NO_KATEX) return "export default {};";
  },
};

// main.js imports App only after vendor has loaded and the page session is
// known. Preloading App's chunks and styles from the page downloads them
// alongside vendor instead of after it.
export function appPreloadTags(bundle, html, base = "/") {
  const chunks = Object.values(bundle).filter((c) => c.type === "chunk");
  const app = chunks.find((c) => c.isDynamicEntry && (c.moduleIds || []).some((id) => /\/src\/App\.vue$/.test(id)));
  if (!app) throw new Error(`App.vue chunk not found for preloading: ${chunks.filter((c) => c.isDynamicEntry).map((c) => `${c.fileName}<${c.facadeModuleId}>`).slice(0, 8).join(", ")}`);
  const scripts = new Set(), styles = new Set();
  const visit = (chunk) => {
    if (!chunk || scripts.has(chunk.fileName)) return;
    scripts.add(chunk.fileName);
    for (const css of chunk.viteMetadata?.importedCss || []) styles.add(css);
    for (const file of chunk.imports) visit(bundle[file]);
  };
  visit(app);
  const missing = (file) => !html.includes(`"${base}${file}"`);
  return [
    ...[...scripts].filter(missing).map((file) => ({tag: "link", attrs: {rel: "modulepreload", crossorigin: true, href: base + file}, injectTo: "head"})),
    ...[...styles].filter(missing).map((file) => ({tag: "link", attrs: {rel: "preload", as: "style", crossorigin: true, href: base + file}, injectTo: "head"})),
  ];
}

const preloadApp = {
  name: "openbear-preload-app",
  apply: "build",
  transformIndexHtml: {
    order: "post",
    handler(html, {bundle}) {
      return bundle ? {html, tags: appPreloadTags(bundle, html)} : html;
    },
  },
};

// A gateway serves each instance's build below its own /_i/<instance>/ prefix.
// Compiled JS and CSS locate their assets relative to their own URL, so they
// follow whichever prefix loaded the page; index.html keeps root URLs, which
// the serving process rewrites for a prefixed page.
export function renderBuiltUrl(filename, {hostType}) {
  if (hostType === "js" || hostType === "css") return {relative: true};
}

export default defineConfig({
  plugins: [vue(), globalComponents({srcDir: fileURLToPath(new URL("./src", import.meta.url))}), texmathWithoutKatex, buildIdentity, noVncCompat, resourceKeys, preloadApp, desktopSurface(buildInfo), precompress(), buildOutput],
  experimental: { renderBuiltUrl },
  define: {
    __OPENBEAR_BUILD_ID__: JSON.stringify(buildInfo.buildId),
    __OPENBEAR_VERSION__: JSON.stringify(buildInfo.version),
  },
  server: {
    host: "0.0.0.0",
    port: 5273,
    proxy: { "/api": "http://127.0.0.1:8899" },
  },
  build: {
    target: browserTargets,
    cssTarget: browserTargets,
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 40000,
    rollupOptions: {
      onwarn(warning, warn) {
        const id = String(warning.id || "");
        const message = String(warning.message || "");
        if (
          warning.code === "INVALID_ANNOTATION" &&
          id.includes("/node_modules/@vueuse/core/") &&
          message.includes("contains an annotation that Rollup cannot interpret")
        ) {
          return;
        }
        warn(warning);
      },
      output: {
        manualChunks: manualChunk,
      },
    },
  },
  optimizeDeps: { include: ["monaco-editor"] },
});
