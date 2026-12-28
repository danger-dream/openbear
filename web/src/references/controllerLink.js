import {computed} from 'vue';
import {authMode} from '../authMode.js';
import {referenceCatalog} from './catalog.js';

export const linkState = computed(() => referenceCatalog.connection);
export const reconnecting = computed(() => ['restarting', 'retrying', 'offline'].includes(linkState.value));
export const connectionTitle = computed(() => {
  const server = ['managed', 'gateway'].includes(authMode.value) ? '服务' : '主控';
  switch (linkState.value) {
    case 'online': return `${server}已连接`;
    case 'restarting': return `${server}重启中`;
    case 'retrying': return `${server}连接中断`;
    case 'offline': return '网络已断开';
    case 'expired': return '登录已失效，请重新登录';
    default: return `正在连接${server}`;
  }
});
