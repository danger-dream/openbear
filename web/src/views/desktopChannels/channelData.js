import { Api, apiError } from '../../api';

// The current index includes full model_to_json records. Some older controllers
// return counts, or just IDs/names. Never offer an edit based on a summary.
function hasModels(provider, index) {
  const models = provider?.models;
  return Array.isArray(models) && (provider.modelCount == null || models.length === Number(provider.modelCount))
    && models.every(m => m?.id && Array.isArray(m.input) && m.contextWindow != null && m.maxTokens != null
      && m.cost && (!index || (m.modelsDev && m.stats && Array.isArray(m.thinkingLevels)
        && (!m.supportsFast || (m.fastCost && 'fastRequest' in m)))));
}

function complete(provider, primary) {
  const models = provider.models.map(m => {
    const fullname = `${provider.name}/${m.id}`;
    return { ...m, fullname, primary: fullname === primary };
  });
  return { ...provider, models, modelCount: models.length };
}

export async function readChannelGroups(index, primary, current, publish) {
  const pending = [];
  const groups = index.map((provider, i) => {
    if (hasModels(provider, true)) return complete(provider, primary);
    pending.push(i);
    return { ...provider, pending: true, models: [] };
  });
  publish(groups.slice());
  // Keep the controller's order and publish partial results without waiting for
  // the slowest channel. Superseded reads must not replace a newer snapshot.
  let cursor = 0;
  async function worker() {
    while (current() && cursor < pending.length) {
      const i = pending[cursor++];
      const { name } = index[i];
      try {
        const data = await Api.channel(name);
        if (data?.ok === false || data?.provider?.name !== name || !hasModels(data.provider, false)) {
          throw new Error(data?.error || '渠道详情不完整');
        }
        groups[i] = complete({ ...index[i], ...data.provider }, primary);
      } catch (error) {
        groups[i] = { ...groups[i], pending: false, readError: apiError(error) || '读取失败' };
      }
      if (current()) publish(groups.slice());
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
}

export const rateLabels = { input: '输入', output: '输出', cacheRead: '缓存读', cacheWrite: '缓存写' };
export const rateText = value => value == null ? '—' : String(Number(value));
export const compact = value => value >= 1e6 ? `${+(value / 1e6).toFixed(2)}M`
  : value >= 1000 ? `${+(value / 1000).toFixed(1)}K` : String(value ?? '—');

// Missing prices are meaningful (especially an inherited field in a tier).
// Keep them absent rather than replacing them with an explicit zero.
export function priceTable(cost, label) {
  const rates = row => {
    const result = {};
    for (const [key, name] of Object.entries(rateLabels)) {
      const value = row[key];
      if (value == null || value === '') continue;
      if (!Number.isFinite(+value) || +value < 0) throw new Error(`${label}的${name}费用必须是非负数`);
      result[key] = +value;
    }
    return result;
  };
  const result = rates(cost);
  let last = 0;
  if (cost.tiers?.length) result.tiers = cost.tiers.map(row => {
    const contextTokens = +row.contextTokens;
    if (!Number.isSafeInteger(contextTokens) || contextTokens <= last) throw new Error(`${label}的阶梯阈值必须是递增的正整数`);
    last = contextTokens;
    const values = rates(row);
    if (!Object.keys(values).length) throw new Error(`${label}的每个阶梯至少需要填写一项价格`);
    return { contextTokens, ...values };
  });
  return result;
}
