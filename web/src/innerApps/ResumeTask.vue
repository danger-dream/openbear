<script setup>
import {computed, onMounted, ref} from 'vue';
import {request} from './api.js';

const props = defineProps({run:Object, busy:Boolean});
const emit = defineEmits(['resume']);
const input = ref(null), values = ref(Object.create(null)), raw = ref(''), error = ref('');
const fields = computed(() => Object.entries(input.value?.properties || {}));
const advanced = computed(() => input.value && (fields.value.some(([,field]) =>
  !['string','number','integer','boolean'].includes(field?.type)) ||
  input.value.additionalProperties !== false || input.value.oneOf || input.value.anyOf || input.value.allOf));
onMounted(async () => {
  try {
    const {appId,version,operation} = props.run;
    const {doc} = await request('get',{appId,version});
    const action = doc.manifest?.actions?.find(item => item.name === operation);
    if (!action || version !== doc.latest) throw new Error('应用版本或操作已变更，无法继续。');
    input.value = action.input || {type:'object',additionalProperties:false};
  } catch (e) { error.value = e.message; }
});
function submit() {
  error.value = '';
  try {
    if (raw.value.trim()) {
      const data = JSON.parse(raw.value);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      emit('resume',data);
      return;
    }
    const args = Object.create(null);
    for (const [name,field] of fields.value) {
      const value = values.value[name];
      if (value == null || value === '') continue;
      args[name] = field.type === 'boolean' ? value === 'true' : field.type === 'string' ? value : Number(value);
    }
    emit('resume',args);
  } catch { error.value = '请填写有效的参数对象。'; }
}
</script>

<template>
  <form v-if="input" @submit.prevent="submit">
    <p v-if="fields.length || advanced">服务器未保存原参数，请按任务启动时的取值填写。</p>
    <label v-for="[name, field] of fields" :key="name" v-show="!raw.trim() && ['string','number','integer','boolean'].includes(field?.type)">
      {{ field?.title || name }}
      <select v-if="field?.type==='boolean'" v-model="values[name]" :required="!raw.trim() && input.required?.includes(name)">
        <option value="">未指定</option><option value="true">是</option><option value="false">否</option>
      </select>
      <input v-else v-model="values[name]" :type="['number','integer'].includes(field?.type)?'number':'text'" :step="field?.type==='integer'?1:'any'"
        :required="!raw.trim() && ['string','number','integer'].includes(field?.type) && input.required?.includes(name)" autocomplete="off"/>
    </label>
    <details v-if="fields.length || advanced" :open="!!advanced && !fields.length">
      <summary>使用完整参数</summary>
      <textarea v-model="raw" aria-label="完整任务参数" placeholder="粘贴原始 JSON 参数，留空则使用上面的取值"/>
    </details>
    <button class="ia-main" :disabled="busy">继续运行</button>
  </form>
  <p v-if="error" role="alert" class="ia-error">{{ error }}</p>
</template>

<style scoped>
input,textarea { display:block;width:100%;border-radius:7px;border:1px solid var(--ob-chat-border);padding:8px;background:var(--ob-chat-bg);color:inherit;font:inherit; }
textarea { min-height:80px; }
details { margin:10px 0; }
summary { cursor:pointer;color:var(--ob-chat-subtle); }
@media(max-width:760px){input,textarea{font-size:16px}}
</style>
