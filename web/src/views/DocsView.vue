<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { Api, apiError } from "../api";
import AssetLibrary from "../components/AssetLibrary.vue";
import {useWorkspaceRefresh, workspaceSnapshot} from '../workspaceCache.js';
import {assetHeaders} from '../workspacePreviews.js';
import { usePageSubject } from "../assistant/pageRegistry.js";
import { useResourceChanges } from "../assistant/resourceChanges.js";

const emit = defineEmits(["mobile-header-ready"]);

const docs = ref([]);
const loading = ref(false);
const loadError = ref("");
const editing = ref(null);
const original = ref("");
const saving = ref(false);
let alive = true, loadGeneration = 0;
onBeforeUnmount(() => { alive = false; });
const dialogOpen = ref(false);
const showArchived = ref(false);
function splitList(s) {
  if (Array.isArray(s)) return s.filter(Boolean);
  return String(s || "").split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
}
function joinList(arr) { return (arr || []).map((x) => String(x).trim()).filter(Boolean).join(", "); }
async function load(preview = false) {
  const generation = ++loadGeneration, archived = showArchived.value;
  const snapshot = workspaceSnapshot(`docs:${archived}`);
  if (preview) docs.value = snapshot?.preview || [];
  const current = () => alive && generation === loadGeneration && archived === showArchived.value;
  loading.value = true;
  loadError.value = "";
  try {
    const data = await Api.docs(archived);
    if (!current()) return false;
    docs.value = data.items || [];
    snapshot?.save(assetHeaders(docs.value));
    return true;
  } catch (error) {
    if (!current()) return false;
    docs.value = [];
    loadError.value = apiError(error);
    return false;
  }
  finally { if (current()) loading.value = false; }
}
async function refresh() { if (!await load()) return; ElMessage.success("已刷新"); }
onMounted(() => load(true));
watch(showArchived, () => load(true));
useWorkspaceRefresh(() => { if (!dialogOpen.value && !saving.value) void load(); }, () => {
  if (docs.value[0]?.previewOnly) docs.value = [];
});

usePageSubject(() => {
  if (dialogOpen.value && editing.value) {
    return editing.value.id
      ? {kind: "doc", id: editing.value.id, label: editing.value.title || editing.value.name, role: "正在编辑", details: {name: editing.value.name || ""}}
      : {kind: "doc-draft", label: "新建文档（未保存）"};
  }
  return [];
});
useResourceChanges(["doc"], async (detail) => {
  await load();
  if (!dialogOpen.value || !editing.value?.id || String(editing.value.id) !== String(detail.itemId)) return;
  if (detail.action === "delete") ElMessage.warning("助手删除了正在编辑的这篇文档");
  else if (dirty()) ElMessage.warning("助手刚修改了这篇文档；编辑框里是修改前的内容，保存会覆盖它");
  else await openEdit({id: editing.value.id});
}, {keys: (detail) => [`doc:${detail.itemId}`]});
function boolInt(v) { return v === true || v === 1 || v === "1" ? 1 : 0; }
function editSnapshot(d) {
  if (!d) return "";
  return JSON.stringify({
    id: d.id ?? null,
    name: d.name || "",
    title: d.title || "",
    summary: d.summary || "",
    projectList: Array.isArray(d.projectList) ? d.projectList : splitList(d.project),
    tagList: Array.isArray(d.tagList) ? d.tagList : splitList(d.tags),
    importance: Number(d.importance || 3),
    grp: d.grp || "",
    sort: Number(d.sort || 0),
    enabled: boolInt(d.enabled),
    archived: boolInt(d.archived),
    content: d.content || "",
  });
}
const dirty = () => editing.value && editSnapshot(editing.value) !== original.value;

async function openEdit(d) {
  let row;
  if (d) {
    try {
      const got = await Api.doc(d.id);
      if (got?.ok === false) throw new Error(got.error || "文档不存在");
      row = got.item || d;
    } catch (error) {
      ElMessage.error("加载最新文档失败: " + apiError(error));
      return;
    }
  } else {
    row = { id: null, name: "", title: "", summary: "", project: "", importance: 3, tags: "", grp: "", sort: (docs.value.length + 1) * 10, enabled: 1, archived: 0, content: "" };
  }
  editing.value = { ...row, grp: row.grp || "", sort: Number(row.sort || 0), enabled: boolInt(row.enabled ?? 1), archived: boolInt(row.archived || 0), importance: Number(row.importance || 3), projectList: splitList(row.project), tagList: splitList(row.tags) };
  original.value = editSnapshot(editing.value);
  dialogOpen.value = true;
}
function normalizeDocForSave(row = editing.value) {
  const d = { ...row };
  d.project = joinList(d.projectList);
  d.tags = joinList(d.tagList);
  delete d.projectList;
  delete d.tagList;
  return d;
}
async function save() {
  if (!alive || saving.value || !editing.value || !dialogOpen.value) return;
  const target = editing.value;
  if (!target.name?.trim() && !target.title?.trim()) { ElMessage.warning("请填写文档标题"); return; }
  const submitted = JSON.parse(JSON.stringify(target));
  const snapshot = editSnapshot(submitted);
  const d = normalizeDocForSave(submitted);
  d.name = d.name?.trim() || d.title.trim().replace(/\s+/g, "-");
  saving.value = true;
  let committed = false;
  try {
    if (!d.id) {
      // Creation by name is an upsert, including archived documents.
      const list = await Api.docs(true);
      if (!alive || editing.value !== target || !dialogOpen.value) return;
      if (!Array.isArray(list.items)) throw new Error("无法检查引用名");
      if (list.items.some(row => row.name === d.name)) {
        ElMessage.warning("引用名已存在，请在其他属性中修改");
        return;
      }
    }
    const r = d.id ? await Api.updateDoc(d.id, d) : await Api.createDoc(d);
    if (r?.ok === false) throw new Error(r.error || "保存失败");
    committed = true;
    if (!alive) return;
    if (editing.value === target && dialogOpen.value) {
      const unchanged = editSnapshot(target) === snapshot;
      if (r?.item?.id) target.id = submitted.id = r.item.id;
      if (target.name === submitted.name) target.name = d.name;
      submitted.name = d.name;
      original.value = editSnapshot(submitted);
      if (unchanged) dialogOpen.value = false;
      ElMessage.success(unchanged ? "已保存" : "已保存提交内容；后续修改仍未保存");
    }
    await load();
  } catch (e) {
    if (alive) {
      if (committed) ElMessage.warning("已保存，但列表刷新失败: " + apiError(e));
      else ElMessage.error("保存失败: " + apiError(e));
    }
  } finally { saving.value = false; }
}
async function tryClose(done) {
  if (dirty()) {
    try { await ElMessageBox.confirm("有未保存的修改，确定关闭？", "提示", { type: "warning", confirmButtonText: "放弃", cancelButtonText: "继续编辑" }); }
    catch { return; }
  }
  dialogOpen.value = false;
  done?.();
}
</script>

<template>
  <AssetLibrary kind="doc" :items="docs" v-model:archived="showArchived" :loading="loading" :load-error="loadError"
    :reload="load" :refresh="refresh" :start-edit="openEdit" :draft="dialogOpen ? editing : null" :dirty="!!dirty()"
    :saving="saving" :save="save" :cancel="tryClose" @mobile-header-ready="emit('mobile-header-ready', $event)">
    <template #mobile-navigation><slot name="mobile-navigation" /></template>
  </AssetLibrary>
</template>
