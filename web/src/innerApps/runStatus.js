// A waiting run may resume under the same id after the owner supplies input.
const active = new Map(Object.entries({
  pending: '排队中', queued: '排队中', running: '运行中', waiting: '等待输入',
  verifying: '核实中', cancelling: '停止中', stopping: '停止中',
}));

export const activeRunLabel = state => active.get(state) || '';
export const unknownEffect = record => record.effectUnknown || record.state === 'unknown';
export const verifyEffect = '外部操作的结果尚未核实，请先核对实际状态，不要重复提交。';
