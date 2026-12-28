import {apiError} from '../../api.js';

export const roles = [
  {kind: 'main', field: 'is_active', tag: '主控', title: '主提示词', hint: '新会话默认使用这份'},
  {kind: 'agent', field: 'is_agent_active', tag: 'Agent', title: 'Agent 提示词', hint: '新建的 Agent 使用这份'},
  {kind: 'assistant', field: 'is_assistant_active', tag: '页面助手', title: '页面助手提示词', hint: '新建的助手对话使用这份'},
];
export const personaBlocked = t => Boolean(t?.is_agent_active || t?.is_assistant_active);
export function uses(t) {
  const tags = roles.filter(r => t?.[r.field]).map(r => r.tag);
  if (t?.is_persona && !personaBlocked(t)) tags.push('人设');
  return tags;
}
export const dirty = row => !row.saved || row.saved.name !== row.name || row.saved.content !== row.content;
export const size = text => Array.from(text).length.toLocaleString('zh-CN');

export function checked(result) {
  if (!result || result.ok === false) throw new Error(result?.error || '未收到有效的响应');
  return result;
}

export function failure(e) {
  const code = apiError(e);
  const messages = {
    builtin_template_kinds_required: '请至少选择一种模板',
    unsupported_builtin_template_kind: '所选模板类型不受支持',
    bundled_template_unavailable: '当前安装中的提示词文件不可用',
    bundled_template_validation_failed: '随版本模板未通过校验',
    bundled_personas_unavailable: '无法读取当前安装中的人设文件',
    bundled_persona_validation_failed: '本地人设未通过校验',
    template_not_found: '模板不存在，请刷新模板库',
    template_render_error_marker: '输出中包含错误标记，请检查正文和参数',
    'Network Error': '无法连接主控，请检查网络后重试',
  };
  if (e?.response?.status === 403) return '没有执行此操作的权限';
  if (e?.response?.status === 409 && String(e.response.data).includes('memory operation')) return '记忆操作正在运行，请稍后重试';
  return messages[code] || code;
}
