import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium, startNetBrowser} from './testing/netBrowser.mjs';

// Measure before clicking: Playwright would scroll an offscreen close button into view.
async function checkActive(page, name) {
  const tab = page.locator('.sv-tabs [aria-selected=true]');
  await tab.getByText(name, {exact: true}).waitFor();
  const bounds = await tab.evaluate(async el => {
    await document.fonts.ready;
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    const strip = el.parentElement.getBoundingClientRect(), box = el.getBoundingClientRect();
    const close = el.querySelector('.sv-tab-close'), r = close.getBoundingClientRect();
    return {left: box.left - strip.left, right: strip.right - box.right,
      reachable: close.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))};
  });
  assert.ok(bounds.left >= -1 && bounds.right >= -1 && bounds.reachable, `${name}: ${JSON.stringify(bounds)}`);
}

test('restored server tabs follow late names and strip width, not the page focus', {skip: !chromium, timeout: 120000}, async t => {
  const {setup} = await startNetBrowser(t);
  for (const width of [1024, 390]) {
    await t.test(`${width}px`, async t => {
      const h = await setup(t, {width, tabs: ['pub', 'old', 'win'], active: 'win'});
      const {page} = h;
      await checkActive(page, 'Win-Box');
      // The surrounding layout can shrink without a window resize or a phone breakpoint change.
      const add = page.locator('.admin-header-primary button');
      await add.focus();
      await page.locator('#app').evaluate(el => { el.style.width = '85%'; });
      await checkActive(page, 'Win-Box');
      assert.ok(await add.evaluate(el => document.activeElement === el));
      const close = page.getByRole('button', {name: '关闭 Win-Box', exact: true});
      if (h.phone) await close.tap(); else await close.click();
      await checkActive(page, 'Old-VPS');
      // Browsing another tab with the keyboard takes precedence over automatic positioning.
      const probe = page.locator('.sv-tabs').getByRole('tab', {name: '探针'});
      await page.locator('.sv-tabs').evaluate(el => { el.scrollLeft = 20; });
      await probe.focus();
      await page.locator('#app').evaluate(el => { el.style.width = '80%'; });
      assert.ok(await probe.evaluate(async el => {
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const strip = el.parentElement.getBoundingClientRect(), box = el.getBoundingClientRect();
        return document.activeElement === el && box.left >= strip.left - 1 && box.right <= strip.right + 1;
      }));
      await h.close();
    });
  }
});
