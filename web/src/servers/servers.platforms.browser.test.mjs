// The servers page in Chromium, layout only: Windows and macOS nodes, phone detail, file sheet and terminal keys.
// Sizes, overflow, scrolling, phone and dark theme, and what needs real pointer events (dragging).
// What the page asks the backend and what it shows is checked without a browser in
// servers.dom.test.mjs and servers.install.dom.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium, startServersBrowser, noOverflow, shot, versionShot, settled, until, frames, names, expectFocused, tab, showTab} from './testing/serversBrowser.mjs';
import {day, GB, server, many, uninstalledLast, TARGET, RELEASE, versions, MESH_ON, onMesh, card, orders, meshOption, off, fact} from './testing/serversBackend.mjs';

async function prepareDesktops(page) {
  await page.context().route('**/servers?desktop=*', route => route.fulfill({contentType: 'text/html', body: '<title>Desktop</title>'}));
  await page.evaluate(() => {
    const open = window.open;
    window.__scriptedOpens = 0;
    window.open = (...args) => { window.__scriptedOpens++; return open(...args); };
  });
}

// A separate popup also appears as a second Playwright page.
async function windowId(page) {
  const session = await page.context().newCDPSession(page);
  try { return (await session.send('Browser.getWindowForTarget')).windowId; }
  finally { await session.detach(); }
}

async function checkDesktopTab(page, control, id, {protocol, ...options} = {}) {
  const context = page.context(), source = page.url();
  const [desktop] = await Promise.all([context.waitForEvent('page', {timeout: 10000}), control.click(options)]);
  try {
    await desktop.waitForURL('**/servers?desktop=*');
    const expected = new URL('/servers', source);
    expected.searchParams.set('desktop', id);
    if (protocol) expected.searchParams.set('protocol', protocol);
    assert.equal(desktop.url(), expected.href);
    assert.equal(await page.evaluate(() => window.__scriptedOpens), 0);
    // A plain click keeps the opener, which stops Chrome from moving the page into an installed app's window
    // (desktopTab.browser.test.mjs). A middle click is never moved there, and Chrome gives it no opener.
    if (options.button !== 'middle') assert.equal(await desktop.evaluate(() => window.opener !== null), true);
    assert.equal(context.pages().length, 2);
    assert.equal(await windowId(desktop), await windowId(page));
    assert.equal(page.url(), source);
  } finally { await desktop.close(); }
}

// Render the separate compatibility view against the same fake backend for the auth and layout checks.
async function showLegacy(h, id) {
  await h.page.evaluate(async item => {
    const {createApp} = await import('/@id/vue');
    const {installGlobalComponents} = await import('/@id/__x00__virtual:openbear-global-components');
    const {default: LegacyDesktop} = await import('/src/servers/LegacyDesktop.vue');
    const root = document.createElement('div');
    root.style.cssText = 'position: fixed; inset: 0; z-index: 1000';
    document.body.append(root);
    const app = createApp(LegacyDesktop, {item, onBack() { app.unmount(); root.remove(); }});
    installGlobalComponents(app);
    app.mount(root);
  }, h.items.find(item => item.id === id));
  const legacy = h.page.locator('.legacy-desktop');
  await legacy.locator('[data-desktop-pane]').waitFor();
  return legacy;
}

test('servers page layout: Windows and macOS nodes, phone detail, file sheet and terminal keys', {skip: !chromium, timeout: 300000}, async t => {
  const {setup} = await startServersBrowser(t, {entries: ['/src/servers/TerminalWorkbench.vue', '/src/servers/LegacyDesktop.vue']});
  await t.test('windows and macOS nodes: metrics per platform, drives and backslash paths, install commands, mixed batch', {timeout: 120000}, async t => {
    const h = await setup(t, {tweak: items => {
      const w = items.find(i => i.id === 'srv-delta');
      Object.assign(w.node.info, {platform: 'windows', os: 'Windows 10 Enterprise LTSC 2019 (1809)', kernel: '10.0.17763.9376', cpu: 'Common KVM processor'});
      w.live.m.load = [0, 0, 0];
      Object.assign(items.find(i => i.id === 'srv-papa').node.info, {platform: 'darwin', os: 'macOS 26.2', kernel: '25.2.0', arch: 'arm64', cpu: 'Apple M4', virtualization: ''});
    }});
    // Windows has no load average: its card shows the process count.
    const win = h.page.locator('.pb-card').filter({hasText: 'Delta-JP'});
    // Windows and macOS carry a mark right after the name; Linux, the usual case, has none.
    const mark = win.locator('.pb-head .sv-platform');
    const nameBox = await win.locator('.pb-name').boundingBox(), markBox = await mark.boundingBox();
    assert.ok(markBox.x - (nameBox.x + nameBox.width) <= 8 && markBox.width >= 12, JSON.stringify([nameBox, markBox]));
    await prepareDesktops(h.page);
    await checkDesktopTab(h.page, win.locator('.pb-desktop'), 'srv-delta');
    await shot(h.page, 'desktop-platform-cards');
    await h.page.getByRole('button', {name: '列表视图'}).click();
    const row = h.page.locator('.pl-row').filter({hasText: 'Delta-JP'});
    await checkDesktopTab(h.page, row.getByRole('link', {name: '打开远程桌面'}), 'srv-delta', {button: 'middle'});
    await shot(h.page, 'desktop-platform-list');
    await h.page.getByRole('button', {name: '卡片视图'}).click();

    await win.click();
    let detail = h.page.locator('.sv-detail:visible');
    await detail.locator('[data-chart=load] svg').waitFor();
    await checkDesktopTab(h.page, detail.locator('.sv-hero-actions').getByText('查看桌面', {exact: true}), 'srv-delta');

    // Files on Windows: the drives, then backslash paths; no permissions.
    await detail.getByRole('button', {name: '文件', exact: true}).click();
    const sheet = h.page.locator('.sv-files-drawer');
    await sheet.getByText('E:', {exact: true}).waitFor();
    const box = sheet.getByRole('textbox', {name: '路径'});
    await sheet.locator('.fb-row').filter({hasText: 'C:'}).click();
    await sheet.getByText('backup.zip').waitFor();
    await sheet.locator('.fb-row').filter({hasText: 'Users'}).click();
    await sheet.getByText('admin', {exact: true}).waitFor();
    await sheet.getByRole('button', {name: '上一级'}).click();
    await sheet.getByText('backup.zip').waitFor();
    await sheet.locator('.fb-item').filter({hasText: 'backup.zip'}).click({button: 'right'});
    await h.page.getByRole('menuitem').first().waitFor();
    const items = await h.page.getByRole('menuitem').allInnerTexts();
    await h.page.getByRole('menuitem', {name: '复制路径'}).click();
    await sheet.locator('.fb-item').filter({hasText: 'Users'}).click({button: 'right'});
    await h.page.getByRole('menuitem', {name: '压缩…'}).click();
    const pack = h.page.getByRole('dialog', {name: '压缩'});
    await pack.getByRole('button', {name: '压缩'}).click();
    await h.page.waitForFunction(() => !document.querySelector('.fb-busy'));
    await sheet.locator('.fb-item').filter({hasText: 'backup.zip'}).click({button: 'right'});
    await h.page.getByRole('menuitem', {name: '解压…'}).click();
    const unpack = h.page.getByRole('dialog', {name: '解压'});
    await unpack.locator('input').fill('D:\\restore');
    await unpack.getByRole('button', {name: '解压'}).click();
    await h.page.waitForFunction(() => !document.querySelector('.fb-busy'));
    await shot(h.page, 'desktop-windows-files');
    await h.page.keyboard.press('Escape');
    await sheet.waitFor({state: 'hidden'});

    // macOS: no disk I/O and no steal; a privacy block explains itself.
    await tab(h.page, '探针').click();
    await h.page.locator('.pb-card').filter({hasText: 'Papa-HK.T1'}).click();
    detail = h.page.locator('.sv-detail:visible');
    await showTab(detail, '系统');
    await detail.getByText('macOS 26.2').waitFor();
    await detail.locator('[data-part=ssh]').getByText('连接属性').waitFor();
    await detail.locator('[data-part=ssh]').getByText('VNC 屏幕共享').waitFor();
    const vncLink = detail.locator('[data-desktop-props]').getByRole('link', {name: '改用 VNC'});
    await checkDesktopTab(h.page, vncLink, 'srv-papa', {protocol: 'vnc'});
    await shot(h.page, 'desktop-macos-system-conn');
    await showTab(detail, '概览');
    await detail.locator('[data-chart=load] svg').waitFor();
    await detail.getByRole('button', {name: '文件', exact: true}).click();
    await sheet.getByText('完全磁盘访问权限', {exact: false}).waitFor();
    await h.page.keyboard.press('Escape');
    await sheet.waitFor({state: 'hidden'});

    // Mixed batch: a warning, and Windows chips say PowerShell.
    await detail.getByRole('button', {name: '执行命令'}).click();
    const batch = h.page.getByRole('dialog', {name: '批量执行'});
    await batch.locator('.be-chip').filter({hasText: 'Delta-JP'}).click();
    await batch.getByText('既有 Windows 也有 Linux / macOS', {exact: false}).waitFor();
    await batch.locator('.be-chip').filter({hasText: 'Papa-HK.T1'}).click();
    await shot(h.page, 'desktop-windows-batch');
    await batch.getByRole('button', {name: '关闭'}).click();
    await batch.waitFor({state: 'hidden'});
    await tab(h.page, '终端').click();
    const sidebar = h.page.locator('.tw-server').filter({hasText: 'Delta-JP'}).first();
    await shot(h.page, 'desktop-platform-terminal');
    // Toolbar, sidebar and tab menu must leave the same live terminal and its unfinished work in place.
    await sidebar.click();
    const work = h.page.locator('.tw');
    await work.locator('.tw-status[data-status=open]').waitFor();
    await work.locator('.tw-terminal').click();
    await h.page.keyboard.type('draft');
    await work.locator('.xterm-rows').getByText('draft', {exact: false}).waitFor();
    await work.getByRole('button', {name: '搜索输出'}).click();
    const find = work.getByRole('searchbox', {name: '搜索终端输出'});
    await find.fill('draft');
    await work.getByRole('button', {name: '常用命令', exact: true}).click();
    await work.getByRole('button', {name: '文件', exact: true}).click();
    await work.locator('.fb-row').filter({hasText: 'C:'}).click();
    await work.getByText('backup.zip').waitFor();
    await work.getByRole('button', {name: '收起服务器列表'}).click();
    await checkDesktopTab(h.page, work.getByRole('link', {name: '查看桌面'}), 'srv-delta');
    assert.equal(await work.locator('.tw-side').isVisible(), false);
    await work.getByRole('button', {name: '展开服务器列表'}).click();
    await work.locator('.tw-server').filter({hasText: 'Papa-HK.T1'}).first().click({button: 'right'});
    const desktopItem = h.page.getByRole('menuitem', {name: '打开远程桌面'});
    await checkDesktopTab(h.page, desktopItem, 'srv-papa');
    await desktopItem.waitFor({state: 'hidden'});
    await work.locator('.tw-tab').click({button: 'right'});
    await checkDesktopTab(h.page, desktopItem, 'srv-delta');
    assert.equal(await h.page.locator('[data-desktop-pane]').count(), 0);
    assert.equal(h.terminal.sockets, 1);
    assert.equal(h.terminal.input.join(''), 'draft');
    assert.equal(await work.locator('.tw-tab').count(), 1);
    assert.equal(await work.locator('.tw-tab[aria-selected=true] .tw-tab-name').innerText(), 'Delta-JP');
    assert.equal(await find.inputValue(), 'draft');
    assert.ok(await work.locator('.tw-commands').isVisible());
    assert.ok(await work.getByText('backup.zip').isVisible());
    assert.ok(await work.locator('.xterm-rows').getByText('draft', {exact: false}).isVisible());

    const rdp = await showLegacy(h, 'srv-delta');
    await rdp.getByText('Delta-JP · RDP 远程桌面').waitFor();
    await noOverflow(h.page);
    await shot(h.page, 'desktop-windows-rdp-auth');
    await rdp.getByRole('button', {name: '文件', exact: true}).click();
    const files = h.page.getByRole('dialog', {name: '文件传输'});
    await files.locator('.fb-row').filter({hasText: 'C:'}).click();
    await files.getByText('backup.zip').waitFor();
    await files.locator('input[type=file]').setInputFiles({name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('hello')});
    await files.getByText('已上传').waitFor();
    assert.deepEqual(h.uploads.at(-1), {path: 'C:/fixture.txt', size: 5, overwrite: false});
    await files.getByRole('button', {name: 'backup.zip 的操作'}).click();
    const download = h.page.waitForEvent('download');
    await h.page.getByRole('menuitem', {name: '下载'}).click();
    const url = new URL((await download).url());
    assert.equal(url.pathname, '/api/servers/srv-delta/files/download');
    assert.equal(url.searchParams.get('path'), 'C:/backup.zip');
    await files.getByRole('button', {name: '关闭文件面板'}).click();
    await files.waitFor({state: 'hidden'});
    await rdp.getByRole('button', {name: '文件', exact: true}).click();
    await files.getByText('backup.zip').waitFor();
    assert.equal(await files.getByRole('textbox', {name:'路径'}).inputValue(), 'C:\\');
    await files.getByRole('button', {name:'关闭文件面板'}).click();
    await rdp.getByRole('button', {name: '断开并返回'}).click();
    const vnc = await showLegacy(h, 'srv-papa');
    await vnc.getByText('Papa-HK.T1 · VNC 屏幕共享').waitFor();
    await noOverflow(h.page);
    await shot(h.page, 'desktop-macos-vnc-auth');
    await vnc.getByRole('button', {name:'文件', exact:true}).click();
    await files.getByRole('button', {name:'打开设置并定位节点'}).waitFor();
    assert.equal(await files.getByRole('textbox', {name:'路径'}).inputValue(), '/Users');
    await h.page.route('**/api/servers/srv-papa/files/access-guide', r => r.fulfill({json:{ok:true, opened:true}}));
    await files.getByRole('button', {name:'打开设置并定位节点'}).click();
    await files.waitFor({state:'hidden', timeout:5000});
    const retry = vnc.getByRole('button', {name:'重试打开 /Users'});
    assert.equal(await retry.getAttribute('aria-expanded', {timeout:5000}), 'false');
    await retry.click(); await files.getByRole('button', {name:'重试'}).waitFor();
    await files.getByRole('button', {name:'关闭文件面板'}).click();
    await vnc.getByRole('button', {name: '断开并返回'}).click();
    await h.close();
  });

  await t.test('phone: Windows detail, drives and paths, install command switch, PowerShell tag', {timeout: 120000}, async t => {
    const h = await setup(t, {width: 390, height: 844, tweak: items => {
      const w = items.find(i => i.id === 'srv-delta');
      Object.assign(w.node.info, {platform: 'windows', os: 'Windows 10 Enterprise LTSC 2019 (1809)', kernel: '10.0.17763.9376'});
    }});
    await h.page.locator('.pb-card').filter({hasText: 'Delta-JP'}).click();
    let detail = h.page.locator('.sv-detail:visible');
    await detail.locator('.ov-card').first().waitFor();
    await noOverflow(h.page);
    await detail.getByRole('button', {name: '文件'}).click();
    const sheet = h.page.locator('.sv-files-drawer');
    await sheet.getByText('E:', {exact: true}).waitFor();
    await sheet.locator('.fb-row').filter({hasText: 'C:'}).click();
    await sheet.getByText('backup.zip').waitFor();
    for (const b of await sheet.locator('.fb-more').all()) assert.ok((await b.boundingBox()).height >= 38);
    const row = await sheet.locator('.fb-row').filter({hasText: 'backup.zip'}).boundingBox();
    assert.ok(row.width > 200 && row.height <= 48, JSON.stringify(row));
    await noOverflow(h.page);
    await shot(h.page, 'phone-windows-files');
    await sheet.getByRole('button', {name: 'backup.zip 的操作'}).click();
    await h.page.getByRole('menuitem').first().waitFor();
    await h.page.keyboard.press('Escape');
    await h.page.getByRole('menuitem').first().waitFor({state: 'hidden'});
    await h.page.keyboard.press('Escape');
    await sheet.waitFor({state: 'hidden'});

    await detail.locator('.ix-more').click();
    await h.page.getByRole('menuitem', {name: '执行命令…'}).click();
    const batch = h.page.getByRole('dialog', {name: '批量执行'});
    await batch.locator('.be-chip').filter({hasText: 'Delta-JP'}).locator('.be-os').waitFor();
    await batch.locator('.be-chip').filter({hasText: 'Edge-SG'}).click();
    await batch.getByText('既有 Windows', {exact: false}).waitFor();
    await noOverflow(h.page);
    await shot(h.page, 'phone-windows-batch');
    await batch.getByRole('button', {name: '关闭'}).click();
    await batch.waitFor({state: 'hidden'});

    await prepareDesktops(h.page);
    await checkDesktopTab(h.page, detail.locator('.sv-hero-actions').getByText('查看桌面', {exact: true}), 'srv-delta');
    assert.ok(await detail.isVisible());
    assert.equal(await h.page.locator('[data-desktop-pane]').count(), 0);
    const rdp = await showLegacy(h, 'srv-delta');
    await rdp.getByText('Delta-JP · RDP 远程桌面').waitFor();
    for (const input of await rdp.locator('.dp-field > input, .dp-field > select').all()) {
      assert.ok(await input.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
    }
    const keys = rdp.locator('.tw-keys');
    await keys.getByRole('button', {name: 'Ctrl+Alt+Del'}).waitFor();
    assert.ok(await keys.evaluate(el => el.scrollWidth <= el.clientWidth));
    await noOverflow(h.page);
    await shot(h.page, 'phone-windows-rdp');
    await rdp.getByRole('button', {name: '断开并返回'}).click();

    await tab(h.page, '终端').click();
    await h.page.locator('.tw-server').filter({hasText: 'Delta-JP'}).click();
    await h.page.locator('.tw-tab .tw-status[data-status=open]').waitFor();
    await h.page.getByRole('button', {name: '更多终端操作'}).click();
    await checkDesktopTab(h.page, h.page.getByRole('menuitem', {name: '查看桌面'}), 'srv-delta');
    assert.equal(await h.page.locator('.tw-tab').count(), 1);
    assert.ok(await h.page.locator('.tw-terminal').isVisible());
    assert.equal(await h.page.locator('[data-desktop-pane]').count(), 0);
    await tab(h.page, '探针').click();
    await h.page.locator('.pb-card').filter({hasText: 'Hotel-HK'}).click();
    detail = h.page.locator('.sv-detail:visible');
    await detail.getByRole('button', {name: '生成安装命令'}).click();
    const block = detail.locator('.sv-install-command');
    await block.getByRole('button', {name: 'Windows'}).click();
    await block.locator('.sv-command > code').filter({hasText: 'install.ps1'}).waitFor();
    for (const b of await block.locator('.sv-os > button').all()) assert.ok((await b.boundingBox()).height >= 28);
    await noOverflow(h.page);
    await shot(h.page, 'phone-install-windows');
    await h.close();
  });

  await t.test('phone: compact cards and list, detail actions, file sheet, terminal keys', {timeout: 120000}, async t => {
    const h = await setup(t, {width: 390, height: 844});
    await noOverflow(h.page);
    const heights = await h.page.locator('.pb-card').evaluateAll(cards => cards.map(c => Math.round(c.getBoundingClientRect().height)));
    // The full price and status line plus six pairs, two strips and both rate traces
    // must still fit in 40% of the viewport on a measured host with a group.
    assert.ok(heights.every(height => height <= 336), JSON.stringify(heights));
    const board = h.page.locator('.pb-stats');
    assert.equal(await board.locator('.pb-stat:visible').count(), 2);
    assert.ok(await board.locator('.pb-online').isVisible() && await board.locator('.pb-expiring').isVisible());
    await board.getByRole('button', {name: '展开流量和账单'}).click();
    assert.equal(await board.locator('.pb-stat:visible').count(), 6);
    assert.equal(await board.locator('.pb-map g').count(), 4);
    await board.getByRole('button', {name: '收起流量和账单'}).click();
    const papa = h.page.locator('.pb-card').filter({hasText: 'Papa-HK.T1'});
    assert.equal(await papa.locator('.pb-network [data-price]').innerText(), '¥37.79/月');
    await papa.locator('.pb-spark:has(.is-rx)').waitFor();
    assert.ok(await papa.locator('.pb-spark:has(.is-tx)').isVisible());
    assert.ok((await papa.boundingBox()).height <= 336);
    await h.page.locator('.pb').evaluate(el => el.closest('.sv-scroll').scrollTo(0, 0));
    await shot(h.page, 'phone-board');
    await h.page.getByRole('button', {name: '列表视图'}).click();
    const rows = await h.page.locator('.pl-row').evaluateAll(list => list.map(r => Math.round(r.getBoundingClientRect().height)));
    // Phone rows now include the live rates and price as well as the visual histories.
    assert.ok(rows.every(height => height <= 180), JSON.stringify(rows));
    const row = h.page.locator('.pl-row').filter({hasText: 'Papa-HK.T1'});
    for (const selector of ['.pl-net', '.pl-price', '.pl-traffic .pl-used', '.pl-expiry', '[data-ping=latency] .pb-strip', '[data-ping=loss] .pb-strip', '.pl-sparks .pb-spark:has(.is-rx)', '.pl-sparks .pb-spark:has(.is-tx)']) {
      assert.ok(await row.locator(selector).isVisible(), `visible on phone: ${selector}`);
    }
    await noOverflow(h.page);
    await shot(h.page, 'phone-list');
    await h.page.locator('.pl-row').filter({hasText: 'Edge-SG.Game'}).click();
    const detail = h.page.locator('.sv-detail:visible');
    await detail.locator('.ov-card').first().waitFor();
    await noOverflow(h.page);
    await shot(h.page, 'phone-detail');
    await detail.locator('.ix-more').click();
    await h.page.getByRole('menuitem', {name: '执行命令…'}).click();
    const batch = h.page.getByRole('dialog', {name: '批量执行'});
    await batch.waitFor();
    for (const input of await batch.locator('textarea, select').all()) assert.ok(await input.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
    await noOverflow(h.page);
    await shot(h.page, 'phone-batch');
    await batch.getByRole('button', {name: '关闭'}).click();
    await batch.waitFor({state: 'hidden'});
    await detail.getByRole('button', {name: '文件'}).click();
    const sheet = h.page.locator('.sv-files-drawer');
    await sheet.getByText('backup.tar.gz').waitFor();
    assert.ok(await sheet.evaluate(el => el.getBoundingClientRect().bottom >= innerHeight - 1 && el.getBoundingClientRect().top > 40));
    assert.ok(await sheet.getByRole('textbox', {name: '路径'}).evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
    await sheet.getByText('点 ⋯ 查看更多操作', {exact: false}).waitFor();
    await sheet.getByRole('button', {name: 'backup.tar.gz 的操作'}).click();
    const items = h.page.getByRole('menuitem');
    await items.first().waitFor();
    for (const item of await items.all()) assert.ok((await item.boundingBox()).height >= 40);
    await shot(h.page, 'phone-files-menu');
    await expectFocused(items.first());
    await h.page.keyboard.press('ArrowDown');
    await expectFocused(items.nth(1));
    await h.page.keyboard.press('Escape');
    await items.first().waitFor({state: 'hidden'});
    await shot(h.page, 'phone-files');
    await h.page.keyboard.press('Escape');
    await sheet.waitFor({state: 'hidden'});
    await tab(h.page, '终端').click();
    await h.page.locator('.tw-server').filter({hasText: 'Edge-SG.Game'}).click();
    await h.page.locator('.tw-status[data-status=open]').waitFor();
    await h.page.getByRole('button', {name: '更多终端操作'}).click();
    await h.page.getByRole('menuitem', {name: '搜索输出'}).click();
    await h.page.getByRole('searchbox', {name: '搜索终端输出'}).waitFor();
    await h.page.locator('.tw-keys').getByRole('button', {name: 'Ctrl'}).click();
    await h.page.locator('.xterm-helper-textarea').focus();
    await h.page.keyboard.type('c');
    await until(() => h.terminal.input.length > 0);
    await noOverflow(h.page);
    await shot(h.page, 'phone-terminal');
    await h.close();
  });

});
