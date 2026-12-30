import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from './testing/playwright.cjs';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createToolFileBackend, uuid} from './toolFileOpenFixture.mjs';

const {chromium} = playwright;
test('automatic shortcut icons follow page declarations and keep the fallback local to each site', {skip:!chromium, timeout:100000}, async t => {
  const fixture = await startBrowserTestServer(t, {name:'sidebar-shortcuts', entries:['/src/main.js','/src/App.vue'], plugins:[]});
  const browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args:['--no-sandbox']});
  t.after(async () => { try { await browser.close(); } finally { await fixture.close(); } });
  const page = await browser.newPage({viewport:{width:1440,height:900}, reducedMotion:'reduce'});
  page.setDefaultTimeout(8000);
  const backend = createToolFileBackend(), hits = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    localStorage.setItem('openbear.notifications.prompt.v1','dismissed');
    const site = (i,name,path,icon='auto') => ({key:`site-a0000000-0000-4000-b000-00000000000${i}`,
      url:'https://apps.example'+path,label:name,icon});
    localStorage.setItem('openbear.sidebar.shortcuts.v1', JSON.stringify({sites:[
      site(1,'Board','/ui/?private=1#tab'), site(2,'Reader','/docs/'), site(3,'Fixed','/manual/','shield'),
      site(4,'Fallback','/empty/'), site(5,'Compass','/inline/'),
    ],more:[]}));
  });
  await page.route('**/api/**', r => {
    const u = new URL(r.request().url());
    return r.fulfill(backend.handle({path:u.pathname,query:Object.fromEntries(u.searchParams)}));
  });
  await page.routeWebSocket('**/api/**', backend.socket);
  await page.route('https://apps.example/**', r => {
    const req = r.request(), url = new URL(req.url());
    hits.push(url.pathname + url.search);
    const html = body => r.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'text/html',body});
    if (url.pathname === '/ui/') return html(`<head><link rel="icon" sizes="16x16" href="./assets/small.png">
      <link rel="shortcut ICON" sizes="32x32" href="./assets/brand-38ac.png"><link rel="apple-touch-icon" href="/touch.png">
      <script>window.__foreign=true</script></head><body><img src="/not-an-icon.png"></body>`);
    if (url.pathname === '/inline/') {
      const svg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle r="8"/></svg>');
      return html(`<link rel="icon" href="data:text/html,not-an-image"><link rel="icon" href="data:image/svg+xml,${svg}">`);
    }
    if (url.pathname === '/docs/') return html('<base href="/static/"><link rel="icon" href="missing.png"><link rel="icon" href="book.png">');
    if (['/ui/assets/brand-38ac.png','/static/book.png'].includes(url.pathname)) return r.fulfill({
      contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32"/></svg>'});
    return r.fulfill({status:404});
  });
  await page.goto(`${fixture.base}/chat?id=${uuid}`,{timeout:30000});
  const tile = label => page.locator('.sidebar-desktop-nav [data-page]').filter({hasText:label});
  const ready = async (area,path) => {
    const icon = area.locator(`img[src$="${path}"]`);
    await icon.waitFor();
    await icon.evaluate(el => el.decode());
  };
  await ready(tile('Board'),'/ui/assets/brand-38ac.png');
  await ready(tile('Reader'),'/static/book.png');
  const compass = tile('Compass').locator('img[src^="data:image/svg+xml,"]');
  await compass.waitFor();
  await compass.evaluate(el => el.decode());
  await tile('Fixed').locator('.lucide-shield').waitFor();
  await tile('Fallback').locator('.lucide-globe').waitFor();
  await tile('Board').click({button:'right'});
  await page.locator('.shortcut-menu').getByText('编辑站点').click();
  const editor = page.locator('.shortcut-sheet:visible'), auto = editor.getByRole('button',{name:'自动',exact:true});
  await ready(auto,'/ui/assets/brand-38ac.png');
  await editor.locator('[inputmode=url]').fill('https://apps.example/docs/');
  await ready(auto,'/static/book.png');
  assert.equal(hits.filter(x => x === '/ui/').length,1);
  assert.equal(hits.filter(x => x === '/docs/').length,1);
  assert.ok(!hits.some(x => /private|not-an-icon|manual|small\.png|touch\.png/.test(x)),JSON.stringify(hits));
  assert.equal(await page.evaluate(() => window.__foreign),undefined);
  assert.deepEqual(errors,[]);
});
