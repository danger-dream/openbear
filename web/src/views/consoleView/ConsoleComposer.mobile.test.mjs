import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { compile, createSSRApp, h, nextTick, reactive, ref, watch } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { parse } from '@vue/compiler-sfc';
import { baseParse } from '@vue/compiler-dom';
import postcss from 'postcss';
const source = fs.readFileSync(new URL('./ConsoleComposer.vue', import.meta.url), 'utf8');
const editor = fs.readFileSync(new URL('../../references/ReferenceEditor.vue', import.meta.url), 'utf8');
const between = (source, start, end) => { const a = source.indexOf(start), b = source.indexOf(end, a + start.length); assert.ok(a >= 0 && b > a); return source.slice(a, b); };
const displaySource = fs.readFileSync(new URL('./display.js', import.meta.url), 'utf8');
const fmtTokens = vm.runInNewContext(between(displaySource, 'function trimCompactNumber(', 'export function fmtBytes(').replace('export ', '') + '\nfmtTokens');
const walk = nodes => (nodes || []).flatMap(node => [node, ...walk(Array.isArray(node.children) ? node.children : [])]);
const ast = walk(baseParse(parse(source).descriptor.template.content).children);
const attachmentTemplate = ast.find(node => node.type === 1 && node.props.some(prop => prop.name === 'class' && prop.value?.content === 'attachment-strip'));
const editorTemplate = ast.find(node => node.type === 1 && node.tag === 'ReferenceEditor');
const sendTemplate = ast.find(node => node.type === 1 && node.props.some(prop => prop.name === 'class' && prop.value?.content === 'send-button'));
async function render(template, bindings) {
  bindings = {stopButtonShape: 'square', emptyUsage: false, desktopClient: false, desktopUsage: false, fmtTokens, ...bindings};
  let tree; const slotTrees = [];
  const compiled = compile(template.loc.source), app = createSSRApp({ render() { tree = compiled.call(this, bindings, []); return tree; } });
  for (const name of ['Close', 'Document', 'Promotion', 'ArrowDown']) app.component(name, { render: () => h('svg') });
  app.component('ElImage', { render: () => h('img') });
  app.component('ElTooltip', { inheritAttrs: false, render() { const nodes = this.$slots.default?.() || []; slotTrees.push(...nodes); return nodes; } });
  app.component('ReferenceEditor', { render: () => h('div') });
  app.component('ContextUsageMeter', { props: ['usage'], render() { return h('button', {class: 'context-usage-trigger'}, `${this.usage?.used ?? '待实测'}`); } });
  const html = await renderToString(app); return { html, nodes: walk([tree, ...slotTrees]) };
}

test('usage strip retains the phone context meter and key totals, opens the same details and does not count cache twice', async () => {
  const template = ast.find(node => node.type === 1 && node.props.some(prop => prop.name === 'class' && prop.value?.content === 'composer-usage-summary'));
  const props = {contextUsage:{used:125000,compactionCount:3},tokenParts:{input:75100000,output:400000,cache:72096000},tokensText:'75.5M',tokensDetail:'输入、输出及缓存明细',cachePercentText:'96.0%',durationText:'12m34s',costText:'$3.45678'};
  const calls = [];
  for (const values of [{}, {durationText:'250m08s',costText:'$106.91340'}, {durationText:'—',costText:'—'}]) {
    Object.assign(props, values);
    const {html,nodes} = await render(template, {props,phone:true,emit:event=>calls.push(event)});
    assert.ok(html.includes(`总耗时 ${props.durationText}`));
    assert.ok(html.includes(`总花费 ${props.costText}`));
    assert.match(html, /context-usage-trigger/);
    assert.match(html, /125000/);
    assert.match(html, /总 Tokens 75\.5M；缓存命中率 96\.0%/);
    assert.match(html, /title="输入、输出及缓存明细"/);
    assert.match(html, /读取缓存 72,096,000 Tokens · 会话累计读缓存 Tokens \/ 累计完整输入 Tokens/);
    assert.doesNotMatch(html,/<svg|ChartNoAxesCombined/i);
    const visibleText=html.replace(/<[^>]*>/g,'');
    assert.match(visibleText,/用量 75\.5M Tokens.*输入 75\.1M.*输出 400K.*缓存 96\.0%.*压缩 3 次/);
    assert.ok(visibleText.includes('耗时 '+props.durationText));
    assert.ok(visibleText.includes('费用 '+props.costText));
    assert.ok(visibleText.indexOf('125000')<visibleText.indexOf('75.5M'));
    assert.ok(visibleText.indexOf('75.5M')<visibleText.indexOf(props.durationText));
    if(props.costText!==props.durationText) assert.ok(visibleText.indexOf(props.durationText)<visibleText.indexOf(props.costText));
    nodes.find(n=>n.props?.class==='composer-totals').props.onClick();
    assert.equal(calls.pop(),'open-usage');
  }
});

test('wide touch web retains all seven labelled values and the original token abbreviations', async () => {
  const template = ast.find(node => node.type === 1 && node.props.some(prop => prop.name === 'class' && prop.value?.content === 'composer-usage-summary'));
  const tokenParts = {input:235052906, output:597001, cache:231052906};
  const props = {contextUsage:{compactionCount:2},tokenParts,tokensText:fmtTokens(tokenParts.input + tokenParts.output),cachePercentText:'98.3%',durationText:'3:22:44',costText:'$194.401'};
  const {html} = await render(template, {props,phone:false,emit(){}});
  assert.doesNotMatch(html, /<svg|context-usage-trigger/);
  const totals = [...html.matchAll(/<span class="composer-total[^"]*"[^>]*>([^<]+)<b>(.*?)<\/b>/g)].map(m=>(m[1]+m[2]).replace(/<[^>]*>/g,''));
  assert.deepEqual(totals,['用量 235.65M Tokens','输入 235.05M','输出 597K','缓存 98.3%','压缩 2 次','耗时 3:22:44','费用 $194.401']);
});

test('the phone usage strip does not contain a second jump target when reading history', async () => {
  const template = ast.find(node => node.type === 1 && node.props.some(prop => prop.name === 'class' && prop.value?.content === 'composer-usage-summary'));
  const {html} = await render(template, {phone:true, props:{tokenParts:{}, awayFromBottom:true}});
  assert.doesNotMatch(html, /回到最新消息|composer-jump/);
  assert.match(html, /context-usage-trigger/);
  assert.match(html, /composer-totals/);
});

test('actual attachment remove button has a filename, stops preview bubbling and emits only the selected attachment', async () => {
  const calls = [], props = { uploadProgress: {}, pendingAttachments: [{ id: 'one', file: { name: 'photo.png', size: 123, type: 'image/png' } }, { id: 'two', file: { name: 'notes.txt', size: 24, type: 'text/plain' } }] };
  const { html, nodes } = await render(attachmentTemplate, { props, emit: (...args) => calls.push(args), attachmentPreviewUrl: () => '', fmtBytes: value => `${value} B` });
  assert.match(html, /移除附件：photo.png/); assert.match(html, /移除附件：notes.txt/);
  const buttons = nodes.filter(node => node.type === 'button'); let stopped = 0;
  buttons[1].props.onClick({ stopPropagation() { stopped++; } });
  assert.equal(stopped, 1); assert.deepEqual(calls, [['remove-attachment', 'two']]); assert.equal(props.pendingAttachments.length, 2, 'the composer still delegates ownership to ConsoleView');
});

test('send remains shape-interactive but both button and ReferenceEditor guard canSend without altering input', async () => {
  const calls = [], stops = [], props = reactive({ canSend: false, draft: '未提交引用和输入', conversationUuid: 'A', running: false });
  const emit = (...args) => calls.push(args);
  const context = vm.createContext({props, ref, emit, watch:(...args)=>{const stop=watch(...args);stops.push(stop);return stop;},
    window:{localStorage:{getItem:()=>null,setItem(){}},setTimeout:()=>0,clearTimeout(){}}});
  vm.runInContext(between(source, 'const STOP_BUTTON_SHAPE_KEY =', 'function focusInteraction('), context);
  const controls = vm.runInContext('({clickSendButton,stopButtonContextMenu,startStopShapePress,moveStopShapePress,endStopShapePress,cancelButtonShapeInteraction,buttonShapeKeydown})',context);
  const bindings = {props, emit, ...controls, composerTextarea:null, onPaste(){}, onComposerKeydownCapture(){}, scheduleRunConfigPosition(){}, onComposerFocusOut(){}, composerFocused:false};
  try {
    let rendered = await render(sendTemplate, bindings);
    assert.equal(rendered.nodes[0].props.disabled, undefined);assert.equal(rendered.nodes[0].props['aria-disabled'], true);
    rendered.nodes[0].props.onClick({detail:1});assert.deepEqual(calls, []);
    rendered = await render(editorTemplate, bindings);rendered.nodes[0].props.onSend();assert.deepEqual(calls, []);
    props.canSend = true;rendered.nodes[0].props.onSend();assert.deepEqual(calls, [['send']]);assert.equal(props.draft, '未提交引用和输入');
    rendered = await render(sendTemplate, bindings);assert.equal(rendered.nodes[0].props['aria-disabled'], false);
    rendered.nodes[0].props.onClick({detail:1});assert.deepEqual(calls, [['send'], ['send']]);
  } finally {stops.forEach(stop=>stop());}
});

test('actual composer paste and file chooser retain files, mixed text and focus semantics; rejected files warn', async () => {
  const emitted = [], inserts = [], focuses = [], warnings = [], props = { draft: 'draft', running: false, pendingAttachments: [], attachmentPreviews: {} };
  let picked = 0;
  const c = vm.createContext({ props, nextTick, File, ElMessage: {warning: text => warnings.push(text)}, emit: (...args) => emitted.push(args), fileInput: ref({ click() { picked++; } }), composerTextarea: ref({ insertText: text => inserts.push(text), adjustHeight() {}, focus: options => focuses.push(options), value: 'draft', setSelectionRange() {} }) });
  vm.runInContext(between(source, 'function openFilePicker()', 'function onAnswerConfirmation('), c);
  vm.runInContext('openFilePicker()', c); assert.equal(picked, 1);
  const file = new File(['image'], 'image.png', { type: 'image/png' }); let prevented = 0;
  c.event = { clipboardData: { items: [{ kind: 'file', getAsFile: () => file }], getData: () => 'pasted text' }, preventDefault() { prevented++; } };
  vm.runInContext('onPaste(event)', c); assert.equal(prevented, 1); assert.equal(emitted[0][0], 'attachment-change'); assert.equal(emitted[0][1][0], file); assert.deepEqual(inserts, ['pasted text']);
  // A running turn takes the pasted file too: it goes with the interjection.
  props.running = true; vm.runInContext('onPaste(event)', c);
  assert.equal(emitted.length, 2, 'running accepts a pasted attachment for the interjection');
  assert.deepEqual(inserts, ['pasted text', 'pasted text']);
  c.event = {clipboardData:{items:[{kind:'file',getAsFile:()=>file}],getData:()=>''},preventDefault(){this.prevented=true;}};
  vm.runInContext('onPaste(event)',c);
  assert.equal(c.event.prevented,true,'file-only paste is intercepted');
  assert.equal(emitted.length,3);assert.equal(inserts.length,2);
  assert.deepEqual(warnings,[]);
  c.event = {clipboardData:{items:[],getData:()=> 'native text'},preventDefault(){this.prevented=true;}};
  vm.runInContext('onPaste(event)',c);assert.equal(c.event.prevented,undefined,'ordinary text retains native paste');
  await vm.runInContext('focus()', c); assert.equal(focuses[0].preventScroll, true);
  const input = { files: [file], value: 'old-file' }; c.change = { target: input }; vm.runInContext('onAttachmentChange(change)', c); assert.equal(input.value, '');
});

test('touch keyboard Enter inserts a hard break before ReferenceEditor sends; desktop, modifiers, IME and suggestions keep their handlers', async () => {
  const breaks = [], calls = [], props = { canSend: true, draft: 'draft', conversationUuid: 'A' };
  let touch = true, suggestion = false;
  const composerTextarea = ref({ editor: { view: { composing: false }, commands: { insertContent: node => breaks.push(node) } } });
  const c = vm.createContext({ desktopClient: false, composerTextarea, window: { matchMedia: () => ({ matches: touch }) }, document: { querySelector: () => suggestion ? {} : null } });
  vm.runInContext(between(source, 'function onComposerKeydownCapture(', 'function scheduleRunConfigPosition('), c);
  const { nodes } = await render(editorTemplate, { props, composerTextarea, emit: (...args) => calls.push(args), onPaste() {}, onComposerKeydownCapture: c.onComposerKeydownCapture, scheduleRunConfigPosition() {}, onComposerFocusOut() {}, composerFocused: false });
  const node = nodes[0];
  assert.equal(typeof node.props.onKeydownCapture, 'function');
  const key = (overrides = {}) => {
    const event = { key: 'Enter', target: { closest: selector => selector === '.reference-editor-content' ? {} : null }, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...overrides };
    node.props.onKeydownCapture(event); return event;
  };
  let event = key(); assert.equal(event.prevented, true); assert.equal(event.stopped, true);
  assert.equal(breaks[0].type, 'hardBreak'); assert.deepEqual(calls, []);
  for (const variant of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }, { key: 'Tab' }, { target: { closest: () => null } }]) {
    event = key(variant); assert.equal(event.prevented, undefined); assert.equal(event.stopped, undefined);
  }
  const reference = vm.createContext({emit:(name)=>{if(name==='send'&&props.canSend)calls.push(['send']);},editor:ref(null),mention:ref(null),picker:ref(null)});
  vm.runInContext(between(editor,'function onKey(','function onPaste('),reference);
  for (const modifier of ['ctrlKey','metaKey']) {
    event = key({[modifier]:true});
    assert.equal(event.prevented,undefined,'hardware shortcut reaches ReferenceEditor');
    reference.event=event;reference.view={composing:false};
    assert.equal(vm.runInContext('onKey(view,event)',reference),true);
  }
  assert.deepEqual(calls,[['send'],['send']],'both hardware shortcuts send on a touch device');
  props.canSend=false;event=key({metaKey:true});reference.event=event;vm.runInContext('onKey(view,event)',reference);
  assert.equal(calls.length,2,'hardware shortcut still respects canSend');props.canSend=true;
  for(const composing of [{isComposing:true},{keyCode:229}]) {
    event=key({ctrlKey:true,...composing});reference.event=event;
    assert.equal(vm.runInContext('onKey(view,event)',reference),false);
  }
  assert.equal(calls.length,2,'IME confirmation cannot send via the shortcut');
  composerTextarea.value.editor.view.composing = true; assert.equal(key().prevented, undefined);
  composerTextarea.value.editor.view.composing = false;
  suggestion = true; assert.equal(key().prevented, undefined);
  suggestion = false; touch = false; assert.equal(key().prevented, undefined);
  assert.equal(breaks.length, 1, 'only plain mobile Enter inserts a break');
  c.desktopClient=true; assert.equal(key().prevented,undefined,'touch-capable desktop client keeps Enter to send');
  c.desktopClient=false; touch=true;event=key();reference.event=event;
  assert.equal(event.prevented,true,'plain touch Enter stays a newline');
  touch=false;event=key();reference.event=event;
  assert.equal(vm.runInContext('onKey(view,event)',reference),true,'desktop Enter still sends');
  nodes[0].props.onSend(); assert.deepEqual(calls, [['send'], ['send'], ['send'], ['send']], 'explicit send is still available on phones');
});

test('open desktop run-config popover follows composer focusout and visual viewport changes, then detaches', async () => {
  const popover = ast.find(node => node.type === 1 && node.tag === 'el-popover');
  assert.ok(popover.props.some(prop => prop.name === 'ref' && prop.value?.content === 'runConfigPopover'));
  assert.ok(popover.props.some(prop => prop.name === 'bind' && prop.arg?.content === 'popper-options' && prop.exp?.content === 'runConfigPopperOptions'));
  const editorNode = ast.find(node => node.type === 1 && node.tag === 'ReferenceEditor');
  assert.ok(editorNode.props.some(prop => prop.name === 'on' && prop.arg?.content === 'focusout'));
  const createTarget = () => {
    const listeners = new Map();
    return { listeners, addEventListener(name, listener) { listeners.set(name, listener); }, removeEventListener(name, listener) { if (listeners.get(name) === listener) listeners.delete(name); }, fire(name) { listeners.get(name)?.(); } };
  };
  const win = createTarget(), viewport = createTarget(), pending = new Map();
  let frameId = 0, anchorY = 80;
  win.visualViewport = viewport;
  win.requestAnimationFrame = callback => { pending.set(++frameId, callback); return frameId; };
  win.cancelAnimationFrame = id => pending.delete(id);
  const flushFrame = () => { const frames = [...pending.values()]; pending.clear(); frames.forEach(callback => callback()); };
  const positions = [], props = reactive({modelMenuOpen: false});
  const runConfigDesktopVisible = ref(false);
  const runConfigPopover = ref({ popperRef: { popperInstanceRef: { update: () => positions.push(anchorY) } } });
  let stopWatch;
  const runConfigPopperOptions = ref({});
  const c = vm.createContext({ props, runConfigDesktopVisible, runConfigPopover, runConfigPopperOptions, runConfigContent: ref(null), window: win, nextTick, watch: (...args) => { stopWatch = watch(...args); } });
  vm.runInContext('let runConfigPositionFrame = 0;\n' + between(source, 'function scheduleRunConfigPosition(', 'let appAskGeneration ='), c);
  props.modelMenuOpen = true; runConfigDesktopVisible.value = true; await nextTick(); await nextTick(); flushFrame(); await nextTick();
  assert.deepEqual(positions, [80]);
  assert.equal(runConfigPopperOptions.value.strategy, 'absolute');
  const overflow = runConfigPopperOptions.value.modifiers.find(item => item.name === 'preventOverflow');
  assert.equal(overflow.options.altAxis, true, 'vertical escape must be clamped as well as horizontal overflow');
  assert.equal(overflow.options.tether, false);
  anchorY = 320; c.scheduleRunConfigPosition(); viewport.fire('resize'); flushFrame(); await nextTick();
  assert.deepEqual(positions, [80, 320], 'blur and viewport resize coalesce into one reposition at the new anchor');
  anchorY = 360; viewport.fire('scroll'); flushFrame(); await nextTick(); assert.deepEqual(positions, [80, 320, 360]);
  viewport.fire('resize'); props.modelMenuOpen = false; runConfigDesktopVisible.value = false; await nextTick(); flushFrame();
  assert.deepEqual(positions, [80, 320, 360], 'closed popup does not update');
  assert.equal(viewport.listeners.size, 0); assert.equal(win.listeners.size, 0);
  stopWatch();
});

test('mobile run-config opens as a bottom sheet with safe viewport height, grip drag and 16px search input', () => {
  const drawer = ast.find(node => node.type === 1 && node.tag === 'el-drawer' && node.props.some(p => p.name === 'aria-label' && p.value?.content === '模型与运行配置'));
  assert.ok(drawer, 'phone renders a dedicated bottom drawer for model selection');
  assert.ok(drawer.props.some(p => p.name === 'direction' && p.value?.content === 'btt'));
  const composerCss = parse(source).descriptor.styles.map(style => style.content).join('\n');
  assert.match(composerCss, /\.run-config-sheet-panel\s*\{[^}]*var\(--mobile-viewport-height, 100dvh\)[^}]*safe-area-inset-top/);
  const menuSource = fs.readFileSync(new URL('./RunConfigMenu.vue', import.meta.url), 'utf8');
  assert.match(menuSource, /\.rcm-stacked-search input\s*\{[^}]*font-size:\s*16px;/, 'mobile search input keeps 16px to prevent iOS zoom');
  assert.match(menuSource, /\.rcm-root\.is-stacked \.rcm-slider-dock\s*\{[^}]*safe-area-inset-bottom/, 'mobile slider dock respects bottom safe area');
});

test('actual ReferenceEditor IME flags, candidate selection, Enter and Shift+Enter behavior remain unchanged', () => {
  const emitted = [], inserted = [], chosen = [], focus = [];
  const c = vm.createContext({ emit: (...args) => emitted.push(args), editor: ref({ commands: { insertContent: content => inserted.push(content), focus: (...args) => focus.push(args) } }), mention: ref(null), picker: ref({ key: event => { if (['Enter','Tab'].includes(event.key)) chosen.push('choose'); else if (event.key === 'ArrowDown') chosen.push(1); else return false; event.preventDefault(); return true; } }), closeMention() {} });
  vm.runInContext(between(editor, 'function onKey(', 'function onPaste(') + between(editor, 'function focus()', 'function adjustHeight('), c);
  const key = (event = {}, view = {}) => { c.event = { key: 'Enter', preventDefault() { this.prevented = true; }, ...event }; c.view = view; return vm.runInContext('onKey(view,event)', c); };
  for (const [event, view] of [[{ isComposing: true }, {}], [{ keyCode: 229 }, {}], [{}, { composing: true }]]) {
    assert.equal(key(event, view), false); assert.equal(c.event.prevented, undefined);
  }
  assert.deepEqual(emitted, []); assert.equal(key({ shiftKey: true }), true); assert.equal(inserted[0].type, 'hardBreak'); assert.deepEqual(emitted, []);
  assert.equal(key(), true); assert.deepEqual(emitted, [['send']]);
  c.mention.value = { query: 'doc' }; key(); key({ key: 'Tab' }); key({ key: 'ArrowDown' }); assert.deepEqual(chosen, ['choose', 'choose', 1]); assert.equal(emitted.length, 1);
  vm.runInContext('focus()', c); assert.equal(focus[0][0], 'end'); assert.equal(focus[0][1].scrollIntoView, false);
});
