import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from '../../browserTestServer.mjs';
import {calculator, entry, html, mixed, samples} from './renderFixture.mjs';
import {exportHtml} from './export.js';

const {chromium} = createRequire(import.meta.url)('../../testing/playwright.cjs');

async function mixedRows(page, mount, last) {
  const rows = page.locator('.sheet-row'), toggle = i => rows.nth(i).locator('input').tap();
  const names = () => rows.locator('[data-column="0"] .field-text').allTextContents();
  await mount(mixed);
  assert.equal(await page.evaluate(() => events.some(e => e[0] === 'state')), false, 'opening an app is not a change');
  assert.deepEqual(await names(), mixed.data.map(row => row.问题));
  // Search, column choices and selection are all there without hovering or opening anything.
  for (const control of ['搜索所有列','按平台筛选','选择本页']) assert.equal(await page.getByLabel(control).isVisible(), true);
  assert.equal(await page.getByRole('button',{name:'逐条'}).getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await rows.first().locator('.field-title').allTextContents(), mixed.fields.columns);
  assert.ok(await page.locator('.sheet-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.equal(await rows.nth(3).locator('.field-text').last().innerText(), mixed.data[3].说明);
  assert.equal(await rows.locator('.field-text b').count(), 0, 'data is text, not HTML');
  await rows.nth(2).locator('.field-text').first().tap();
  assert.equal(await last('select'), undefined, 'reading a field does not select the row');
  await page.getByRole('button',{name:'表格',exact:true}).tap();
  assert.deepEqual(await page.locator('.sheet-title').allTextContents(), mixed.fields.columns);
  const heading = page.locator('.sheet-heading').first();
  await heading.tap();
  assert.equal(await heading.getAttribute('data-direction'), 'asc');
  await heading.tap();
  assert.equal(await heading.getAttribute('data-direction'), 'desc');
  await heading.tap();
  assert.deepEqual(await names(), mixed.data.map(row => row.问题));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await toggle(2);
  await page.getByRole('button',{name:'逐条'}).tap();
  assert.equal(await rows.nth(2).getAttribute('aria-selected'), 'true');
  assert.deepEqual((await last('select')).indices, [2]);
  assert.match((await last('select')).label, /原表第 3 行/);
  await toggle(0);
  assert.deepEqual((await last('select')).indices, [0,2]);
  assert.match((await last('select')).label, /^2 条：/);
  await page.getByLabel('排序').selectOption({label:'次数 ↓'});
  assert.deepEqual(await names(), ['同步延迟','首次启动慢','首次启动慢','图片加载失败','切换主题闪烁']);
  await page.getByLabel('按平台筛选').selectOption({label:'iOS'});
  assert.equal(await rows.count(), 2);
  const state = await last('state');
  await mount(mixed, state);
  assert.equal(await rows.count(), 2);
  assert.deepEqual((await last('select')).indices, [0,2]);
  await page.getByLabel('搜索所有列').fill('not-published');
  assert.equal(await rows.count(), 0);
  assert.deepEqual((await last('select')).indices, [0,2], 'a filter does not discard what was picked');
  await page.locator('.sheet-reset').tap();
  assert.equal(await rows.count(), 5);
  await page.locator('.chart-host').evaluate(host => host.dispatchEvent(new CustomEvent('ia-clear')));
  assert.equal(await last('select'), null);
  assert.equal(await page.locator('[aria-selected=true]').count(), 0);
  await mount({...mixed, snapshot:'updated', data:mixed.data.slice().reverse()}, state);
  assert.equal(await last('select'), null);
  await mount({...mixed, data:[...mixed.data, {问题:'合计', 次数:38}]});
  await page.getByLabel('查找行').fill('iOS');
  assert.equal(await page.getByLabel('排序').isVisible(), false);
  assert.deepEqual(await names(), [...mixed.data.map(row => row.问题), '合计']);
  await page.getByText('下一处').tap();
  assert.equal(await page.locator('.match').getAttribute('data-row'), '2');

  const fields = {columns:['平台','问题'], label:'问题', metrics:[]};
  const repeat = n => Array.from({length:n}, () => mixed.data).flat();
  await mount({...mixed, fields, data:repeat(2)});
  assert.equal(await rows.count(), 10);
  assert.equal(await page.getByRole('button',{name:'表格',exact:true}).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.sheet-pager').isVisible(), false);
  // A long table has a bounded height and pages; the controls stay where they are.
  const long = {...mixed, fields, data:repeat(12)};
  await mount(long);
  assert.equal(await rows.count(), 10);
  assert.equal(await page.locator('.sheet-position').innerText(), '1 / 6');
  const at = () => page.locator('.sheet-pager').evaluate(el => el.getBoundingClientRect().top);
  const before = await at();
  for (let i = 0; i < 5; i++) await page.getByLabel('下一页').tap();
  assert.equal(await page.getByLabel('下一页').isDisabled(), true);
  assert.equal(await at(), before);
  await mount({...long, data:long.data.slice(0, 53)});
  const start = await at();
  for (let i = 0; i < 5; i++) await page.getByLabel('下一页').tap();
  assert.equal(await rows.count(), 3);
  assert.equal(await at(), start, 'a shorter last page keeps the pager in place');
  // Few results take only the height they need, wherever the reader was before.
  const slack = () => page.locator('.sheet-scroll').evaluate(el => Math.round(el.clientHeight - el.querySelector('table').offsetHeight));
  await toggle(0);
  await page.getByLabel('上一页').tap();
  await page.getByText('只看已选 1 条').tap();
  assert.equal(await rows.count(), 1);
  assert.equal(await slack(), 0, 'no blank space below the picked rows');
  await page.getByText('显示全部').tap();
  assert.equal(await at(), start);
  const numbered = {...long, data:long.data.map((row, i) => ({...row, 问题:`${row.问题} ${i + 1}`}))};
  await mount(numbered);
  await page.getByLabel('每页行数').selectOption({label:'每页 100 条'});
  await page.getByLabel('搜索所有列').fill('图片加载失败');
  const some = await rows.count();
  assert.ok(some > 0 && some < 60);
  await page.getByLabel('搜索所有列').fill(' 60');
  assert.equal(await rows.count(), 1);
  assert.equal(await slack(), 0, 'no blank space below the matches');
  // Clearing sits in the search field: every column choice stays reachable beside it.
  const cleared = await page.locator('.sheet-reset').boundingBox();
  const input = await page.getByLabel('搜索所有列').boundingBox();
  assert.ok(input.width >= 130 && input.x + input.width <= cleared.x + 1, `the field keeps ${input.width}px to type in`);
  for (const select of await page.locator('.sheet-picks select').all()) {
    if (!await select.isVisible()) continue;
    const box = await select.boundingBox();
    assert.ok(box.y >= cleared.y + cleared.height || box.x >= cleared.x + cleared.width, 'a column choice is covered');
  }
  await page.locator('.sheet-reset').tap();
  assert.equal(await rows.count(), 60);
  await mount(long);
  await page.getByLabel('每页行数').selectOption({label:'每页 50 条'});
  assert.equal(await rows.count(), 50);
  assert.ok(await page.locator('.sheet-scroll').evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight <= innerHeight * .67));
  await page.locator('.sheet-scroll').evaluate(el => { el.scrollTop = 300; });
  assert.ok(await page.locator('.sheet').evaluate(el => Math.abs(el.querySelector('th').getBoundingClientRect().top - el.parentElement.getBoundingClientRect().top) < 2));
  await page.getByLabel('下一页').tap();
  await toggle(3);
  assert.deepEqual((await last('select')).indices, [53]);
  await page.getByLabel('上一页').tap();
  await page.getByText('只看已选 1 条').tap();
  assert.equal(await rows.count(), 1);
  await page.getByText('显示全部').tap();
  const paged = {...await last('state'), page:1};
  await mount(long, paged);
  assert.equal(await page.locator('.sheet-position').innerText(), '2 / 2');
  assert.equal(await rows.nth(3).getAttribute('aria-selected'), 'true');
  await page.getByLabel('选择本页').tap();
  assert.equal((await last('select')).indices.length, 10);

  // Ticking stops where the chat would refuse the selection: by count, then by content.
  await mount({...mixed, fields, data:repeat(24)});
  await page.getByLabel('每页行数').selectOption({label:'每页 100 条'});
  await page.getByLabel('选择本页').tap();
  assert.equal((await last('select')).indices.length, 100);
  await page.getByLabel('下一页').tap();
  await toggle(0);
  assert.equal(await rows.first().locator('input').isChecked(), false);
  assert.match(await page.locator('.sheet-limit').innerText(), /最多选 100 条/);
  assert.equal((await last('select')).indices.length, 100);
  const words = Array.from({length:60}, (_, i) => ({问题:`<${i}>`, 说明:'长'.repeat(500)}));
  await mount({...mixed, fields:{columns:['问题','说明'], label:'问题', metrics:[]}, data:words});
  await page.getByLabel('每页行数').selectOption({label:'每页 100 条'});
  await page.getByLabel('选择本页').tap();
  const chosen = await last('select');
  assert.ok(chosen.indices.length > 30 && JSON.stringify(chosen.indices.map(i => words[i])).length < 23000);
  assert.match(await page.locator('.sheet-limit').innerText(), /已到上限/);
  assert.doesNotMatch(chosen.label, /[<>\n]/);

  // Text that a spreadsheet would run is made inert; ordinary signed amounts are not touched.
  const cells = {'+30.0%':'+30.0%', '-¥12.5':'-¥12.5', '-5 ms':'-5 ms', '—':'—', '-':'-', '=1+1':"'=1+1", '@SUM(A1)':"'@SUM(A1)", '-2+3':"'-2+3", "+1|' /C x'!A0":"'+1|' /C x'!A0"};
  await mount({...mixed, fields:{columns:['名称','值'], label:'名称', metrics:[]}, data:Object.keys(cells).map((值, i) => ({名称:`第${i}项`, 值}))});
  const waiting = page.waitForEvent('download');
  await page.getByText('下载 CSV').tap();
  const csv = await readFile(await (await waiting).path(), 'utf8');
  assert.deepEqual(csv.trim().split('\r\n').slice(1).map(line => line.slice(line.indexOf(',') + 1)), Object.values(cells));
}

async function singleSeries(page, mount, last) {
  const fields = {time:'time', value:'v', timeZone:'America/New_York'};
  const trend = {...samples.trend, fields, data:[{time:'2026-12-24', v:5},{time:'2026-12-25', v:null}]};
  await mount(trend);
  await page.locator('canvas').tap({position:{x:12,y:40}});
  assert.match((await last('select')).label, /^2026-12-24 · v 5$/);
  await page.locator('summary').tap();
  assert.match(await page.locator('.sample').first().innerText(), /2026-12-24/);
  await mount({...trend, data:[{time:'2026-11-01T05:30:00Z',v:1},{time:'2026-11-01T06:30:00Z',v:2}]});
  await page.locator('select').first().selectOption({index:1});
  assert.match((await last('select')).label, /01:30 GMT-5（America\/New_York）/);
  assert.deepEqual((await last('select')).indices, [1]);
}

test('inner-app renderer: selection, numeric fallback, offline copies, scoped iframe bridge and host confirmation', {skip: !chromium, timeout:120000}, async t => {
  const fixture = await startBrowserTestServer(t, {name: 'inner-render', entries: ['virtual:render-test'], plugins: [{
    name: 'inner-app-render-test',
    resolveId(id) { if (id === 'virtual:render-test') return '\0' + id; },
    load(id) { if (id === '\0virtual:render-test') return entry; },
    configureServer(server) { server.middlewares.use((req, res, next) => {
      if (req.url !== '/view') return next();
      res.setHeader('Content-Type', 'text/html'); res.end(html);
    }); },
  }]});
  let browser;
  t.after(async () => {try {await browser?.close();} finally {await fixture.close();}});
  browser = await chromium.launch({headless:true, executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args:['--no-sandbox']});
  const page = await browser.newPage({viewport:{width:320,height:740},isMobile:true,hasTouch:true});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(fixture.base + '/view');
  await page.waitForFunction(() => !!window.show);
  async function mount(doc, state = {}, readonly = false) {
    await page.evaluate(args => window.show(...args), [doc,state,readonly]);
    await page.waitForFunction(() => events.some(([key]) => key === 'ready' || key === 'error'));
    assert.deepEqual(await page.evaluate(() => events.filter(e => e[0] === 'error')), []);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  const last = key => page.evaluate(k => window.events.filter(e => e[0] === k).at(-1)?.[1], key);
  await mount(samples.breakdown);
  const parts = page.locator('.part[data-key]');
  assert.match(await page.locator('.facts').innerText(), /剩余 70 GiB/);
  assert.equal(await page.locator('.trail').count(), 0, 'no navigation before there is somewhere to go back to');
  assert.match(await parts.nth(1).innerText(), /2 项明细/);
  // The whole row opens its parts and selects them as one; nothing small to aim for.
  await parts.nth(1).locator('b').tap();
  assert.match((await last('select')).label, /^\/var · 58 GiB · 占已用 25\.2%$/);
  assert.match(await page.locator('.facts').innerText(), /合计 58 GiB/);
  const state = await last('state');
  await parts.first().tap();
  assert.deepEqual((await last('select')).indices,[4]);
  await page.getByText('返回上一级').tap();
  assert.equal(await last('select'), null);
  assert.equal(await page.locator('.part:focus').innerText().then(text => text.includes('/var')), true);
  await parts.first().tap();
  assert.deepEqual((await last('select')).indices,[0]);
  await page.locator('.chart-host').evaluate(host => host.dispatchEvent(new CustomEvent('ia-clear')));
  assert.equal(await last('select'), null);
  // The same parts as blocks whose area is their share, opened and left the same way.
  await page.getByRole('button',{name:'按面积'}).tap();
  const blocks = page.locator('.block[data-key]');
  const shares = await blocks.evaluateAll(nodes => {
    const all = nodes.map(node => { const {width, height} = node.getBoundingClientRect(); return width * height; });
    return all.map(area => 100 * area / all.reduce((a, b) => a + b));
  });
  [54.8, 25.2, 13.9, 6.1].forEach((share, i) => assert.ok(Math.abs(shares[i] - share) < .4, `${shares}`));
  assert.match(await blocks.first().innerText(), /\/data\s+126 GiB\s+54\.8%/);
  assert.match(await page.locator('.area-hint').innerText(), /方块越大，占得越多/);
  const opened = await blocks.evaluateAll(nodes => nodes.findIndex(node => /进入查看/.test(node.getAttribute('aria-label'))));
  const name = (await blocks.nth(opened).innerText()).split('\n')[0];
  await blocks.nth(opened).tap();
  assert.ok((await last('select')).label.startsWith(`${name} · `));
  const level = await blocks.count(), inside = await last('state');
  await page.getByText('返回上一级').tap();
  assert.ok((await page.locator('.block:focus').getAttribute('aria-label')).startsWith(name));
  await mount(samples.breakdown, inside);
  assert.ok((await page.locator('.trail').innerText()).includes(name));
  assert.equal(await blocks.count(), level, 'the area view and its level are restored');
  await mount(samples.breakdown, {identity:state.identity, level:null, key:null, tiles:true});
  assert.equal(await blocks.count(), 4, 'an area view saved by an earlier version still opens as one');
  await page.getByRole('button',{name:'按大小'}).tap();
  assert.equal(await blocks.count(), 0);
  await mount({...samples.breakdown, version:2, data:samples.breakdown.data.slice().reverse()}, state);
  assert.deepEqual((await last('select')).indices,[4]);
  await mount({...samples.breakdown, fields:{label:'label', id:'id', parent:'parent', value:'value', previous:'previous'}, data:[
    {id:'g', label:'类别', value:10}, {id:'a', parent:'g', label:'首笔', value:0, previous:4},
    {id:'b', parent:'g', label:'末笔', value:10, previous:5}]});
  await parts.first().tap();
  assert.match(await parts.first().innerText(), /首笔/);
  await page.getByText('按变化').tap();
  assert.match(await parts.first().innerText(), /末笔[^]*\+5/);
  await parts.first().tap();
  assert.deepEqual((await last('select')).indices,[2]);
  await mount(samples.compare);
  await page.locator('.filter').fill('套餐甲');
  assert.equal(await page.locator('.compare').count(), 1);
  assert.equal(await page.locator('.high').count(), 0);
  await page.locator('.filter').fill('');
  await page.getByText('降序 ↓').tap();
  assert.match(await page.locator('.compare').first().innerText(), /套餐乙/);
  await mixedRows(page, mount, last);
  await singleSeries(page, mount, last);
  const duplicate = {...samples.trend, data:[{time:'2026-01-01T00:00:00Z', name:'A', v:2},
    {time:'2026-01-01T08:00:00+08:00', name:'A', v:8}]};
  await mount(duplicate);
  assert.equal(await page.locator('canvas, .stats').count(), 0);
  const raw = page.locator('.trend-records');
  assert.match(await raw.locator('caption').innerText(), /同一时刻.*未合并/);
  assert.deepEqual(await raw.locator('tbody tr td:nth-child(3)').allTextContents(), ['2 ms', '8 ms']);
  await raw.locator('button').last().tap();
  assert.deepEqual((await last('select')).indices, [1]);
  await mount(samples.trend);
  await page.locator('canvas').tap({position:{x:12,y:40}});
  assert.deepEqual((await last('select')).indices,[0,1]);
  assert.match((await last('select')).label, /08:00（Asia\/Shanghai）/);
  await page.locator('select').last().selectOption({index:3});
  assert.match(await page.locator('.stats').innerText(), /缺 1 点/);
  await page.locator('.legend').last().tap();
  assert.deepEqual((await last('select')).indices,[0,2,4,6]);
  await page.setViewportSize({width:1024,height:800});
  const box = await page.locator('canvas').boundingBox();
  await page.mouse.move(box.x + 10, box.y + 60); await page.mouse.down();
  await page.mouse.move(box.x + box.width - 10, box.y + 60); await page.mouse.up();
  assert.equal((await last('select')).indices.length, 8);
  await mount(samples.relation);
  await page.locator('.node').first().click();
  assert.match((await last('select')).label, /下游 3/);
  await page.getByLabel('缩放').selectOption('150%');
  await page.locator('summary').click();
  await page.locator('details button').first().waitFor();
  // Workspace prepares the new revision while the old one is still visible.
  await page.locator('#app').evaluate(node => {node.style.cssText = 'visibility:hidden;max-height:0;overflow:hidden';});
  await mount(samples.html, {budget:100});
  await page.locator('#app').evaluate(node => {node.style.cssText = '';});
  const frame = page.frameLocator('iframe');
  assert.equal(await frame.locator('output').innerText(), '还差 ¥0');
  await frame.locator('input').fill('60');
  assert.equal(await frame.locator('output').innerText(), '还差 ¥15');
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await frame.locator('body[data-theme="dark"]').waitFor();
  await frame.getByText('分析').click();
  const approve = page.locator('.confirmation .primary');
  assert.equal(await approve.innerText(), '带入输入框');
  await approve.evaluate(el => el.click());
  assert.equal(await last('ask'), undefined);
  await frame.locator('input').fill('90');
  await approve.click();
  assert.deepEqual((await last('ask')).selection.values,{budget:60});
  assert.equal((await last('ask')).mode, 'fill');
  await frame.getByText('运行').click();
  await approve.waitFor();
  assert.equal(await last('call'),undefined);
  await approve.click();
  await frame.getByText('completed').waitFor();
  assert.deepEqual(await page.evaluate(() => events.filter(e => e[0] === 'task').map(e => e[2])), [0,1]);
  await mount({...samples.html, html:`<label>预算<input type="number"></label><input type="text"><input type="password">
    <input type="number" autocomplete="one-time-code"><script>const input=document.querySelector('input');input.onchange=input.oninput=()=>ob.select({values:{amount:'不限'}})</script>`});
  await frame.locator('input[type=text]').fill('不带回');
  await frame.locator('input[type=password]').fill('不带回');
  await frame.locator('[autocomplete=one-time-code]').fill('1234');
  assert.equal(await last('select'), undefined);
  await frame.locator('input').first().fill('88');
  await page.waitForFunction(() => events.some(([type,v]) => type === 'select' && v?.values?.预算 === 88), null, {timeout:2000});
  await frame.locator('input').first().press('Tab');
  await page.waitForFunction(() => events.filter(([key]) => key === 'select').length >= 3);
  assert.deepEqual((await last('select')).values, {预算:88});
  await frame.locator('input').first().fill('');
  await page.waitForFunction(() => events.at(-1)?.[0] === 'select' && events.at(-1)[1] === null);
  await mount({...samples.html, html:`<style>body{color-scheme:light dark;color:light-dark(#182d3a,#e1e9f0)}</style>试算`});
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await frame.locator('html.dark').waitFor();
  assert.equal(await frame.locator('body').evaluate(el => getComputedStyle(el).color), 'rgb(225, 233, 240)');
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await frame.locator('html[data-theme="light"]').waitFor();
  assert.equal(await frame.locator('body').evaluate(el => getComputedStyle(el).color), 'rgb(24, 45, 58)');
  await mount(calculator, {price:12, other:4});
  assert.equal(await last('state'), undefined, 'restoring a calculator must not write');
  assert.equal(await frame.locator('output').innerText(), '36');
  await frame.locator('#price').fill('15');
  await page.waitForFunction(() => events.some(([k,v]) => k === 'select' && v?.values?.price === 15));
  assert.equal(await frame.locator('output').innerText(), '45');
  assert.deepEqual(await last('state'), {price:15,amount:3,other:4});
  assert.deepEqual((await last('select')).values, {price:15,amount:3});
  assert.equal(await frame.locator('body').evaluate(() => {
    try { window.ob.calc(['otp'], () => {}); return false; } catch { return true; }
  }), true);
  await frame.locator('#price').fill('');
  await page.waitForFunction(() => events.at(-1)?.[0] === 'select' && events.at(-1)[1] === null);
  assert.equal(await frame.locator('output').innerText(), '—');
  await mount({...samples.html, fields:{inputs:{amount:'number',budget:'number'}}, html:`
    <input id="a" name="amount" type="number" value="80"><input name="budget" type="number">
    <script>ob.calc(['amount','budget'], () => {})</script>`});
  await frame.locator('#a').fill('82');
  await page.waitForFunction(() => events.some(([k,v]) => k === 'select' && v?.values?.amount === 82));
  assert.deepEqual((await last('select')).values, {amount:82});
  await frame.locator('[name=budget]').fill('0');
  await page.waitForFunction(() => events.some(([k,v]) => k === 'select' && v?.values?.budget === 0));
  assert.deepEqual((await last('select')).values, {amount:82, budget:0});
  await mount({...samples.html, ownerAccess:{scope:'test',mode:'read',queries:['analyze']}, html:`
    <output>启动</output><button onclick="ob.state.set({note:'x'.repeat(18000)})">保存</button>
    <script>ob.call('analyze').then(r=>ob.watch(r.runId,t=>document.querySelector('output').textContent=String(t.effectUnknown)))</script>`}, {note:'n'.repeat(18000)});
  await frame.getByText('true', {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => events.filter(e => ['ready','call'].includes(e[0])).map(e=>e[0])), ['ready','call']);
  assert.equal(await frame.locator('body').evaluate(() => ob.state.get().note.length), 18000);
  await frame.getByText('保存').click();
  await page.waitForFunction(() => events.some(([type,v])=>type==='state' && v?.note?.length===18000));
  assert.equal(await frame.locator('body').evaluate(() => ob.state.set({note:'x'.repeat(65536)})), false);
  await page.evaluate(() => showProgress({state:'partial',error:'timeout',outputs:[{n:1}],result:null}));
  await page.getByText(/执行超时/).waitFor();
  assert.match(await page.locator('pre').innerText(), /"n": 1/);
  await page.evaluate(() => showProgress({state:'cancelled',effectUnknown:true}));
  await page.getByText(/不要重复提交/).waitFor();
  await mount({...samples.html, html:'<div>旧版</div><script>ob.call("analyze").catch(()=>{});ob.ask({text:"越权"}).catch(()=>{});ob.state.set({amount:4})</script>'}, {}, true);
  assert.deepEqual(await page.evaluate(() => events.map(e => e[0])), ['ready']);
  assert.equal(await approve.count(), 0);
  await mount({...samples.html, html:'<div>请求</div><script>ob.ask({text:"自动请求", mode:"submit"}); ob.call("analyze");</script>'});
  await approve.waitFor();
  assert.equal(await last('ask'), undefined);
  assert.equal(await last('call'), undefined);
  await page.getByText('取消', {exact:true}).click();
  await page.evaluate(doc => window.show({...doc,trusted:false}), samples.html);
  await page.waitForFunction(() => events.some(e => e[0] === 'error'));
  assert.equal(await page.locator('iframe').count(),0);
  assert.deepEqual(errors,[]);

  const offline = await browser.newPage();
  offline.on('pageerror', e => errors.push(e.message));
  const copies = {...samples, mixed, calculator};
  await offline.route('**/offline/*', route => route.fulfill({contentType:'text/html',body:exportHtml(copies[route.request().url().split('/').pop()])}));
  for (const [name, selector] of Object.entries({breakdown:'.part[data-key]', compare:'.compare', mixed:'.sheet-row input', trend:'.legend', relation:'.node'})) {
    await offline.goto(fixture.base + '/offline/' + name);
    await offline.locator(selector).first().click();
    if (name !== 'trend') assert.ok(await offline.locator('#choice').innerText());
    if (name === 'breakdown') {
      await offline.getByRole('button',{name:'按面积'}).click();
      assert.equal(await offline.locator('.block[data-key]').count(), 4);
      await offline.locator('.block[data-key]').nth(1).click();
      assert.match(await offline.locator('#choice').innerText(), /^\/var/);
    }
  }
  await offline.goto(fixture.base + '/offline/html');
  const copy = offline.frameLocator('iframe');
  await copy.locator('input').fill('100');
  assert.equal(await copy.locator('output').innerText(), '还差 ¥0');
  assert.equal(await copy.locator('button:visible').count(),0);
  await offline.goto(fixture.base + '/offline/calculator');
  await copy.getByText('30', {exact:true}).waitFor();
  await copy.locator('#price').fill('8');
  assert.equal(await copy.locator('output').innerText(), '24');
  assert.deepEqual(errors,[]);
});
