import test from 'node:test';
import assert from 'node:assert/strict';
import {branchMotion} from './branchMotion.js';

test('branch transitions limit geometry reads and discard stale, scrolled or reduced-motion changes', t => {
  const before = {window:globalThis.window,document:globalThis.document,CSS:globalThis.CSS};
  t.after(() => {for(const [key,value] of Object.entries(before)) {
    if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  }});
  let reduced = false, reads = 0, animations = 0, cancelled = 0;
  globalThis.window = {matchMedia: () => ({matches: reduced})};
  globalThis.document = {hidden:false};
  globalThis.CSS = {escape: value => value};
  const motion = branchMotion();
  const row = top => ({isConnected:true, getBoundingClientRect() { reads++; return {top,bottom:top+40}; },
    animate() { animations++; return {cancel() {cancelled++;}}; }});
  const header = row(0);
  let tail = header;
  for (let i=1;i<=1000;i++) tail = tail.nextElementSibling = row(i*40);
  const list = {animate(){}, querySelector:()=>header, scrollTop:0, getBoundingClientRect:()=>({top:0,bottom:400})};
  const stale = motion.capture(list,'a',true);
  const play = motion.capture(list,'a',true);
  header.nextElementSibling = row(40);
  stale(); assert.equal(animations,0);
  play(); assert.equal(animations,1);
  assert.ok(reads < 28);
  const scrolled = motion.capture(list,'a',false);
  assert.equal(cancelled,1);
  list.scrollTop++; header.nextElementSibling = row(40); scrolled(); assert.equal(animations,1);
  reduced = true;
  assert.equal(motion.capture(list,'a',true),undefined);
});
