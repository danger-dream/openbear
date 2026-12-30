<script setup>
import { computed, ref, shallowRef } from 'vue';
import { Archive, ArchiveRestore, Check, ChevronDown, ChevronRight, CircleDashed, Copy, Ellipsis, List, Pause, Pin, SquarePen, TextQuote, Trash, X } from '@lucide/vue';
import { formatAssetTime } from '../utils/assetTime.js';
import { assetTitle, copyAssetText, reference, splitList, status, statuses, usedAt } from './assetLibrary.js';
import AssetMenu from './AssetMenu.vue';
import AssetMarkdown from './AssetMarkdown.vue';
import SecretFields from './SecretFields.vue';

const props = defineProps({ kind: String, item: Object, phone: Boolean, tokens: Number, busy: Boolean, query: String });
const emit = defineEmits(['close', 'edit', 'change', 'tag']);
const current = computed(() => status(props.kind, props.item));
const key = computed(() => reference(props.kind, props.item));
const body = computed(() => props.kind === 'mem' ? props.item.body : props.item.content);
const options = computed(() => props.kind === 'mem' ? [
  ['always', Pin, '组装提示词时带上完整正文。'],
  ['index', CircleDashed, '只提供索引，需要时再读取正文。'],
  ['off', Pause, '不在提示词中提供这条记忆。'],
] : [
  ['enabled', CircleDashed, props.kind === 'secret' ? '提供名称和备注，不含凭证值。' : '提供文档索引，全文按需读取。'],
  ['off', Pause, '不在提示词中提供索引。'],
]);
const markdown = ref(null), headings = shallowRef([]);
function jump(node) { node.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
</script>

<template>
  <div class="al-toolbar al-line">
    <button v-if="phone" type="button" class="al-btn al-icon" aria-label="关闭详情" @click="emit('close')"><X /></button>
    <button v-else-if="key" type="button" class="al-btn al-ref" :title="`复制引用 ${key}`" @click="copyAssetText(key, '引用')"><span class="al-cut">{{ key }}</span><Copy /></button>
    <span class="al-grow"></span>
    <AssetMenu v-if="kind === 'doc'" label="文章目录" @open="headings = markdown?.headings() || []">
      <template #toggle><List />目录</template>
      <template #default="{ close }">
        <p v-if="!headings.length" class="al-hint">正文中还没有标题</p>
        <button v-for="(node, i) in headings" :key="i" type="button" class="al-choice" :class="{'is-indent': !['H1','H2'].includes(node.tagName)}" @click="close(); jump(node)">{{ node.textContent }}</button>
      </template>
    </AssetMenu>
    <button type="button" class="al-btn al-outline" :disabled="busy" @click="emit('edit')"><SquarePen />编辑</button>
    <AssetMenu label="更多操作" button-class="al-icon" :disabled="busy">
      <template #toggle><Ellipsis /></template>
      <template #default="{ close }">
        <button v-if="key" type="button" class="al-choice" @click="close(); copyAssetText(key, '引用')"><Copy />复制引用</button>
        <button v-if="kind !== 'secret'" type="button" class="al-choice" @click="close(); copyAssetText(body, '正文')"><TextQuote />复制正文</button>
        <hr />
        <button type="button" class="al-choice" @click="close(); emit('change', item.archived ? 'restore' : 'archived')">
          <ArchiveRestore v-if="item.archived" /><Archive v-else />{{ item.archived ? '恢复到列表' : '归档' }}
        </button>
        <button type="button" class="al-choice al-danger" @click="close(); emit('change', 'delete')"><Trash />删除</button>
      </template>
    </AssetMenu>
  </div>
  <div class="al-scroll">
    <div class="al-paper">
      <h2 class="al-title">{{ assetTitle(item) }}</h2>
      <div class="al-info al-line">
        <span v-if="item.archived" class="al-archived"><Archive />已归档</span>
        <AssetMenu v-else :label="kind === 'mem' ? '使用方式' : '提示词索引'" :button-class="`al-status ${current}`" :disabled="busy" placement="bottom-start">
          <template #toggle><Pin v-if="current === 'always'" /><Pause v-else-if="current === 'off'" /><CircleDashed v-else />{{ statuses[current] }}<ChevronDown /></template>
          <template #default="{ close }">
            <button v-for="[mode, icon, hint] in options" :key="mode" type="button" class="al-choice" :class="{'al-off-option': mode === 'off'}" :aria-pressed="mode === current" @click="close(); mode !== current && emit('change', mode)">
              <component :is="icon" /><span class="al-grow">{{ statuses[mode] }}<small>{{ hint }}</small></span><Check v-if="mode === current" />
            </button>
          </template>
        </AssetMenu>
        <span v-if="kind === 'mem'">约 {{ tokens?.toLocaleString() }} Tokens</span>
        <span v-if="kind === 'secret'">{{ usedAt(item) }}</span>
        <span v-if="item.project">{{ splitList(item.project).join(' · ') }}</span>
        <button v-for="t in splitList(item.tags)" :key="t" type="button" class="al-btn al-tag" @click="emit('tag', t)">#{{ t }}</button>
      </div>
      <template v-if="kind === 'secret'">
        <p v-if="item.note" class="al-note">{{ item.note }}</p>
        <SecretFields :fields="item.kv" />
      </template>
      <AssetMarkdown v-else ref="markdown" :text="body" :query="query" />
      <details class="al-meta">
        <summary><ChevronRight />详细信息<span class="al-grow"></span><span v-if="item.updatedAt || item.updated_at" class="al-stamp al-cut">修改于 {{ formatAssetTime(item.updatedAt ?? item.updated_at) }}</span></summary>
        <dl>
          <div v-if="key"><dt>引用</dt><dd><button type="button" class="al-btn al-ref" @click="copyAssetText(key, '引用')">{{ key }}<Copy /></button></dd></div>
          <div v-if="kind !== 'secret' && (item.note || item.summary)"><dt>备注</dt><dd>{{ item.note || item.summary }}</dd></div>
          <div v-if="kind === 'doc'"><dt>重要度</dt><dd>P{{ item.importance }}</dd></div>
          <div><dt>分组</dt><dd>{{ item.grp || '未分组' }}</dd></div>
          <div><dt>序号</dt><dd>{{ item.sort }}</dd></div>
          <div><dt>创建时间</dt><dd>{{ formatAssetTime(item.createdAt ?? item.created_at) }}</dd></div>
          <div><dt>修改时间</dt><dd>{{ formatAssetTime(item.updatedAt ?? item.updated_at) }}</dd></div>
        </dl>
      </details>
    </div>
  </div>
</template>
