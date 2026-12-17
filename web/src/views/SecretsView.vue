<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { Api, apiError } from "../api";
import AssetLibrary from "../components/AssetLibrary.vue";
import { usePageSubject } from "../assistant/pageRegistry.js";
import { useResourceChanges } from "../assistant/resourceChanges.js";

const emit = defineEmits(["mobile-header-ready"]);

const secrets = ref([]);
const loading = ref(false);
const loadError = ref("");
const editing = ref(null);
const original = ref("");
const saving = ref(false);
let alive = true, loadGeneration = 0;
onBeforeUnmount(() => { alive = false; });
const dialogOpen = ref(false);
const showArchived = ref(false);
function tagsOf(s) { return String(s?.tags || "").split(/[,，]/).map((t) => t.trim()).filter(Boolean); }

async function load() {
  const generation = ++loadGeneration, archived = showArchived.value;
  const current = () => alive && generation === loadGeneration && archived === showArchived.value;
  loading.value = true;
  loadError.value = "";
  try {
    const data = await Api.secrets(false, archived);
    if (!current()) return false;
    secrets.value = data.items || [];
    return true;
  } catch (error) {
    if (!current()) return false;
    secrets.value = [];
    loadError.value = apiError(error);
    return false;
  }
  finally { if (current()) loading.value = false; }
}
async function refresh() { if (!await load()) return; ElMessage.success("已刷新"); }
onMounted(load);
watch(showArchived, load);
watch(dialogOpen, open => {
  if (!open) { editing.value = null; original.value = ""; }
}, {flush: "sync"});

function boolInt(v) { return v === true || v === 1 || v === "1" ? 1 : 0; }
function editSnapshot(s) {
  if (!s) return "";
  return JSON.stringify({
    id: s.id ?? null,
    name: s.name || "",
    note: s.note || "",
    grp: s.grp || "",
    tags: Array.isArray(s.tagList) ? s.tagList.join(",") : String(s.tags || ""),
    kv: Array.isArray(s.kv) ? s.kv.map((x) => ({ key: x.key || "", value: x.value || "" })) : [],
    enabled: boolInt(s.enabled),
    archived: boolInt(s.archived),
    sort: Number(s.sort || 0),
  });
}
async function openEdit(s) {
  let row = s ? JSON.parse(JSON.stringify(s)) : { id: null, name: "", note: "", grp: "", kv: [{ key: "", value: "" }], enabled: 1, archived: 0, sort: (secrets.value.length + 1) * 10 };
  if (s?.id) {
    try {
      const data = await Api.secret(s.id);
      if (data?.ok === false) throw new Error(data.error || "凭证不存在");
      row = data.item || row;
    } catch (error) {
      ElMessage.error("加载最新凭证失败: " + apiError(error));
      return;
    }
  }
  row.tagList = tagsOf(row);
  if (!alive) return;
  editing.value = row;
  if (!editing.value.kv?.length) editing.value.kv = [{ key: "", value: "" }];
  editing.value.grp = editing.value.grp || "";
  editing.value.enabled = boolInt(editing.value.enabled ?? 1);
  editing.value.archived = boolInt(editing.value.archived ?? 0);
  editing.value.sort = Number(editing.value.sort || 0);
  original.value = editSnapshot(editing.value);
  dialogOpen.value = true;
}
const dirty = () => editing.value && editSnapshot(editing.value) !== original.value;
async function save() {
  if (!alive || saving.value || !editing.value || !dialogOpen.value) return;
  const target = editing.value;
  if (!target.name?.trim()) { ElMessage.warning("名称不能为空"); return; }
  if (target.kv.some(x => !String(x.key || "").trim() && x.value)) { ElMessage.warning("请填写字段名"); return; }
  target.kv = target.kv.filter((x) => String(x.key || "").trim());
  const submitted = JSON.parse(JSON.stringify(target));
  const snapshot = editSnapshot(submitted);
  const { tagList, kv, kv_json, ...rest } = submitted;
  const payload = { ...rest, tags: (tagList || []).join(","), kvJson: JSON.stringify(kv || []) };
  saving.value = true;
  let committed = false;
  try {
    const r = submitted.id ? await Api.updateSecret(submitted.id, payload) : await Api.createSecret(payload);
    if (r?.ok === false) throw new Error(r.error || "保存失败");
    committed = true;
    if (!alive) return;
    if (editing.value === target && dialogOpen.value) {
      const unchanged = editSnapshot(target) === snapshot;
      if (r?.item?.id) target.id = submitted.id = r.item.id;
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
usePageSubject(() => {
  if (dialogOpen.value && editing.value) {
    return editing.value.id
      ? {kind: "secret", id: editing.value.id, label: editing.value.name, role: "正在编辑", details: {tags: editing.value.tagList || [], lastUsedAt: editing.value.last_used_at || 0}}
      : {kind: "secret-draft", label: "新建凭证（未保存）"};
  }
  return [];
});
useResourceChanges(["secret"], async (detail) => {
  await load();
  if (!dialogOpen.value || !editing.value?.id || String(editing.value.id) !== String(detail.itemId)) return;
  if (detail.action === "delete") ElMessage.warning("助手删除了正在编辑的这条凭证");
  else if (dirty()) ElMessage.warning("助手刚修改了这条凭证；编辑框里是修改前的内容，保存会覆盖它");
  else await openEdit({id: editing.value.id});
}, {keys: (detail) => [`secret:${detail.itemId}`]});
</script>

<template>
  <AssetLibrary kind="secret" :items="secrets" v-model:archived="showArchived" :loading="loading" :load-error="loadError"
    :reload="load" :refresh="refresh" :start-edit="openEdit" :draft="dialogOpen ? editing : null" :dirty="!!dirty()"
    :saving="saving" :save="save" :cancel="tryClose" @mobile-header-ready="emit('mobile-header-ready', $event)">
    <template #mobile-navigation><slot name="mobile-navigation" /></template>
  </AssetLibrary>
</template>
