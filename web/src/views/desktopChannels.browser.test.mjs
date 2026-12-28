import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startBrowserTestServer, waitForBrowserReady } from '../browserTestServer.mjs';
import { createPendingBackend } from '../pendingConversationsFixture.mjs';

const { chromium } = createRequire(import.meta.url)('../testing/playwright.cjs');
const html = `<!doctype html><html lang="zh-CN" class="obd-win"><head><meta charset="utf-8"></head>
<body><div id="app" class="settings-ui"></div><script type="module" src="/@id/__x00__virtual:desktop-channels"></script></body></html>`;
const entry = `
import { createApp, h, KeepAlive, ref } from 'vue';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
import 'element-plus/theme-chalk/dark/css-vars.css';
import '/src/style.css';
import '/src/dark-theme.css';
import '/src/admin-mobile.css';
import '/src/mobile-overlays.css';
import '/src/mobile-inputs.css';
import '/src/views/settings-ui.css';
import ChannelsView from '/src/views/ChannelsView.vue';
const shown = ref(true);
window.showChannels = value => shown.value = value;
createApp({ render: () => h(KeepAlive, null, {
  default: () => shown.value ? h(ChannelsView, {desktopSettings:true}) : h('div', '其他设置'),
}) }).use(ElementPlus).mount('#app');`;
const plugin = {
  name:'desktop-channels-fixture',
  resolveId(id) { if (id === 'virtual:desktop-channels') return '\0' + id; },
  load(id) { if (id === '\0virtual:desktop-channels') return entry; },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url !== '/__channels') return next();
      res.setHeader('content-type', 'text/html');
      res.end(html);
    });
  },
};
function model(id, price) {
  return {
    id, name:id, input:['text','image','audio'], contextWindow:256000, maxTokens:32000,
    reasoning:true, thinkingLevels:['low','high'], defaultThinkingLevel:'high', modelsDev:{bound:false},
    cost:{input:price, output:8, tiers:[{contextTokens:130000, output:12}]}, supportsFast:true,
    fastCost:{input:4, output:16, tiers:[{contextTokens:130000, output:24}]},
    fastRequest:{body:{service_tier:'priority'}, headers:{}}, stats:{calls:22, ok_count:20, fail_count:2, cost_usd:3},
  };
}
function channel(name, models) {
  return { name, models, modelCount:models.length, baseUrl:'https://fixture.invalid', protocol:'chat', enabled:true, stats:{calls:44, ok_count:40, fail_count:4, cost_usd:6} };
}

test('desktop channels: grouped browsing, per-provider edits, hidden drafts and manual order', { skip:!chromium, timeout:180000 }, async t => {
  const server = await startBrowserTestServer(t, { name:'desktop-channels', plugins:[plugin], entries:['virtual:desktop-channels','/src/views/ChannelsView.vue'] });
  t.after(() => server.close());
  const browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', headless:true, args:['--no-sandbox']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:572, height:514}, reducedMotion:'reduce'});
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  const a = channel('A', [model('shared', 1), model('alpha', 9)]);
  const b = channel('B', [model('shared', 6)]);
  const c = channel('C', Array.from({length:400}, (_, i) => model(`model-${i}`, 0)));
  a.models[0].modelsDev = {bound:true, providerId:'catalog', modelId:'catalog-shared'};
  b.models[0].contextWindow = 800000;
  let catalogAvailable = true, rejectOrder = false;
  let unblock;
  const hold = new Promise(resolve => { unblock = resolve; });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.postDataJSON();
    requests.push({ path, method:req.method(), body });
    if (path === '/api/channels') {
      // Only B is a summary, with the same ID as the first full record in A.
      return route.fulfill({json:{ ok:true, primaryModel:'A/shared', modelsDev:{available:catalogAvailable}, providers:[a,{...b,models:[{id:'shared'}]},c] }});
    }
    if (path === '/api/channels/B') { await hold; return route.fulfill({json:{ok:true, provider:b}}); }
    if (path === '/api/channels/B/models/shared' && req.method() === 'PATCH') b.models[0].name = body.name;
    else if (path === '/api/channels/A/models/reorder' || path === '/api/channels/C/models/reorder') {
      if (rejectOrder) return route.fulfill({json:{ok:false,error:'排序未保存'}});
      const group = path.includes('/A/') ? a : c;
      group.models.sort((x,y) => body.order.indexOf(x.id) - body.order.indexOf(y.id));
    }
    else if (path !== '/api/models-dev/match') errors.push(`unexpected request ${req.method()} ${path}`);
    return route.fulfill({json:{ok:true, items:[]}});
  });
  await page.goto(server.base + '/__channels');
  const row = name => page.locator(`tr[data-ob-key="model:${name}"]`);
  const press = key => page.keyboard.press(key);
  const dirty = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', {cancelable:true})));
  const inspector = page.locator('.cw-inspect');
  const grip = page.getByRole('separator', {name:'调整模型列表与属性的大小'});
  const checkTotals = () => page.waitForFunction(() => {
    const group = document.querySelector('.cw-section');
    const model = group.parentElement.querySelector('.cw-record');
    const right = el => el.getBoundingClientRect().right;
    return right(group.querySelector('.cw-icon')) <= group.querySelector('.cw-total').getBoundingClientRect().left
      && ['calls','success','spend'].every(col => {
        const selector = `td[data-col=${col}] span`;
        const total = group.querySelector(selector), value = model.querySelector(selector);
        return total && value && Math.abs(right(total) - right(value)) < 1;
      });
  });
  await waitForBrowserReady(page, row('A/shared'), errors);
  await checkTotals();
  assert.equal(await inspector.locator('.cw-identity code').innerText(), 'A/shared');
  assert.equal(await inspector.locator('.cw-default').innerText(), '全局默认');
  assert.equal(await row('B/shared').count(), 0);
  assert.equal(await inspector.locator('.cw-prices tbody tr').count(), 4);
  assert.ok(await page.locator('.cw-record').count() < 60);
  await row('A/shared').click();
  await press('ArrowDown');
  unblock();
  await row('B/shared').waitFor();
  assert.equal(await row('A/alpha').getAttribute('aria-selected'), 'true');
  assert.deepEqual(requests.map(r => r.path), ['/api/channels', '/api/channels/B']);
  await press('End');
  await row('C/model-399').waitFor();
  assert.equal(await row('C/model-399').getAttribute('aria-selected'), 'true');
  await press('Home');
  await row('A/shared').waitFor();
  const price = page.locator('th[data-col=fee] button');
  await price.click();
  assert.equal(await page.locator('tr.cw-record').first().getAttribute('data-ob-key'), 'model:A/alpha');
  await price.click();
  await price.click();
  assert.ok(!requests.some(r => r.method !== 'GET'));
  await press('Control+f');
  await page.keyboard.type('shared');
  await press('Enter');
  await press('ArrowDown');
  assert.equal(await row('B/shared').getAttribute('aria-selected'), 'true');
  assert.equal(await inspector.locator('.cw-identity code').innerText(), 'B/shared');
  const promote = inspector.getByRole('button', {name:'设为全局默认模型'});
  assert.match(await promote.getAttribute('title'), /B\/shared.*全局默认模型/);
  await press('F9');
  assert.equal(await inspector.isVisible(), false);
  await press('F9');
  await grip.waitFor();
  const start = await grip.boundingBox();
  await page.mouse.move(start.x + 70, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 70, start.y + 36, {steps:5});
  await page.mouse.up();
  assert.ok((await grip.boundingBox()).y >= start.y + 34);
  await grip.dblclick();
  await row('B/shared').dblclick();
  const editor = page.locator('.channels-dialog:visible');
  const name = editor.getByLabel('显示名');
  await name.waitFor();
  assert.equal(await editor.getByLabel('上下文窗口').inputValue(), '800000');
  assert.ok(await editor.locator('.catalog-el-select').isVisible());
  assert.equal(await dirty(), false);
  await name.fill('edited B');
  await page.evaluate(() => window.showChannels(false));
  await editor.waitFor({state:'hidden'});
  assert.equal(await dirty(), true);
  await page.evaluate(() => window.showChannels(true));
  assert.equal(await name.inputValue(), 'edited B');
  catalogAvailable = false;
  await editor.getByRole('button', {name:'保存',exact:true}).click();
  await editor.waitFor({state:'hidden'});
  await row('B/shared').getByText('edited B').waitFor();
  assert.equal(await dirty(), false);
  const patch = requests.find(r => r.method === 'PATCH');
  assert.equal(patch.path, '/api/channels/B/models/shared');
  assert.deepEqual(patch.body.fastRequest, b.models[0].fastRequest);
  assert.deepEqual(patch.body.fastCost, b.models[0].fastCost);
  assert.deepEqual(patch.body.cost, b.models[0].cost);
  assert.deepEqual(patch.body.input, b.models[0].input);
  await row('B/shared').click();
  await press('Enter');
  await editor.waitFor();
  const source = editor.locator('.models-dev-source-field');
  assert.equal((await source.innerText()).trim(), '公共模型目录暂不可用，可手动填写参数');
  assert.equal(await source.locator('.catalog-el-select').count(), 0);
  await press('Escape');
  await editor.waitFor({state:'hidden'});
  await row('A/shared').click();
  await inspector.getByRole('button', {name:'管理绑定'}).click();
  await editor.waitFor();
  assert.match(await source.innerText(), /catalog-shared/);
  assert.ok(await source.getByRole('button', {name:'解除绑定'}).isVisible());
  assert.equal(await source.locator('.catalog-el-select').count(), 0);
  await press('Escape');
  await editor.waitFor({state:'hidden'});
  await page.getByRole('button', {name:'A 渠道操作',exact:true}).click({button:'right'});
  await page.getByRole('menuitem', {name:'调整模型顺序'}).click();
  await page.getByRole('button', {name:'下移 shared'}).click();
  await page.getByRole('button', {name:'完成排序'}).click();
  assert.deepEqual(requests.filter(r => r.path.endsWith('/reorder')), [
    {path:'/api/channels/A/models/reorder', method:'POST', body:{order:['alpha','shared']}},
  ]);
  const dragRow = async (from, to, after = false) => {
    const origin = await from.boundingBox(), target = await to.boundingBox();
    await page.mouse.move(origin.x + 12, origin.y + origin.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + 36, target.y + target.height * (after ? .8 : .5), {steps:6});
  };
  const orders = () => requests.filter(r => r.path.endsWith('/reorder')).map(r => r.body.order);
  const firstKey = () => page.locator('.cw-record').first().getAttribute('data-ob-key');
  await page.getByRole('searchbox').fill('');
  await row('A/alpha').waitFor();
  await row('A/alpha').click();
  await press('Home');
  assert.equal(await firstKey(), 'model:A/alpha');
  await dragRow(row('A/shared'), row('A/alpha'));
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('.cw-record')?.dataset.obKey === 'model:A/shared', null, {timeout:3000});
  assert.deepEqual(orders(), [['alpha','shared'],['shared','alpha']]);
  assert.equal(await inspector.locator('.cw-identity code').innerText(), 'A/shared');
  await row('B/shared').waitFor();
  await dragRow(row('A/shared'), row('B/shared'));
  await page.mouse.up();
  await dragRow(row('A/shared'), row('A/alpha'), true);
  await press('Escape');
  await page.mouse.up();
  assert.equal(orders().length, 2);
  assert.equal(await firstKey(), 'model:A/shared');
  await price.click();
  await dragRow(row('A/shared'), row('A/alpha'));
  await page.mouse.up();
  await page.getByRole('searchbox').fill('shared');
  assert.equal(await page.locator('.cw-model-handle').count(), 0);
  await page.getByRole('button', {name:'清空搜索，恢复手动顺序'}).click();
  assert.equal(orders().length, 2);
  assert.equal(await firstKey(), 'model:A/shared');
  await row('A/shared').click();
  await press('Alt+ArrowDown');
  await page.waitForFunction(() => document.querySelector('.cw-record')?.dataset.obKey === 'model:A/alpha');
  assert.deepEqual(orders().at(-1), ['alpha','shared']);
  assert.equal(await inspector.locator('.cw-identity code').innerText(), 'A/shared');
  rejectOrder = true;
  await page.locator('.cw-manual').waitFor();
  await dragRow(row('A/shared'), row('A/alpha'));
  await page.mouse.up();
  await page.getByText('排序未保存').first().waitFor();
  assert.equal(await firstKey(), 'model:A/alpha');
  rejectOrder = false;
  await page.reload();
  await row('A/alpha').waitFor();
  assert.equal(await firstKey(), 'model:A/alpha');
  await row('A/alpha').click();
  await press('End');
  const last = row('C/model-399');
  await last.waitFor();
  const origin = await last.boundingBox(), viewport = await page.locator('.cw-table').boundingBox();
  await page.mouse.move(origin.x + 57, origin.y + 12);
  await page.mouse.down();
  await page.mouse.move(origin.x + 57, viewport.y + 62, {steps:6});
  await last.waitFor({state:'detached',timeout:4000});
  await page.mouse.move(origin.x + 57, viewport.y + 115);
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('.cw-manual [aria-selected=true]')?.dataset.obKey === 'model:C/model-399');
  const ids = orders().at(-1);
  assert.equal(ids.length, 400);
  assert.ok(ids.indexOf('model-399') < 390);
  assert.deepEqual(ids.filter(id => id !== 'model-399'), Array.from({length:399}, (_,i) => `model-${i}`));
  await last.click();
  await press('Home');
  for (const [width, height, platform] of [[320,350,'win'],[390,514,'linux'],[1310,812,'mac']]) {
    await page.evaluate(os => { document.documentElement.className = `obd-${os} dark`; }, platform);
    await page.setViewportSize({width,height});
    await page.waitForFunction(w => document.querySelector('.cw-grip')?.getAttribute('aria-orientation') === (w >= 930 ? 'vertical' : 'horizontal'), width);
    await checkTotals();
    await press('F9');
    await inspector.waitFor({state:'hidden'});
    await dragRow(row('A/shared'), row('A/alpha'));
    const line = await page.locator('.cw-insert').boundingBox();
    assert.ok(line && Math.abs(line.y - (await row('A/alpha').boundingBox()).y) <= 1, `insertion boundary on ${platform}`);
    await press('Escape');
    await page.mouse.up();
    await press('F9');
    await inspector.waitFor();
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.cw-commands,.cw-table,.cw-attributes,.cw-inspect')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), []);
  }
  assert.deepEqual(errors, []);
});

test('the open desktop chat follows model-order notifications without changing its active model', { skip:!chromium, timeout:120000 }, async t => {
  const server = await startBrowserTestServer(t, { name:'desktop-model-order', plugins:[], entries:['/src/main.js','/src/App.vue'] });
  t.after(() => server.close());
  const browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', headless:true, args:['--no-sandbox']});
  t.after(() => browser.close());
  const page = await browser.newPage(), backend = createPendingBackend(), errors = [];
  const models = ['gpt-one','gpt-two'].map(label => ({provider:'A', label, key:`A/${label}`, thinkingLevels:['low']}));
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.obd = {activity(){}, settingsStatus(){}, onSettingsEvent(fn){window.notifySettings = fn;}};
  });
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url());
    const {json} = backend.handle({path:url.pathname, method:req.method(), query:Object.fromEntries(url.searchParams)});
    if (url.pathname.endsWith('/rath/options')) Object.assign(json, {models, primaryModel:'A/gpt-one'});
    if (url.pathname.endsWith('/current/state')) json.model = 'A/gpt-one';
    return route.fulfill({json});
  });
  await page.routeWebSocket('**/api/**', backend.socket);
  await page.goto(server.base + '/chat?id=current');
  await page.getByRole('button', {name:'运行配置',exact:true}).click();
  const names = page.locator('.rcm-group .rcm-model-name');
  await names.first().waitFor();
  assert.deepEqual(await names.allTextContents(), ['gpt-one','gpt-two']);
  models.reverse();
  await page.evaluate(() => window.notifySettings('models'));
  await page.waitForFunction(() => document.querySelector('.rcm-group .rcm-model-name')?.textContent === 'gpt-two', null, {timeout:3000});
  assert.deepEqual(await names.allTextContents(), ['gpt-two','gpt-one']);
  assert.equal(await page.locator('.rcm-group .is-selected .rcm-model-name').innerText(), 'gpt-one');
  assert.deepEqual(errors, []);
});
