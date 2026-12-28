import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer, waitForBrowserReady} from '../browserTestServer.mjs';

const {chromium} = createRequire(import.meta.url)('../testing/playwright.cjs');
const html = `<!doctype html><html class="obd-linux"><meta charset="utf-8"><div id="app" class="settings-ui"></div>
  <script type="module" src="/@id/__x00__virtual:desktop-system-test"></script></html>`;
const entry = `import {createApp, h, KeepAlive, ref} from 'vue';
  import ElementPlus from 'element-plus'; import 'element-plus/dist/index.css';
  import '/src/theme.js'; import '/src/style.css'; import '/src/dark-theme.css';
  import '/src/mobile-inputs.css'; import '/src/views/settings-ui.css';
  import SettingsView from '/src/views/SettingsView.vue';
  const visible = ref(true), target = ref({path:'browser.maxBodyBytes', serial:1});
  window.reveal = path => { target.value = {path, serial:target.value.serial+1}; };
  window.show = value => { visible.value = value; };
  window.restarts = 0;
  createApp({render: () => h(KeepAlive, {}, () => visible.value ? h(SettingsView, {
    desktopSettings:true, desktopTarget:target.value, onRestart:()=>window.restarts++
  }) : null)}).use(ElementPlus).mount('#app');`;

// Deliberately advertise controller-only specs even to the managed client: a
// previous server can advertise more fields than this page is allowed to show.
function backend() {
  const specs = {}, values = {}, calls = [];
  const models = [{key:'a/default', label:'默认模型'}];
  function section(key, title, fields) {
    const paths = fields.map(([path, title, kind, value, extra]) => {
      specs[path] = {path, title, kind, group:key, desc:`配置${title}`, effect:'立即生效', ...extra};
      values[path] = value;
      return path;
    });
    return {key, title, paths};
  }
  const domains = [
    {key:'agent', title:'Agent', sections:[
      section('agent', '运行与会话', [['agent.noProgressRounds', '连续无进展轮数', 'int', 8, {min:1}]]),
      section('rath', '子 Agent', [['rath.enabled', '启用子 Agent', 'bool', true, {effect:'需要重启'}]]),
    ]},
    {key:'tools', title:'工具', sections:[section('bash', '执行', [['tools.timeout', '执行时间', 'int', 30]])]},
    {key:'browser', title:'浏览器', sections:[section('browser_limits', '用量限制', [
      ['browser.maxBodyBytes', '请求大小', 'int', 2*1048576, {unit:'MB', displayScale:1048576, min:1, max:16*1048576}],
    ])]},
    {key:'assistant', title:'页面助手', sections:[section('page_assistant', '助手设置', [['assistant.model', '助手模型', 'str', '']])]},
    {key:'memory', title:'记忆', sections:[section('memory', '记忆服务', [['memory.accessKey', '访问密钥', 'str', 'not-for-display', {sensitive:true}]])]},
    {key:'webhooks', title:'外部触发', sections:[section('webhooks_scripts', '脚本运行', [['webhooks.scripts.pythonPath', '解释器', 'str', null]])]},
    {key:'notifications', title:'通知', sections:[section('web_notifications', 'Telegram', [['web.taskNotifications.enabled', '任务通知', 'bool', true]])]},
    {key:'features', title:'可选功能', sections:[section('features', '按需开启', [['features.servers', '主机', 'bool', null]])]},
    {key:'web', title:'Web', sections:[section('web', '监听', [['web.port', '端口', 'int', 1234]])]},
  ];
  const extensions = [{key:'base', label:'基础'}, {key:'child', label:'组合', requires:['base']}];
  async function handle(route, base) {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const path = url.pathname.slice(5), method = req.method(), body = req.postDataJSON();
    calls.push({path, method, body});
    let json;
    if (path === 'settings/specs') json = {domains, specs};
    else if (path === 'settings') json = {values};
    else if (path === 'rath/options') json = {models};
    else if (path === 'conversations/defaults') json = {defaults:{mainModel:'a/default'}};
    else if (path === 'webhooks/environment') json = {runtimes:[{runtime:'python', path:'/test/py'}]};
    else if (path === 'conversation-folders/__system/extensions') {
      if (method === 'PUT') for (const item of extensions) item.enabled = body.enabled.includes(item.key);
      json = {extensions, default:{explicit:true}};
    } else if (method === 'PATCH' && path.startsWith('settings/')) {
      values[path.slice(9)] = body.value;
      json = {};
    } else throw new Error(`Unexpected request ${method} ${path}`);
    await route.fulfill({json:{ok:true, ...json}});
  }
  return {calls, models, handle, specs};
}
const row = (page, path) => page.locator(`[data-path="${path}"]`);
const guarded = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', {cancelable:true})));
const atTarget = page => page.waitForFunction(() => {
  const box = document.querySelector('.cfg-flow'), row = box?.querySelector('[data-path="browser.maxBodyBytes"].expanded');
  return row && Math.abs(row.getBoundingClientRect().top - box.getBoundingClientRect().top - 8) < 2;
});

test('desktop system settings: continuous index, real editors, draft lifetime and permissions', {skip:!chromium, timeout:180000}, async t => {
  const fixture = await startBrowserTestServer(t, {name:'desktop-system', warmupTimeoutMs:120000,
    entries:['virtual:desktop-system-test', '/src/views/desktopSystem/DesktopSystem.vue'], plugins:[{
      name:'desktop-system-test',
      resolveId(id) { if (id === 'virtual:desktop-system-test') return '\0' + id; },
      load(id) { if (id === '\0virtual:desktop-system-test') return entry; },
      configureServer(server) { server.middlewares.use('/__test', (_,res) => { res.setHeader('content-type','text/html'); res.end(html); }); },
    }]});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args:['--no-sandbox']});
  for (const mode of ['controller', 'managed']) {
    const db = backend(), errors = [];
    const page = await browser.newPage({viewport:{width:1050, height:514}});
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(mode => {
      window.__OPENBEAR_AUTH_MODE__ = mode;
      window.obd = {activity(){}, notificationsEnabled(){throw new Error('unexpected local notification access');}};
      localStorage.setItem('openbear.theme.v1', mode === 'managed' ? 'dark' : 'light');
    }, mode);
    await page.route('**/*', route => db.handle(route, fixture.base));
    await page.goto(fixture.base + '/__test');
    const requestSize = row(page, 'browser.maxBodyBytes'), edit = page.locator('.cfg-edit');
    await waitForBrowserReady(page, requestSize, errors);
    await atTarget(page);
    assert.equal(await edit.count(), 0);
    assert.equal(await page.getByText('桌面通知').count(), 0);
    assert.ok(!(await page.content()).includes('not-for-display'));
    assert.equal(await row(page, 'webhooks.scripts.pythonPath').locator('.read-value').innerText(), '/test/py');
    const restart = page.getByRole('button', {name:'重启主控'});
    if (mode === 'managed') {
      assert.equal(await restart.count(), 0);
      assert.equal(await page.getByText('测试通知').count(), 0);
      for (const path of ['features.servers', 'web.port', 'web.taskNotifications.enabled']) assert.equal(await row(page, path).count(), 0);
    } else {
      await restart.click();
      assert.equal(await page.evaluate(() => window.restarts), 1);
      assert.equal(await page.locator('.cfg').count(), Object.keys(db.specs).length);
      await page.getByLabel('定位到Agent').click();
      await page.locator('.subindex').getByText('子 Agent').click();
      await page.locator('.subindex [aria-current]').filter({hasText:'子 Agent'}).waitFor();
      assert.equal(await page.locator('.cfg').count(), Object.keys(db.specs).length);
      const search = page.getByRole('searchbox', {name:'搜索主控配置'});
      await search.fill('脚本 py');
      assert.equal(await page.locator('.cfg').count(), 1);
      await page.evaluate(() => window.reveal('browser.maxBodyBytes'));
      await atTarget(page);
      await page.getByLabel('显示说明').uncheck();
      await atTarget(page);
      await requestSize.locator('.conf-val').click();
      const input = edit.locator('input');
      assert.equal(await input.inputValue(), '2');
      await input.fill('17');
      await input.press('Enter');
      await edit.getByRole('alert').waitFor();
      assert.equal(db.calls.some(c => c.method === 'PATCH'), false);
      await input.fill('1.5');
      await page.evaluate(() => window.show(false));
      await page.locator('.desktop-system').waitFor({state:'hidden'});
      assert.ok(await guarded(page));
      db.models.push({key:'b/new', label:'新增模型'});
      await page.evaluate(() => window.show(true));
      assert.equal(await input.inputValue(), '1.5');
      await input.press('Enter');
      await edit.waitFor({state:'hidden'});
      assert.deepEqual(db.calls.find(c => c.method === 'PATCH').body, {value:1572864});
      assert.equal(await guarded(page), false);
      await row(page, 'assistant.model').locator('.conf-val').click();
      await edit.locator('.el-select').click();
      await page.getByRole('option', {name:'新增模型'}).click();
      await edit.getByText('取消').click();
      assert.equal(await guarded(page), false);
      await page.getByRole('button', {name:'定位到工具'}).click();
      const defaults = page.locator('[data-group="sys-ext"]');
      await defaults.getByText('管理').click();
      await defaults.getByRole('switch', {name:'组合扩展'}).click();
      await defaults.locator('[aria-label="基础扩展"][aria-checked=true]').waitFor();
      assert.deepEqual(db.calls.find(c => c.method === 'PUT').body, {enabled:['base','child'],autoAllow:false});
    }
    for (const width of [572,390,320]) {
      await page.setViewportSize({width, height:514});
      await page.getByLabel('跳至分组').selectOption('browser_limits');
      await page.locator('.domain-picker span').filter({hasText:'浏览器'}).waitFor();
      assert.ok(await page.evaluate(() => [...document.querySelectorAll('.system-commands,.cfg-anchorbar,.cfg-flow,.cfg')]
        .every(el => el.scrollWidth <= el.clientWidth + 1)), `${mode}, ${width}px`);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
});
