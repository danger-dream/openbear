// Kept as text for the shadow tree and offline document.
export const chartCss = `
.chart {
  --ink:var(--ob-chat-text,#343438); --muted:var(--ob-chat-subtle,#737378);
  --line:var(--ob-chat-border,#2222); --panel:var(--ob-chat-panel,#fff);
  --track:var(--ob-chat-selected,#2221); --soft:var(--ob-chat-hover,#2221);
  --tone0:#08796e; --tone1:#497cc8; --tone2:#d2923a; --tone3:#9680bb; --tone4:#bd646e; --tone5:#469aaa;
  --tone:var(--tone0); color:var(--ink); font:var(--ob-size-body,14px)/1.5 var(--ob-font-ui,-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans CJK SC',sans-serif);
  font-variant-numeric:tabular-nums; overflow-wrap:anywhere; text-align:left;
}
.chart.dark {
  --tone0:#53cfba; --tone1:#87afe8; --tone2:#e5ac63; --tone3:#bda6df; --tone4:#ef9aa4; --tone5:#8ad4df;
  color-scheme:dark;
}
* {box-sizing:border-box; min-width:0}
input::placeholder {color:var(--ob-placeholder,var(--muted));opacity:1}
button, input, select {border:0; background:none; color:inherit; font:inherit; font-size:13px; border-radius:8px; padding:4px 10px; max-width:100%; min-height:32px}
button, summary, select {cursor:pointer}
button {overflow-wrap:anywhere; text-align:left; transition:background-color .15s}
input, select {border:1px solid var(--line); background:var(--panel)}
input {flex:1 1 110px; width:0}
.filter {max-width:300px}
select {appearance:none; padding-right:26px; text-overflow:ellipsis; background:linear-gradient(45deg,transparent 50%,var(--muted) 0) right 14px top 55%/5px 5px no-repeat, linear-gradient(-45deg,transparent 50%,var(--muted) 0) right 9px top 55%/5px 5px no-repeat, var(--panel)}
option {background:var(--panel); color:var(--ink)}
@media(pointer:coarse){button, input, select {min-height:40px} input, select {font-size:16px}}
summary {color:var(--muted); padding:10px 0; font-size:13px}
button:focus-visible, summary:focus-visible, input:focus-visible, select:focus-visible {outline:2px solid var(--tone0); outline-offset:-2px}
@media(hover:hover){button:hover {background:var(--soft)}}
button[aria-pressed=true] {background:var(--track)}
b {font-weight:600}
.muted, small {font-size:13px; color:var(--muted)}
.meta {margin-bottom:10px}
.note {margin-top:12px; font-size:12px; text-align:right}
.row {display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px}
.small .row {gap:4px 6px}
.small button {padding-inline:8px}
.name {overflow:hidden; white-space:nowrap; text-overflow:ellipsis}
.dot {display:inline-block; background:var(--tone); width:8px; flex:none; height:8px; border-radius:3px}
.track {display:block; height:5px; border-radius:4px; background:var(--track)}
.track span {display:block; height:100%; border-radius:inherit; background:var(--tone)}
.link {padding:4px 6px; min-height:0; border-radius:6px}
.segmented {display:inline-flex; padding:2px; border-radius:8px; background:var(--track); flex:none}
.segmented button {display:inline-flex; align-items:center; gap:5px; min-height:26px; padding:2px 10px; font-size:13px; border-radius:6px; color:var(--muted); white-space:nowrap}
.segmented svg {width:14px; height:14px; flex:none; fill:none; stroke:currentColor; stroke-width:1.4; stroke-linecap:round; stroke-linejoin:round}
.narrow .segmented svg {display:none}
.narrow .segmented button {padding-inline:6px}
.segmented button[aria-pressed=true] {background:var(--panel); color:var(--ink); box-shadow:0 1px 2px #0002}
.trail {display:flex; flex-wrap:wrap; align-items:center; gap:2px 4px; margin-bottom:12px}
.trail .back {display:inline-flex; align-items:center; min-height:32px; padding:4px 12px 4px 8px; margin-right:8px; border:1px solid var(--line); background:var(--panel); font-size:13px}
.trail .back::before {content:''; width:7px; height:7px; margin:0 6px 0 4px; border:solid currentColor; border-width:0 0 1.6px 1.6px; transform:rotate(45deg)}
.trail .link {color:var(--muted); text-decoration:underline; text-decoration-color:var(--line); text-underline-offset:4px}
.trail b {padding:4px 6px}
.parts {container-type:inline-size; display:grid; grid-template-columns:190px minmax(0,1fr); gap:8px 28px; align-items:center}
.figure {position:relative; width:190px; aspect-ratio:1}
.donut {display:block; width:100%; transform:rotate(-90deg)}
.donut circle + circle {cursor:pointer; transition:stroke-width .14s}
.center {position:absolute; inset:17%; display:flex; align-items:center; justify-content:center; flex-direction:column; pointer-events:none; text-align:center; line-height:1.35}
.center b {font-size:23px; letter-spacing:-.5px}
.center :is(b,small) {max-width:100%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
.center small {font-size:12px}
.side {align-self:start}
.facts {display:flex; align-items:center; justify-content:space-between; gap:8px 14px; margin-bottom:8px; min-height:32px}
.figures {display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 14px}
.figures b {font-size:15px}
.part {--cols:minmax(84px,1.1fr) minmax(60px,2fr) 58px minmax(66px,auto); display:grid; grid-template-columns:var(--cols); align-items:center; gap:14px; width:100%; min-height:38px; padding:5px 10px; font-size:14px}
.paired .part {--cols:minmax(84px,1.1fr) minmax(60px,2fr) 92px 74px 44px}
.nested .part {grid-template-columns:var(--cols) 82px}
.part.labels {min-height:24px; padding-block:0; font-size:12px; border-bottom:1px solid var(--line); border-radius:0; margin-bottom:3px}
.track-label {text-align:center}
.part b {font-weight:600}
.part .dot {margin-right:9px}
.part .num {text-align:right; white-space:nowrap}
.part .num.muted {font-size:13px}
.part .value {font-weight:600}
.part .delta {color:var(--ink)}
.more {justify-self:end; font-size:12px; color:var(--ink); white-space:nowrap; padding:3px 8px; border-radius:6px; background:var(--track)}
.more:empty {visibility:hidden}
.more:not(:empty)::after {content:''; display:inline-block; width:5px; height:5px; margin:0 1px 2px 6px; border:solid currentColor; border-width:1.5px 1.5px 0 0; transform:rotate(45deg)}
.track.both {background:linear-gradient(90deg,transparent calc(50% - .5px),var(--muted) 0 calc(50% + .5px),transparent 0) , var(--track)}
.area-hint {margin:-2px 0 8px; font-size:13px}
.area {position:relative; height:232px}
.chart .block {position:absolute; min-height:0; max-width:none; padding:1.5px; border-radius:0; background:none; overflow:hidden; text-align:left}
.block .face {display:flex; flex-direction:column; align-items:flex-start; width:100%; height:100%; padding:8px 10px; border-radius:7px; overflow:hidden; line-height:1.45; background:color-mix(in srgb,var(--tone) 24%,var(--panel)); box-shadow:inset 3px 0 var(--tone)}
.face > :is(b,span) {max-width:100%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:none}
.face b {font-size:14px}
.face .more {margin-top:auto; background:var(--panel)}
.block[aria-pressed=true] .face {box-shadow:inset 0 0 0 2px var(--ink)}
.block:focus-visible {outline:0}
.block:focus-visible .face {outline:2px solid var(--ink); outline-offset:-2px}
@media(hover:hover){button.block:hover .face {background:color-mix(in srgb,var(--tone) 36%,var(--panel))}}
.area-rest {display:flex; flex-wrap:wrap; align-items:center; gap:4px 6px; margin-top:8px}
.area-rest:empty {display:none}
.area-rest button {display:inline-flex; align-items:center; gap:7px; min-height:28px; padding:2px 9px}
.area-rest .muted {font-size:12px}
.small .area {height:270px}
.small .area-hint {margin-top:7px}
.small .parts {grid-template-columns:104px minmax(0,1fr); gap:10px 16px; align-items:center}
.small .side {display:contents}
.small .figure {width:104px}
.narrow .parts {grid-template-columns:84px minmax(0,1fr); gap:10px}
.narrow .figure {width:84px}
.small .center b {font-size:15px}
.small .center small:last-child {display:none}
.small .facts {flex-direction:column; align-items:flex-start; align-self:start; margin:0}
.small .figures {gap:0 10px}
.small .ranked {grid-column:1/-1}
.small .part {--cols:minmax(0,1fr) auto; gap:4px 10px; padding-block:8px}
.small .paired .part {--cols:minmax(0,1fr) auto 40px}
.small .nested .part {grid-template-columns:var(--cols) 78px}
/* Names come first where there is no room for every figure. */
@container (max-width:290px) {
  .small .paired:not(.changes) .part {--cols:minmax(0,1fr) auto}
  .small .paired:not(.changes) .delta {display:none}
}
.small .part.labels {display:none}
.small .part .track {grid-row:2; grid-column:1/-1}
.small .part .num.muted {display:none}
.compare {width:100%; display:grid; grid-template-columns:minmax(0,1fr) fit-content(60%); align-items:center; gap:7px; padding-block:10px}
.compare > .metric {text-align:right}
.index {display:inline-block; margin-right:7px}
.low, .high {margin-inline-start:5px}
.low, .up {color:var(--tone1)}
.high, .down {color:var(--tone0)}
.secondary, .compare .track {grid-column:1/-1}
.secondary {color:var(--muted); font-size:13px; column-gap:16px}
.compare[aria-pressed=false] .secondary .metric:nth-child(n+3) {display:none}
.more-metrics {color:var(--tone0)}
.sheet-view {
  --rule:var(--ob-border,color-mix(in srgb,var(--ink) 11%,transparent)); --head:var(--ob-surface-soft,color-mix(in srgb,var(--ink) 6%,var(--panel)));
  --cell:var(--ob-surface,var(--panel)); --stripe:var(--ob-bg,color-mix(in srgb,var(--ink) 2.5%,var(--panel)));
  --pad:10px 12px; container-type:inline-size; position:relative; font-size:13px; line-height:1.55;
}
.sheet-probe {position:absolute; visibility:hidden; width:1px; height:calc(var(--ia-page-size,10) * 1px)}
.sheet-view [hidden] {display:none !important}
.sheet-view button {min-height:0; padding:0; border-radius:6px; font-size:inherit; color:inherit}
.sheet-view :is(button,input,select):focus-visible {outline:2px solid var(--muted); outline-offset:-2px}
.sheet-tools {display:flex; flex-wrap:wrap; align-items:center; gap:8px 10px; padding:8px 10px}
.sheet-search {flex:1 1 145px; max-width:300px; margin-left:auto; display:flex; align-items:center; gap:7px; height:32px; padding-left:10px; border:1px solid transparent; border-radius:8px; background:var(--head); color:var(--muted); cursor:text}
.sheet-search:focus-within {border-color:var(--muted)}
.sheet-view .sheet-search input {flex:1; width:0; min-height:28px; padding:0 8px 0 0; border:0; background:none; font-size:13px; color:var(--ink)}
.sheet-view .sheet-search input:focus-visible {outline:0}
.sheet-picks {max-width:100%; display:flex; flex-wrap:wrap; gap:6px; min-width:0}
.sheet-select {position:relative; display:inline-flex; align-items:center; min-width:0}
.sheet-view select {field-sizing:content; width:auto; max-width:11em; min-height:0; height:32px; padding:0 26px 0 11px; font-size:13px; color:var(--ink)}
.sheet-view .on select {background-color:var(--track); font-weight:600}
.sheet-view option {font-weight:400}
.sheet-view :is(.sheet-tools,.sheet-picks,.sheet-search,.sheet-foot) > button, .sheet-actions button {flex:none; padding:4px 9px; min-height:28px; white-space:nowrap}
.sheet-view .sheet-search .sheet-reset {display:grid; place-items:center; padding:0; width:32px; height:100%}
.sheet-view .sheet-search .sheet-reset:hover {color:var(--ink)}
.sheet-hint {color:var(--muted)}
.sheet-scroll {position:relative; max-height:var(--ia-sheet-height,min(560px,66vh)); overflow:auto; border-block:1px solid var(--rule); background:var(--panel); scrollbar-width:thin}
.sheet-view .field-text {user-select:text; overflow-wrap:anywhere; white-space:pre-wrap; line-height:1.65; font-size:14px}
.sheet {width:100%; table-layout:fixed; border-collapse:separate; border-spacing:0; font-size:inherit; text-align:left}
.sheet :is(th,td) {border:solid var(--rule); border-width:0 0 1px 1px; padding:var(--pad); vertical-align:top; font-weight:400; background-color:var(--cell)}
.sheet :is(th,td):first-child {border-left:0}
.sheet tbody tr:last-child > * {border-bottom-color:transparent}
.sheet .num {text-align:right}
.sheet thead th {position:sticky; top:0; z-index:1; background-color:var(--head); font-size:12px; font-weight:600; vertical-align:middle; white-space:normal}
.sheet .even > * {background-color:var(--stripe)}
.sheet col.sheet-check {width:40px}
.sheet .sheet-check {padding:0; text-align:center; vertical-align:middle}
.sheet .sheet-check + * {border-left-color:transparent}
.sheet-view input[type=checkbox] {appearance:auto; width:15px; height:15px; min-height:0; margin:0; padding:0; vertical-align:middle; accent-color:var(--ink); cursor:pointer; flex:none}
.sheet-row .muted {font-size:inherit}
.sheet-row[aria-selected=true] > * {background-color:color-mix(in srgb,var(--ink) 9%,var(--cell))}
.sheet-row.match > * {background-color:color-mix(in srgb,var(--tone2) 18%,var(--cell))}
.sheet-title {display:block; overflow-wrap:anywhere; line-height:1.5}
.sheet-heading {display:flex; width:100%; align-items:center; justify-content:space-between; gap:3px}
.sheet-heading .sheet-title {min-width:0}
.num .sheet-heading {flex-direction:row-reverse}
.sheet-view svg {flex:none; width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.4; stroke-linecap:round; stroke-linejoin:round; display:block}
.sheet-view .sheet-search svg {width:15px; height:15px}
.sheet-view .sheet-arrow {width:12px; height:12px; opacity:.4}
.sheet-heading:not([data-direction='']) .sheet-arrow {opacity:1; stroke-width:1.8}
.sheet .sheet-empty {padding:26px 8px; text-align:center; color:var(--muted); border-bottom:0}
.sheet-empty button {margin-left:8px; color:var(--ink); text-decoration:underline; text-underline-offset:3px}
.sheet-foot {display:flex; flex-wrap:wrap; align-items:center; font-size:12px; gap:4px 10px; min-height:42px; padding:5px 8px 5px 12px; color:var(--muted)}
.sheet-count {color:var(--ink); font-variant-numeric:tabular-nums}
.sheet-limit {color:var(--ink); font-weight:600}
.sheet-limit:empty {display:none}
.sheet-foot .sheet-only {color:var(--ink); background:var(--track)}
.sheet-pager {display:inline-flex; align-items:center; gap:2px; margin-left:auto}
.sheet-pager button {min-width:28px; height:28px; text-align:center}
.sheet-pager [aria-current] {background:var(--track); color:var(--ink); font-weight:600}
.sheet-position {display:none; min-width:44px; text-align:center}
.sheet-gap {width:16px; text-align:center}
/* The number of page buttons varies; where they could wrap, count instead. */
@container (max-width:820px) {
  .sheet-pager button:not(:first-child):not(:last-child), .sheet-gap {display:none}
  .sheet-position {display:inline-block}
}
.sheet-foot select {height:28px; font-size:12px; color:var(--muted)}
.sheet-actions {display:inline-flex; gap:2px; margin-left:auto}
.sheet-pager:not([hidden]) ~ .sheet-actions {margin-left:0}
.sheet-view button:disabled {opacity:.4; cursor:default}
@media(hover:hover) {
  .sheet-row:not([aria-selected=true]):hover > * {background-color:color-mix(in srgb,var(--ink) 4.5%,var(--cell))}
  .sheet-heading:hover {background:none}
  .sheet-heading:hover .sheet-arrow {opacity:1}
  .sheet-view :is(.sheet-foot,.sheet-actions,.sheet-tools) button:enabled:not([aria-pressed=true]):hover {color:var(--ink); background:var(--soft)}
  .sheet-view select:hover {border-color:var(--muted)}
}
@media(pointer:coarse) {
  .sheet-view {--pad:.6rem .55rem}
  .sheet-search, .sheet-view select {height:38px}
  .sheet-view .sheet-search input, .sheet-tools select {font-size:16px}
  .sheet-foot select {height:36px; font-size:13px}
  .sheet-view :is(.sheet-tools,.sheet-picks,.sheet-search,.sheet-foot) > button, .sheet-actions button {min-height:36px}
  .sheet-pager button {min-width:38px; height:38px; font-size:16px}
  .sheet-view input[type=checkbox] {width:18px; height:18px}
}
.as-records .sheet-foot {padding-left:0}
.sheet-view .layout-tabs {display:flex;align-items:center;gap:2px}
.layout-tabs button {display:inline-flex;align-items:center;justify-content:center;gap:6px;color:var(--muted);white-space:nowrap}
.sheet-view .layout-tabs button {padding:5px 10px;min-height:32px;border-radius:8px}
.layout-tabs button[aria-pressed=true]{color:var(--ink);background:var(--track);font-weight:600}
.layout-tabs button:not([aria-pressed=true]):hover {background:var(--soft)}
.sheet-view .check-hit,.record-pick {position:relative;display:grid;place-items:center;cursor:pointer;width:40px;height:36px}
.as-records .sheet, .as-records .sheet tbody {display:block;width:100%}
.as-records .sheet-row {display:flex;position:relative;flex-wrap:wrap;align-items:start;padding:12px 15px 13px 41px;gap:6px 26px;border-bottom:1px solid var(--rule)}
.as-records .sheet-row:last-child {border:0}
.as-records .sheet .sheet-row > td {padding:0;border:none;background:transparent;text-align:left;vertical-align:top}
.as-records .sheet .sheet-check {position:absolute;left:0;top:5px}
.as-records .sheet-row [data-column] {display:flex;align-items:baseline;gap:12px;max-width:100%;overflow-wrap:anywhere}
.as-records .brief-value {flex:0 1 auto}
.as-records .long-value {flex:1 0 100%}
.as-records .field-title {font-size:12px;color:var(--muted);line-height:1.6;flex-shrink:0;overflow-wrap:anywhere;max-width:26cqw;white-space:pre-wrap}
.as-records .field-text {min-width:0}
.as-records .brief-value .field-text {font-weight:600}
.as-records .long-value .field-title {flex-basis:var(--label-size,5em)}
.as-records .sheet-row[aria-selected=true] {background:color-mix(in srgb,var(--ink) 7%,var(--panel))}
.as-records .sheet-row.match {background:color-mix(in srgb,var(--tone2) 12%,var(--panel))}
@media(hover:hover){.as-records .sheet-row:not([aria-selected=true],.match):hover{background:color-mix(in srgb,var(--ink) 2%,var(--panel))}}
@container (max-width:670px){
 .sheet-view .layout-tabs button {padding-inline:7px}
 .sheet-view .sheet-tools {padding:7px;gap:6px}
 .sheet-view .sheet-search {flex-basis:136px}
 .sheet-view .sheet-picks select {max-width:9em}
 .sheet-view .sheet-foot {gap:4px;font-size:12px}
}
@container (max-width:558px){
 .sheet-view .sheet-picks {width:100%;margin:0;padding:0;gap:5px;align-items:center}
 .sheet-view .sheet-select {flex:none}
 .sheet-view .sheet-picks select {height:34px;min-width:62px;max-width:10em;padding-inline:8px 24px;font-size:13px}
 .sheet-view .sheet-tools {padding:7px 8px}
 .sheet-view .sheet-search {max-width:none;flex:1 1 125px;height:36px;padding-left:8px}
 .sheet-view .sheet-search input {font-size:16px}
 .sheet-view .sheet-search input::placeholder {font-size:13px}
 .sheet-view .layout-tabs button {min-height:36px}
 .sheet-view .layout-tabs svg {display:none}
 .sheet-stamp {order:9;flex-basis:100%}
 .sheet-view .sheet-foot {gap:2px;padding-block:4px}
 .sheet-view .sheet-foot button {padding-inline:5px;min-height:34px}
 .as-records .sheet-row {padding:11px 11px 13px 36px;gap:7px 16px}
 .as-records .sheet-row [data-column] {gap:8px}
 .as-records .sheet-row .long-value {flex-basis:calc(100% + 25px);margin-left:-25px;max-width:calc(100% + 25px)}
 .as-records .sheet-check + .long-value {flex-basis:100%;max-width:100%;margin-left:0}
 .as-records .sheet-row:has(.sheet-check + .long-value) .long-value {margin-left:0;flex-basis:100%;max-width:100%}
 .as-records .field-title {max-width:21cqw}
 .as-records .field-text {font-size:14px}
 .sheet-view .check-hit,.record-pick {width:36px}
}
@container (max-width:355px){
 .sheet-view .sheet-search > svg {display:none}
 .sheet-view .sheet-picks select {min-width:60px;padding-inline:6px 22px}
 .sheet-view .sheet-foot .sheet-only,.sheet-view .sheet-actions button {padding-inline:4px}
 .as-records .sheet-row {column-gap:12px}
}
.plots {position:relative}
.tip {position:absolute; z-index:2; pointer-events:none; min-width:120px; max-width:min(260px,80%); padding:8px 11px; border-radius:9px; border:1px solid var(--line); background:var(--panel); box-shadow:0 6px 20px #0000001f; font-size:13px}
.tip[hidden] {display:none}
.tip-line {display:flex; align-items:center; gap:7px}
.tip-line .num {margin-left:auto; padding-left:14px; font-weight:600; white-space:nowrap}
.legend {display:inline-flex; gap:7px; align-items:center; min-height:28px}
.legend[aria-pressed=false] {opacity:.65; text-decoration:line-through}
.legend:disabled {cursor:default; color:inherit}
.trend {width:100%; height:210px; touch-action:pan-y; cursor:crosshair; color:var(--muted); display:block}
.trend[hidden] {display:none}
.small .trend {height:170px}
.range {margin-block:7px}
.small .range.long {display:grid; grid-template-columns:auto minmax(0,1fr) auto}
.small .range.long select {grid-column:2; width:100%}
.small .range.long span {grid-area:2/1}
.small .range.long button {grid-area:1/3/3/4}
span.legend {font-weight:600; padding:4px 0}
.range select {flex:1; width:0; padding-inline:5px}
.stats {font-size:13px}
.stats .row {justify-content:space-between; padding-block:3px}
.sample {display:block; width:100%; font-size:13px}
.trend-records {width:100%; border-collapse:collapse; table-layout:fixed; text-align:left; font-size:var(--ob-size-control,13px); line-height:var(--ob-line-control,20px)}
.trend-records caption {text-align:left; margin-bottom:8px; color:var(--ink)}
.trend-records :is(th,td) {padding:5px 4px; border-bottom:1px solid var(--line)}
.trend-records th {font-weight:var(--ob-weight-title,600)}
.trend-records th:first-child {width:42%}
.trend-records th:last-child {width:60px}
.trend-records button {min-height:36px; width:100%; text-align:center; padding-inline:2px; color:var(--ink); border:1px solid var(--line)}
.trend-records button[aria-pressed=true] {border-color:var(--tone0)}
@media(pointer:coarse){.trend-records button {min-height:40px}}
.graph-scroll {overflow:auto; max-height:350px; border-radius:9px; background:var(--soft); scrollbar-width:thin}
.graph {position:relative; margin:auto}
.node {position:absolute; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; text-align:center; border:1px solid var(--line); background:var(--panel)}
.node[aria-pressed=true] {background:var(--tone0); color:var(--panel)}
.node[aria-pressed=false]:hover {border-color:var(--tone); background:var(--panel); color:var(--ink)}
.node.up, .node.down {border-color:currentColor}
.node.faint {opacity:.5}
.paths {margin-top:8px}
.link {text-decoration:underline; text-decoration-color:var(--line); text-underline-offset:4px}
`;
