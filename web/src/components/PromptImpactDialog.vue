<script setup>
defineProps({modelValue: Boolean, action: {type: String, default: '保存'}, impact: Object});
const emit = defineEmits(['choose']);
function describeTarget(target) {
  const device = target.serverId ? `${target.name}（${target.serverId}）` : '主控';
  const account = target.serverId && (target.asSystem ? '节点系统账号' : '默认账号');
  return [device, account, target.cwd || '设备默认目录', !target.online && '离线'].filter(Boolean).join(' · ');
}
</script>
<template>
  <el-dialog :model-value="modelValue" class="mobile-viewport-dialog" width="min(600px, calc(100vw - 24px))" append-to-body :show-close="false" :close-on-click-modal="false" :close-on-press-escape="true"
             :title="impact?.deviceOnly || impact?.runningDeviceChangeCount ? '确认工作设备变更' : '是否同时更新已有会话的系统提示词？'" @update:model-value="value => { if (!value) emit('choose', null); }">
    <div class="prompt-impact-copy">
      <section v-if="impact?.deviceChangedCount" class="device-impact">
        <strong>{{ impact.deviceChangedCount }} 个会话的工作设备设置将改变</strong>
        <p v-if="impact.runningDeviceChangeCount">其中 {{ impact.runningDeviceChangeCount }} 个运行中的会话将从下一轮切换设备或账号。当前任务继续使用原设备、账号和目录。</p>
        <p v-else>从下一轮起生效，不受是否更新提示词影响。已开始的任务仍使用原设置。</p>
        <div v-for="(change, index) in impact.deviceChanges" :key="index" class="device-change">
          <span v-if="impact.deviceChanges.length > 1">{{ change.count }} 个会话</span>
          <div>原来：{{ describeTarget(change.before) }}</div>
          <div>之后：{{ describeTarget(change.after) }}</div>
          <ul v-if="change.conversations" class="device-conversations" aria-label="受影响的会话">
            <li v-for="chat in change.conversations" :key="chat.conversationUuid" :title="chat.conversationUuid">
              {{ chat.title || '未命名会话' }} · {{ chat.conversationUuid.slice(0, 8) }}{{ chat.running ? '（运行中）' : '' }}
            </li>
          </ul>
        </div>
      </section>
      <template v-if="!impact?.deviceOnly">
        <p v-if="impact?.runningDeviceChangeCount">两种保存方式都会更改工作设备设置。可同时更新 {{ impact.updatableCount }} 个会话的系统提示词；运行中 {{ impact.runningCount }} 个，跳过提示词更新。<span v-if="impact.archivedCount">其中已归档 {{ impact.archivedCount }} 个。</span></p>
        <p v-else>此次{{ action }}影响 <strong>{{ impact?.affectedCount || 0 }}</strong> 个已有会话：可更新 {{ impact?.updatableCount || 0 }} 个；运行中 {{ impact?.runningCount || 0 }} 个，本次将跳过。<span v-if="impact?.archivedCount">其中已归档 {{ impact.archivedCount }} 个。</span></p>
        <p>更新会按保存后的配置和各会话自己的当前参数重新组装系统提示词，工具定义同步为当前版本。这会使对应提示词／Provider continuation 缓存失效，可能增加后续输入开销和延迟。</p>
        <p>聊天历史、文件和记忆不会删除。Agent 模板与快照不受影响。运行中目标在提交锁内重查，跳过后不会自动延后更新。</p>
      </template>
    </div>
    <template #footer>
      <div v-if="impact?.deviceOnly" class="prompt-impact-actions">
        <el-button @click="emit('choose', null)">取消</el-button>
        <el-button type="primary" @click="emit('choose', true)">确认{{ action }}</el-button>
      </div>
      <div v-else class="prompt-impact-actions">
        <el-button @click="emit('choose', null)">取消</el-button>
        <el-button @click="emit('choose', false)">{{ impact?.runningDeviceChangeCount ? '确认保存，不更新提示词' : `仅${action}，不更新` }}</el-button>
        <el-button type="primary" @click="emit('choose', true)">{{ impact?.runningDeviceChangeCount ? '确认保存并更新提示词' : `${action}并更新可更新会话` }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>
<style scoped>
.prompt-impact-copy { color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); overflow-wrap: anywhere; }
.device-impact { margin-bottom: 12px; }
.device-impact strong { color: var(--ob-warning); font-size: var(--ob-size-body); font-weight: var(--ob-weight-title); line-height: var(--ob-line-body); }
.device-change { margin-top: 6px; padding: 6px 0; border-bottom: 1px solid var(--ob-border); }
.device-conversations { margin: 6px 0 0; padding-inline-start: 1.3em; list-style: disc; color: var(--ob-text); }
.device-change > div:last-of-type { color: var(--ob-text); font-weight: var(--ob-weight-medium); }
.prompt-impact-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
.prompt-impact-actions .el-button { margin:0; }
@media (max-width: 760px) {
  .prompt-impact-actions .el-button { min-height: 40px; }
}
</style>
