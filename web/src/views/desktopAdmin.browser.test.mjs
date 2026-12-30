import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer, waitForBrowserReady} from '../browserTestServer.mjs';

const {chromium} = createRequire(import.meta.url)('../testing/playwright.cjs');
const views = {agents: 'RathAgentsView', sessions: 'SessionsView', logs: 'LogsView', client: 'ClientDownloadsView'};
const html = `<!doctype html><html class="obd-preferences obd-linux"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body><div id="app"></div><script type="module" src="/@id/__x00__virtual:desktop-admin"></script></body></html>`;
const entry = `
import {createApp, h, KeepAlive, ref} from 'vue';
import {installGlobalComponents} from 'virtual:openbear-global-components';
import {defineLazyView} from '/src/lazyView.js';
import 'element-plus/dist/index.css'; import 'element-plus/theme-chalk/dark/css-vars.css';
import '/src/style.css'; import '/src/dark-theme.css'; import '/src/admin-mobile.css';
import '/src/mobile-overlays.css'; import '/src/mobile-inputs.css'; import '/src/views/settings-ui.css';
const sections = {${Object.entries(views).map(([key, name]) => `${key}: defineLazyView(() => import('/src/views/${name}.vue'))`).join(',')}};
const current = ref(''), development = ref(false);
window.enableDevelopment = enabled => { development.value = enabled; };
const app = createApp({render: () => h(KeepAlive, null, {default: () => current.value
  ? h(sections[current.value], {key: current.value, desktopSettings: true,
      ...(current.value === 'client' ? {developmentDownloads:development.value} : {})}) : null})});
installGlobalComponents(app); app.mount('#app');
window.showSection = key => { current.value = key; };
`;
const fixture = {
  name: 'desktop-admin-entry',
  resolveId(id) { if (id === 'virtual:desktop-admin') return '\0virtual:desktop-admin'; },
  load(id) { if (id === '\0virtual:desktop-admin') return entry; },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url !== '/__desktop' && req.url !== '/login') return next();
      res.setHeader('content-type', 'text/html');
      res.end(req.url === '/login' ? '<body>mock login</body>' : html);
    });
  },
};

const repo = 'https://github.com/org/desktop/releases/download';
const files = Object.fromEntries(['win-x64.exe', 'mac-arm64.dmg', 'linux-amd64.deb', 'linux-x86_64.rpm', 'linux-x86_64.AppImage',
  'linux-arm64.deb', 'linux-aarch64.rpm', 'linux-arm64.AppImage'].map(key => [key, `${repo}/client-v1.0.0/OBd-1.0.0-${key}`]));
const button = (root, name) => root.getByRole('button', {name, exact: true});
const canLeave = page => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', {cancelable: true})));

test('desktop management panes keep drafts, use real session identity, and request details only on demand', {skip: !chromium, timeout: 180000}, async t => {
  const server = await startBrowserTestServer(t, {name: 'desktop-admin', plugins: [fixture],
    entries: ['virtual:desktop-admin', ...Object.values(views).map(view => `/src/views/${view}.vue`)]});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await server.close(); } });
  browser = await chromium.launch({headless: true, executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  const page = await browser.newPage({viewport: {width: 572, height: 514}});
  page.setDefaultTimeout(10000);
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  let preset = {id: 3, name: '校对', agent_key: 'reviewer', description: '检查文档', enabled: true, tool_allowlist: ['offline-mcp']};
  const now = Math.floor(Date.now() / 1000);
  const sessions = [
    {id: 41, current: false, ip: '198.51.100.7', userAgent: 'iPhone Safari/1', lastSeenAt: now - 800},
    {id: 42, current: true, ip: '192.0.2.2', userAgent: 'Linux OpenBearDesktop/1.0', lastSeenAt: now},
  ];
  const render = Array.from({length: 12}, (_, id) => ({id: id + 1, ts: now - id, ms: 2, template_name: `提示词 ${id + 1}`, output_len: 20, client_ip: `192.0.2.${id}`}));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== server.base) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const key = `${req.method()} ${url.pathname}`;
    requests.push({key, params: Object.fromEntries(url.searchParams), body: req.postDataJSON()});
    const send = (json, status = 200) => route.fulfill({json, status});
    switch (key) {
      case 'GET /api/rath/agents': return send({items: [preset]});
      case 'GET /api/rath/options': return send({models: [], tools: [{name: 'Read'}]});
      case 'GET /api/settings': return send({values: {'rath.enabled': true, 'rath.maxConcurrentTasks': 5}});
      case 'PUT /api/rath/agents/3': preset = {...preset, name: req.postDataJSON().name}; return send({ok: true});
      case 'GET /api/auth/sessions': return send({items: sessions});
      case 'DELETE /api/auth/sessions/41': return send({ok: false, error: 'session_not_found'}, 404);
      case 'DELETE /api/auth/sessions/42': return send({ok: true, current: true});
      case 'GET /api/memory/render-logs': {
        const {page, pageSize} = requests.at(-1).params;
        return send({total: render.length, items: render.slice((page - 1) * pageSize, page * pageSize)});
      }
      case 'GET /api/memory/render-logs/1': return send({item: {...render[0], output: '完整输出', params_json: '{"role":"reader"}'}});
      case 'GET /api/audit-logs': return send({total: 1, items: [{id: 7, kind: 'settings.update', created_at: now, detail: {path: 'rath.enabled'}}]});
      case 'GET /api/client/installers': return send(url.searchParams.has('check') ? {error: 'no_client_release'} : {runtimeVersion: '1.0.0', version: '1.0.1', files});
      default: errors.push(key); return send({error: 'unexpected request'}, 500);
    }
  });
  const calls = key => requests.filter(request => request.key === key);
  const dialog = page.getByRole('dialog');
  const closed = () => dialog.waitFor({state: 'hidden'});
  const ready = () => page.locator('.obd-admin-content[aria-busy=false]').waitFor();
  const show = async (key, title) => {
    await page.evaluate(name => window.showSection(name), key);
    await waitForBrowserReady(page, page.getByRole('heading', {name: title, exact: true}), errors);
    await ready();
    for (const [width, height] of [[1100, 780], [390, 844], [320, 640], [572, 514]]) {
      await page.setViewportSize({width, height});
      for (const dark of [false, true]) {
        assert.ok(await page.evaluate(dark => {
          document.documentElement.classList.toggle('dark', dark);
          return ['html', '.obd-admin-head', '.obd-admin-content'].every(selector => {
            const el = document.querySelector(selector);
            return el.scrollWidth <= el.clientWidth + 1;
          });
        }, dark), `${key} ${width} ${dark ? 'dark' : 'light'}: no horizontal scroll`);
      }
    }
  };
  await page.goto(server.base + '/__desktop');
  await page.waitForFunction(() => typeof window.showSection === 'function');
  await show('agents', 'Agent 预设');
  assert.deepEqual(requests.map(r => r.key).sort(), ['GET /api/rath/agents', 'GET /api/rath/options', 'GET /api/settings']);
  assert.match(await page.locator('.extra-row').innerText(), /每个会话的 Agent 并发上限.*5 个任务/s);
  await button(page, '编辑').click();
  await dialog.getByLabel('名称').waitFor();
  assert.ok(await canLeave(page));
  await dialog.getByLabel('名称').fill('未保存草稿');
  await dialog.getByLabel('Read', {exact: true}).check();
  assert.equal(await canLeave(page), false);
  await show('logs', '系统日志');
  await closed();
  assert.equal(await canLeave(page), false, 'cached editor still protects the draft');
  assert.equal(calls('GET /api/memory/render-logs/1').length, 0);
  await page.getByLabel('筛选本页日志').fill('提示词 1');
  assert.equal(await page.locator('.ledger-row').count(), 2);
  await page.locator('.ledger-row').first().click();
  await dialog.getByText('完整输出').waitFor();
  await button(dialog, '输入参数').click();
  assert.match(await dialog.locator('pre').innerText(), /reader/);
  await button(dialog, '关闭').click(); await closed();
  await page.getByLabel('筛选本页日志').fill('');
  await button(page, '下一页').click(); await ready();
  assert.equal(calls('GET /api/memory/render-logs').at(-1).params.page, '2');
  await button(page, '审计日志').click(); await ready();
  await page.getByLabel('操作类型').selectOption('settings.update'); await ready();
  assert.equal(calls('GET /api/audit-logs').at(-1).params.kind, 'settings.update');
  await page.locator('.ledger-row').first().click();
  await dialog.getByText(/rath\.enabled/).waitFor();
  await button(dialog, '关闭').click(); await closed();
  await show('agents', 'Agent 预设');
  assert.equal(calls('GET /api/rath/agents').length, 2);
  assert.equal(await dialog.getByLabel('名称').inputValue(), '未保存草稿');
  await button(dialog, '保存预设').click(); await closed(); await ready();
  assert.deepEqual(calls('PUT /api/rath/agents/3')[0].body, {name: '未保存草稿', toolAllowlist: ['offline-mcp', 'Read'], expectedToolAllowlist: ['offline-mcp']});
  assert.ok(await canLeave(page));
  await button(page, '新建预设').click();
  await dialog.getByLabel('名称').fill('新草稿');
  assert.equal(await canLeave(page), false);
  await button(dialog, '取消').click(); await closed();
  assert.ok(await canLeave(page));
  await show('client', '客户端下载');
  assert.deepEqual(await page.locator('.file-links a').evaluateAll(nodes => nodes.map(a => a.href)), Object.values(files));
  assert.deepEqual(await page.locator('.core-download, .metadata a').evaluateAll(nodes => nodes.map(a => a.href)),
    ['core.asar', 'manifest.json', 'manifest.sig'].map(file => `${repo}/client-v1.0.1/${file}`));
  await button(page, '刷新客户端下载').click(); await ready();
  assert.equal(await page.locator('.file-links a').count(), 0);
  await page.getByText(/还没有可下载的公开版/).waitFor();
  assert.equal(await page.locator('.download-source').count(), 0);
  await page.evaluate(files => {
    window.saved = [];
    window.obdSettings = {
      developmentFiles: async () => ({version:'1.0.2-dev.9', runtimeVersion:'1.0.2-dev.7', sha256:'f'.repeat(64), files}),
      downloadDevelopment: async (sha, name) => { window.saved.push(name); return true; },
    };
    window.enableDevelopment(true);
  }, Object.keys(files));
  await show('client', '客户端下载');
  assert.equal(await page.locator('.release-version').innerText(), '开发版 v1.0.2-dev.9');
  assert.equal(await page.getByText(/安装包内置/).isVisible(), false);
  await button(page, '下载 Windows · x64 EXE').click();
  await page.locator('.release-details summary').click();
  assert.match(await page.locator('.package-version').innerText(), /安装包内置 v1\.0\.2-dev\.7/);
  await button(page, '下载 ASAR').click();
  assert.deepEqual(await page.evaluate(() => window.saved), ['win-x64.exe', 'core.asar']);
  await button(page, '公开版').click(); await ready();
  assert.equal(await page.locator('.file-links a').count(), 8);
  await button(page, '主控开发版').click(); await ready();
  assert.equal(await page.locator('.file-links button').count(), 8);
  await page.evaluate(() => window.enableDevelopment(false)); await ready();
  assert.equal(await page.locator('.file-links button, .download-source').count(), 0);
  await show('sessions', '登录设备');
  assert.match(await page.locator('.current-device').innerText(), /192\.0\.2\.2/);
  await button(page, '撤销登录').click();
  assert.match(await dialog.innerText(), /198\.51\.100\.7/);
  await button(dialog, '取消').click(); await closed();
  assert.equal(calls('DELETE /api/auth/sessions/41').length, 0);
  await button(page, '撤销登录').click(); await button(dialog, '撤销登录').click(); await closed();
  await page.getByText('没有其他已登录的设备').waitFor();
  assert.equal(calls('DELETE /api/auth/sessions/41').length, 1);
  await button(page, '退出本机').click();
  assert.match(await dialog.innerText(), /192\.0\.2\.2/);
  await button(dialog, '退出本机').click(); await page.waitForURL(server.base + '/login');
  assert.equal(calls('DELETE /api/auth/sessions/42').length, 1);
  assert.deepEqual(errors, []);
});
