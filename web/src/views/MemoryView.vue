<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { Api, apiError } from "../api";
import AssetLibrary from "../components/AssetLibrary.vue";
import {useWorkspaceRefresh, workspaceSnapshot} from '../workspaceCache.js';
import {assetHeaders} from '../workspacePreviews.js';
import { usePageSubject } from "../assistant/pageRegistry.js";
import { useResourceChanges } from "../assistant/resourceChanges.js";
import { encode } from "gpt-tokenizer";
import { pinyin } from "pinyin-pro";

const props = defineProps({ activeType: { type: String, default: "" } });
const emit = defineEmits(["type-changed", "mobile-header-ready"]);

function toKey(name) {
  if (!name) return "";
  let out = "";
  let i = 0;
  const isZh = (ch) => /[\u4e00-\u9fa5]/.test(ch);
  while (i < name.length) {
    if (isZh(name[i])) {
      let j = i;
      while (j < name.length && isZh(name[j])) j += 1;
      out += pinyin(name.slice(i, j), { toneType: "none", v: true, type: "array" }).join("");
      i = j;
    } else {
      out += name[i];
      i += 1;
    }
  }
  return out.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/\.+/g, ".").replace(/^[-.]+|[-.]+$/g, "");
}

function normalizeCategory(value) {
  return value === "tools" ? "tools" : "memory";
}
const activeCat = ref(normalizeCategory(props.activeType));
const entries = ref([]);
const loading = ref(false);
const loadError = ref("");
const editing = ref(null);
const original = ref("");
const saving = ref(false);
let alive = true, loadGeneration = 0;
onBeforeUnmount(() => { alive = false; });
const dialogOpen = ref(false);
const showArchived = ref(false);
const refData = ref({ mem: [], secret: [], doc: [] });

async function loadCategories() {
  // 身份、人格和行为准则属于提示词模板，不再作为高频记忆资产管理。
  // network/service/project 等长期事实继续聚合到“长期记忆”入口。
  activeCat.value = normalizeCategory(activeCat.value || props.activeType);
}
async function loadEntries(preview = false) {
  if (!activeCat.value) return;
  const generation = ++loadGeneration, selectedCategory = activeCat.value, archived = showArchived.value;
  const snapshot = workspaceSnapshot(`memory:${selectedCategory}:${archived}`);
  if (preview) entries.value = snapshot?.preview || [];
  const current = () => alive && generation === loadGeneration && selectedCategory === activeCat.value && archived === showArchived.value;
  loading.value = true;
  loadError.value = "";
  try {
    const category = selectedCategory === "tools" ? "tools" : "";
    const scope = selectedCategory === "memory" ? "memory" : "";
    const data = await Api.entries(category, archived, scope);
    if (!current()) return false;
    entries.value = data.items || [];
    snapshot?.save(assetHeaders(entries.value));
    return true;
  } catch (error) {
    if (!current()) return false;
    entries.value = [];
    loadError.value = apiError(error);
    return false;
  }
  finally { if (current()) loading.value = false; }
}
async function loadRefData() {
  try {
    const [allEntries, secrets, docs] = await Promise.all([
      Api.entries("", true),
      Api.secrets(false, true),
      Api.docs(true),
    ]);
    refData.value = {
      mem: (allEntries.items || []).filter((e) => e.ref).map((e) => ({ key: e.ref, name: e.title, note: e.note || "" })),
      secret: (secrets.items || []).filter((s) => !s.archived && (s.enabled ?? 1)).map((s) => ({ key: s.name, note: s.note || "" })),
      doc: (docs.items || []).filter((d) => !d.archived && (d.enabled ?? 1)).map((d) => ({ key: d.name, title: d.title || "" })),
    };
  } catch {
    // 补全数据失败不阻塞编辑。
  }
}
async function refresh() {
  await Promise.all([loadCategories(), loadRefData()]);
  if (!await loadEntries()) return;
  ElMessage.success("已刷新");
}
onMounted(async () => { await loadCategories(); await loadEntries(true); if (alive) await loadRefData(); });
useWorkspaceRefresh(() => { if (!dialogOpen.value && !saving.value) void loadEntries(); }, () => {
  if (entries.value[0]?.previewOnly) entries.value = [];
});
watch(() => props.activeType, (next) => {
  const normalized = normalizeCategory(next);
  if (activeCat.value !== normalized) activeCat.value = normalized;
});
watch(activeCat, (value) => {
  const normalized = normalizeCategory(value);
  if (normalized !== value) {
    activeCat.value = normalized;
    return;
  }
  emit("type-changed", activeCat.value);
  loadEntries(true);
});
watch(showArchived, () => { loadEntries(true); });

usePageSubject(() => {
  if (dialogOpen.value && editing.value) {
    return editing.value.id
      ? {kind: "mem", id: editing.value.id, label: editing.value.title || editing.value.ref, role: "正在编辑", details: {ref: editing.value.ref || "", category: activeCat.value}}
      : {kind: "mem-draft", label: "新建记忆（未保存）", details: {category: activeCat.value}};
  }
  return [];
});
useResourceChanges(["mem"], async (detail) => {
  await loadEntries();
  if (!dialogOpen.value || !editing.value?.id || String(editing.value.id) !== String(detail.itemId)) return;
  if (detail.action === "delete") ElMessage.warning("助手删除了正在编辑的这条记忆");
  else if (dirty.value) ElMessage.warning("助手刚修改了这条记忆；编辑框里是修改前的内容，保存会覆盖它");
  else await openEdit({id: editing.value.id});
}, {keys: (detail) => [`mem:${detail.itemId}`]});
function boolInt(v) { return v === true || v === 1 || v === "1" ? 1 : 0; }
function editSnapshot(e) {
  if (!e) return "";
  return JSON.stringify({
    id: e.id ?? null,
    category: e.category || activeCat.value || "memory",
    title: e.title || e.name || "",
    ref: e.ref || "",
    note: e.note || "",
    grp: e.grp || "",
    fieldsJson: e.fieldsJson || JSON.stringify(e.fields || {}, null, 2),
    body: e.body || "",
    expanded: boolInt(e.expanded),
    enabled: boolInt(e.enabled),
    archived: boolInt(e.archived),
    sort: Number(e.sort || 0),
  });
}
const dirty = computed(() => editing.value && editSnapshot(editing.value) !== original.value);
const keyPreview = computed(() => {
  if (!editing.value) return "";
  const uk = (editing.value.ref || "").trim();
  return uk ? toKey(uk) : toKey(editing.value.title || "");
});

function entryPayload(e) {
  return {
    category: e.category || activeCat.value || "memory",
    name: e.title || e.name || "",
    ref: e.ref || "",
    grp: e.grp || "",
    note: e.note || "",
    fieldsJson: e.fieldsJson || JSON.stringify(e.fields || {}, null, 2),
    body: e.body || "",
    expanded: !!e.expanded,
    enabled: e.enabled !== false && e.enabled !== 0,
    archived: !!e.archived,
    sort: Number(e.sort || 0),
  };
}

const tokenCache = new Map();
function tokenCount(text) {
  if (!text) return 0;
  if (tokenCache.has(text)) return tokenCache.get(text);
  let n;
  try { n = encode(text).length; } catch { n = Math.ceil(text.length / 2); }
  tokenCache.set(text, n);
  return n;
}
async function openEdit(e) {
  let row = e
    ? JSON.parse(JSON.stringify(e))
    : { id: null, category: activeCat.value, title: "", ref: "", note: "", grp: "", fieldsJson: "{}", body: "", expanded: 0, enabled: 1, archived: 0, sort: (entries.value.length + 1) * 10 };
  if (e?.id) {
    try {
      const data = await Api.entry(e.id);
      if (data?.ok === false) throw new Error(data.error || "记忆不存在");
      row = data.item || row;
    } catch (error) {
      ElMessage.error("加载最新记忆失败: " + apiError(error));
      return;
    }
  }
  if (!alive) return;
  editing.value = row;
  if (editing.value.category == null) editing.value.category = activeCat.value;
  if (editing.value.ref == null) editing.value.ref = "";
  if (editing.value.note == null) editing.value.note = "";
  if (editing.value.fieldsJson == null) editing.value.fieldsJson = JSON.stringify(editing.value.fields || {}, null, 2);
  editing.value.expanded = boolInt(editing.value.expanded ?? 0);
  editing.value.enabled = boolInt(editing.value.enabled ?? 1);
  editing.value.archived = boolInt(editing.value.archived ?? 0);
  editing.value.sort = Number(editing.value.sort || 0);
  original.value = editSnapshot(editing.value);
  dialogOpen.value = true;
}
async function save() {
  if (!alive || saving.value || !editing.value || !dialogOpen.value) return;
  const target = editing.value;
  if (!target.title?.trim()) { ElMessage.warning("名称不能为空"); return; }
  if (!target.ref?.trim()) target.ref = toKey(target.title);
  else target.ref = toKey(target.ref);
  const submitted = JSON.parse(JSON.stringify(target));
  const snapshot = editSnapshot(submitted);
  saving.value = true;
  let committed = false;
  try {
    JSON.parse(submitted.fieldsJson || "{}");
    const payload = entryPayload(submitted);
    const r = submitted.id ? await Api.updateEntry(submitted.id, payload) : await Api.createEntry(payload);
    if (r?.ok === false) throw new Error(r.error || "保存失败");
    committed = true;
    if (!alive) return;
    if (editing.value === target && dialogOpen.value) {
      const unchanged = editSnapshot(target) === snapshot;
      if (r?.item?.id) target.id = submitted.id = r.item.id;
      original.value = editSnapshot(submitted);
      if (unchanged) dialogOpen.value = false;
      const cells = r?.refCascade?.totalCells || 0;
      const message = cells ? `已保存，并自动更新 ${cells} 处 @mem 引用` : "已保存";
      ElMessage.success(unchanged ? message : `${message}；后续修改仍未保存`);
    }
    await loadEntries();
    await loadRefData();
  } catch (err) {
    if (alive) {
      if (committed) ElMessage.warning("已保存，但列表刷新失败: " + apiError(err));
      else ElMessage.error("保存失败: " + apiError(err));
    }
  } finally { saving.value = false; }
}
async function tryClose(done) {
  if (dirty.value) {
    try {
      await ElMessageBox.confirm("有未保存的修改，确定关闭？", "提示", { type: "warning", confirmButtonText: "放弃修改", cancelButtonText: "继续编辑" });
    } catch { return; }
  }
  dialogOpen.value = false;
  done?.();
}
</script>

<template>
  <AssetLibrary kind="mem" :items="entries" v-model:archived="showArchived" :loading="loading" :load-error="loadError"
    :reload="loadEntries" :refresh="refresh" :start-edit="openEdit" :draft="dialogOpen ? editing : null" :dirty="dirty"
    :saving="saving" :save="save" :cancel="tryClose" @mobile-header-ready="emit('mobile-header-ready', $event)"
    :tools="activeCat === 'tools'" @tools="activeCat = $event ? 'tools' : 'memory'" :ref-data="refData" :key-preview="keyPreview" :token-count="tokenCount">
    <template #mobile-navigation><slot name="mobile-navigation" /></template>
  </AssetLibrary>
</template>
