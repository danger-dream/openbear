import {Api} from '../api.js';

export async function request(action, params = {}) {
  try {
    return await Api.innerApp({...params, action});
  } catch (e) {
    const body = e.response?.data;
    const error = new Error(body?.message || (e.response?.status === 404 ? '未找到内应用或当前服务不支持此功能' : '内应用暂时不可用，请稍后重试'));
    error.code = body?.code;
    throw error;
  }
}
