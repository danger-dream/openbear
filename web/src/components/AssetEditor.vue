<script setup>
import { computed, ref } from 'vue';
import { Archive, BookOpen, Check, ChevronRight, SquarePen } from '@lucide/vue';
import { mobileSelectOptions } from '../mobileSelect.js';
import { assetTimeLine } from '../utils/assetTime.js';
import MdEditor from './AdaptiveMdEditor.vue';
import AssetMarkdown from './AssetMarkdown.vue';
import SecretFields from './SecretFields.vue';
import { libraries, splitList, status, statuses, statusPatch } from './assetLibrary.js';

const props = defineProps({ kind: String, draft: Object, items: Array, refData: Object, keyPreview: String, saving: Boolean, dirty: Boolean });
const emit = defineEmits(['save', 'cancel']);
const preview = ref(false);
const nameKey = computed(() => props.kind === 'secret' ? 'name' : 'title');
const bodyKey = computed(() => props.kind === 'mem' ? 'body' : 'content');
const mode = computed({
  get: () => status(props.kind, props.draft),
  set: value => Object.assign(props.draft, statusPatch(value)),
});
const choices = computed(() => props.kind === 'mem' ? ['always', 'index', 'off'] : ['enabled', 'off']);
const groups = computed(() => [...new Set(props.items.map(r => r.grp).filter(Boolean))]);
const options = field => [...new Set(props.items.flatMap(r => splitList(r[field])))].sort((a,b) => a.localeCompare(b, 'zh'));
const projects = computed(() => options('project'));
const tags = computed(() => options('tags'));
</script>

<template>
  <div class="al-toolbar al-line">
    <strong class="al-grow al-cut">{{ draft.id ? '编辑' : '新建' }}{{ libraries[kind].label }}<span v-if="dirty" class="al-dirty" title="有未保存的修改"> ●</span></strong>
    <button type="button" class="al-btn" :disabled="saving" @click="emit('cancel')">取消</button>
    <button type="button" class="al-btn al-solid" :disabled="saving" @click="emit('save')"><Check />{{ saving ? '保存中' : '保存' }}</button>
  </div>
  <div class="al-scroll">
    <div class="al-paper al-editor" @keydown.ctrl.s.prevent="emit('save')" @keydown.meta.s.prevent="emit('save')">
      <input v-model="draft[nameKey]" class="al-name-input" :aria-label="kind === 'doc' ? '标题' : '名称'" :placeholder="kind === 'doc' ? (draft.name || '文档标题') : libraries[kind].label + '名称'" />
      <label v-if="!draft.archived" class="al-edit-mode al-line">
        {{ kind === 'mem' ? '使用方式' : '提示词索引' }}
        <select v-model="mode" class="al-input" :class="{off: mode === 'off'}"><option v-for="value in choices" :key="value" :value="value">{{ statuses[value] }}</option></select>
      </label>
      <p v-else class="al-edit-mode al-archived"><Archive />已归档</p>
      <template v-if="kind === 'secret'">
        <label class="al-label">用途<textarea v-model="draft.note" rows="2" class="al-input" placeholder="对应的服务或环境" /></label>
        <SecretFields :fields="draft.kv" editing />
      </template>
      <template v-else>
        <div class="al-edit-label al-line">
          <span class="al-grow">正文 · Markdown</span>
          <button type="button" class="al-btn" @click="preview = !preview"><SquarePen v-if="preview" /><BookOpen v-else />{{ preview ? '编辑' : '预览' }}</button>
        </div>
        <div v-show="!preview" class="al-editor-area"><MdEditor v-model="draft[bodyKey]" mobile-flow :ref-data="refData" /></div>
        <AssetMarkdown v-if="preview" :text="draft[bodyKey]" />
      </template>
      <details class="al-meta">
        <summary><ChevronRight />{{ kind === 'secret' ? '分组、标签与其他属性' : '分组、引用与其他属性' }}</summary>
        <div class="al-attrs">
          <div class="al-label">分组
            <el-select v-model="draft.grp" :popper-options="mobileSelectOptions()" filterable allow-create clearable default-first-option placeholder="未分组" aria-label="分组">
              <el-option v-for="g in groups" :key="g" :label="g" :value="g" />
            </el-select>
          </div>
          <label class="al-label">序号<input v-model.number="draft.sort" type="number" min="0" step="10" class="al-input" /></label>
          <label v-if="kind === 'mem'" class="al-label al-span">引用名<input v-model="draft.ref" class="al-input" placeholder="留空按名称生成" /><span>实际引用：@mem/{{ keyPreview }}</span></label>
          <template v-if="kind === 'doc'">
            <label class="al-label">引用名<input v-model="draft.name" class="al-input" placeholder="留空按标题生成" /></label>
            <div class="al-label">关联项目
              <el-select v-model="draft.projectList" multiple :popper-options="mobileSelectOptions()" filterable allow-create default-first-option placeholder="选择或输入项目名" aria-label="关联项目">
                <el-option v-for="p in projects" :key="p" :label="p" :value="p" />
              </el-select>
            </div>
            <div class="al-label">重要度<div class="al-line"><el-rate v-model="draft.importance" :max="5" size="small" />P{{ draft.importance }}</div></div>
          </template>
          <div v-if="kind !== 'mem'" class="al-label">标签
            <el-select v-model="draft.tagList" multiple filterable allow-create default-first-option :reserve-keyword="false" :popper-options="mobileSelectOptions()" aria-label="标签" placeholder="输入后回车添加">
              <el-option v-for="tag in tags" :key="tag" :label="tag" :value="tag" />
            </el-select>
          </div>
          <label v-if="kind !== 'secret'" class="al-label al-span">备注<textarea v-model="draft[kind === 'mem' ? 'note' : 'summary']" class="al-input" rows="2" placeholder="简短说明用途" /></label>
          <label class="al-line"><input v-model="draft.archived" type="checkbox" :true-value="1" :false-value="0" @change="draft.archived && (draft.enabled = 0)" />归档</label>
          <span v-if="draft.id" class="al-span al-stamp">{{ assetTimeLine(draft) }}</span>
        </div>
      </details>
    </div>
  </div>
</template>
