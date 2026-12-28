import {Bell, Bot, Boxes, CalendarClock, CircleAlert, CircleCheck, CircleHelp, Globe, Monitor, Package, Send, Server, Webhook} from '@lucide/vue';

export const targetKinds = [
  {kind:'tg', name:'Telegram', icon:Send, empty:'当前账号没有可用的 Telegram 本人目标。'},
  {kind:'browser', name:'浏览器', icon:Globe, empty:'在浏览器或主屏幕应用中开启通知后，设备会显示在这里。'},
  {kind:'desktop', name:'桌面客户端', icon:Monitor, empty:'在桌面客户端登录并开启本机通知后，设备会显示在这里。'},
];
export function targetName(target) {
  return target.kind === 'tg' ? 'Telegram 本人' : target.name || (target.kind === 'browser' ? '浏览器' : '桌面客户端');
}
const labels = {
  completed:'任务完成', failed:'任务失败或中断', waiting:'等待确认', agent:'Agent 完成',
  cron_completed:'定时任务完成', cron_failed:'定时任务异常', webhook_completed:'触发器处理完成', webhook_failed:'触发器异常',
  server:'服务器提醒', ddns:'动态域名提醒', instance:'实例提醒', update:'主控更新',
};
const icons = {completed:CircleCheck, failed:CircleAlert, waiting:CircleHelp, agent:Bot,
  cron_completed:CalendarClock, cron_failed:CircleAlert, webhook_completed:Webhook, webhook_failed:CircleAlert,
  server:Server, ddns:Globe, instance:Boxes, update:Package};
export const eventIcon = type => Object.hasOwn(icons, type) ? icons[type] : Bell;
export const eventLabel = type => Object.hasOwn(labels, type) ? labels[type] : '通知';
export function noticeTime(ms) {
  if (!ms) return '';
  const date = new Date(ms), now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}-`;
  const prefix = date.toDateString() === now.toDateString() ? '' : `${year}${pad(date.getMonth()+1)}-${pad(date.getDate())} `;
  return `${prefix}${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
