import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Templates name Element Plus components and icons without importing them
// (<el-button>, <Plus />, icon="Plus"), so they must be registered globally.
// A build registers only the names the sources use; the dev server registers
// everything so a template edit never needs a restart.
export const GLOBAL_COMPONENTS_ID = "virtual:openbear-global-components";
const RESOLVED_ID = "\0" + GLOBAL_COMPONENTS_ID;

// Always installed: they carry the app context into ElMessage() and friends,
// and provide v-loading / v-infinite-scroll / v-popover.
const ELEMENT_PLUGINS = ["ElInfiniteScroll", "ElLoading", "ElMessage", "ElMessageBox", "ElNotification", "ElPopoverDirective"];

const pascal = (name) => name.replace(/(^|-)([a-z0-9])/g, (_, __, c) => c.toUpperCase());

/** Names a source may resolve globally: tags and quoted strings, over-inclusive. */
export function referencedNames(source) {
  const names = new Set();
  for (const [, tag] of source.matchAll(/<([A-Za-z][\w-]*)/g)) names.add(pascal(tag));
  for (const [, word] of source.matchAll(/["'`]([A-Za-z][\w-]*)["'`]/g)) names.add(pascal(word));
  for (const [, tag] of source.matchAll(/\b(el-[a-z][a-z0-9-]*)/g)) names.add(pascal(tag));
  return names;
}

async function sourceFiles(dir, found = []) {
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await sourceFiles(path, found);
    else if (/\.(vue|js|mjs)$/.test(entry.name) && !/\.test\.mjs$|(^|[./])testing\//.test(path)) found.push(path);
  }
  return found;
}

export function globalComponentsModule({elementPlus, icons}) {
  const element = [...new Set([...elementPlus, ...ELEMENT_PLUGINS])].sort();
  return [
    `import { ${element.join(", ")} } from "element-plus";`,
    icons.length ? `import { ${icons.join(", ")} } from "@element-plus/icons-vue";` : "",
    "export function installGlobalComponents(app) {",
    `  for (const plugin of [${element.join(", ")}]) app.use(plugin);`,
    `  for (const [name, component] of Object.entries({${icons.join(", ")}})) app.component(name, component);`,
    "}",
  ].join("\n");
}

const ALL_MODULE = [
  'import ElementPlus from "element-plus";',
  'import * as Icons from "@element-plus/icons-vue";',
  "export function installGlobalComponents(app) {",
  "  for (const [name, component] of Object.entries(Icons)) app.component(name, component);",
  "  app.use(ElementPlus);",
  "}",
].join("\n");

export async function usedGlobalComponents(srcDir) {
  const [element, icons] = await Promise.all([import("element-plus"), import("@element-plus/icons-vue")]);
  const used = new Set();
  for (const file of await sourceFiles(srcDir)) for (const name of referencedNames(await readFile(file, "utf8"))) used.add(name);
  const isComponent = (name) => /^El[A-Z]/.test(name) && typeof element[name]?.install === "function";
  return {
    elementPlus: [...used].filter(isComponent).sort(),
    icons: [...used].filter((name) => Object.hasOwn(icons, name)).sort(),
  };
}

export function globalComponents({srcDir}) {
  let build = false;
  return {
    name: "openbear-global-components",
    configResolved(config) {
      build = config.command === "build";
    },
    resolveId(id) {
      return id === GLOBAL_COMPONENTS_ID ? RESOLVED_ID : null;
    },
    async load(id) {
      if (id !== RESOLVED_ID) return null;
      return build ? globalComponentsModule(await usedGlobalComponents(srcDir)) : ALL_MODULE;
    },
  };
}
