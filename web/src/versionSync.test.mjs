import test from "node:test";
import assert from "node:assert/strict";
import { frontendMismatch, watchFrontendBuild } from "./versionSync.js";

const current = {version: "0.1.2", buildId: "old"};

function browserFixture() {
  return {
    document: {visibilityState: 'visible'},
    setInterval(fn, ms) { this.tick = fn; this.interval = ms; return 1; },
    clearInterval() { this.tick = null; },
    setTimeout(fn, ms) { this.expire = fn; this.timeout = ms; return 2; },
    clearTimeout() { this.expire = null; },
  };
}

test('visible tabs check an uncached instance marker and confirm changes only once accepted', async () => {
  const browser = browserFixture(), requests = [];
  const first = '0123456789abcdef', next = 'fedcba9876543210';
  let known = first, served = first, checks = 0;
  browser.__OPENBEAR_ASSET_BASE__ = '/_i/node-a/';
  browser.fetch = async (url, options) => {
    requests.push([url, options.cache, options.redirect]);
    if (!served) throw Error('offline');
    return {ok: served !== 'missing', text: async () => served === 'missing' ? next : served};
  };
  const stop = watchFrontendBuild(() => known, () => { checks++; }, browser);
  assert.equal(browser.interval, 5000);
  browser.document.visibilityState = 'hidden';
  await browser.tick(); assert.equal(requests.length, 0);
  browser.document.visibilityState = 'visible';
  for (served of [first, '', 'missing', '<html>login</html>']) await browser.tick();
  assert.equal(checks, 0);
  assert.deepEqual(requests[0], ['/_i/node-a/assets/build-id.txt', 'no-store', 'error']);
  served = next;
  await browser.tick(); await browser.tick();
  assert.equal(checks, 2, 'a non-ready snapshot does not consume the update');
  known = next;
  await browser.tick(); assert.equal(checks, 2);
  served = first;
  await browser.tick(); assert.equal(checks, 3, 'rollback also needs confirmation');
  stop(); assert.equal(browser.tick, null);
});

test('no concurrent probes or late version requests after timeout, backgrounding or teardown', async () => {
  const browser = browserFixture();
  let resolve, signal, probes = 0, checks = 0;
  browser.fetch = (_, options) => {
    signal = options.signal; probes++;
    return new Promise(done => { resolve = () => done({ok:true, text:async () => '0123456789abcdef'}); });
  };
  const stop = watchFrontendBuild(() => 'fedcba9876543210', () => { checks++; }, browser);
  const slow = browser.tick(); await browser.tick();
  assert.equal(probes, 1); assert.ok(browser.timeout < browser.interval);
  browser.expire(); assert.equal(signal.aborted, true); resolve(); await slow;
  const hidden = browser.tick(); browser.document.visibilityState = 'hidden'; resolve(); await hidden;
  browser.document.visibilityState = 'visible';
  const last = browser.tick(); stop(); assert.equal(signal.aborted, true); resolve(); await last;
  assert.equal(checks, 0); assert.equal(browser.expire, null);
});
test('legacy marker fallback is throttled; a missing or malformed snapshot never clears a change', async () => {
  const browser = browserFixture(); let checks = 0;
  browser.fetch = async () => ({ok:false,status:404});
  const stop = watchFrontendBuild(()=>'old',()=>assert.fail(),browser,()=>checks++);
  await browser.tick(); await browser.tick();
  assert.equal(checks,1);
  assert.equal(frontendMismatch({ok:false,version:current.version},current),null);
  assert.equal(frontendMismatch({phase:'idle'},current),null);
  assert.equal(frontendMismatch({version:'0.1.1'},current),'version:0.1.1');
  stop();
});

test("build handshake detects same-version frontend rebuilds in any tab", () => {
  for (const requiresRestart of [true, false]) {
    for (const lastResult of [null, {status: "success", requiresRestart, acked: true}]) {
      assert.equal(frontendMismatch({phase: "idle", frontend: {buildId: "new"}, lastResult}, current), "new");
    }
  }
});
test("version equality cannot clear the refresh requirement before result is written", () => {
  assert.equal(frontendMismatch({version: "0.1.2", phase: "idle", frontend: {buildId: "new"}, lastResult: null}, current), "new");
});
test("intermediate paired file replacement is not treated as ready", () => {
  for (const phase of ["starting", "downloading", "applying", "restarting", "healthcheck", "rollback"]) {
    assert.equal(frontendMismatch({phase, frontend: {buildId: "new"}}, current), null);
  }
});
test("current build and rollback require no refresh", () => {
  assert.equal(frontendMismatch({phase: "idle", frontend: {buildId: "old"}}, current), "");
  assert.equal(frontendMismatch(null, current), null);
});
test("legacy backend fallback compares embedded version, not freshly fetched baseline", () => {
  assert.equal(frontendMismatch({version: "0.1.3"}, current), "version:0.1.3");
  assert.equal(frontendMismatch({version: "0.1.2"}, current), "");
});
