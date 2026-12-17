import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { compile, createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { parse } from "@vue/compiler-sfc";
import { baseParse } from "@vue/compiler-dom";

const source = fs.readFileSync(new URL("./RunConfigMenu.vue", import.meta.url), "utf8");
const { descriptor } = parse(source);
function find(nodes, predicate) {
	for (const node of nodes || []) {
		if (predicate(node)) return node;
		const match = find(Array.isArray(node.children) ? node.children : [], predicate);
		if (match) return match;
	}
}
const buttonAst = find(baseParse(descriptor.template.content).children, (node) => node.type === 1 && node.props.some(
	(prop) => prop.name === "class" && prop.value?.content === "rcm-strategy-btn"));

for (const strategy of ["sliding_window", "model_summary"]) {
	for (const saving of [false, true]) {
		test(`compact strategy button renders on the left dock and preserves switch contract: ${strategy}, saving=${saving}`, async () => {
			const props = { contextStrategy: strategy, strategySaving: saving };
			const isModelSummary = strategy === "model_summary";
			const calls = [];
			const render = compile(buttonAst.loc.source);
			let tree;
			const app = createSSRApp({
				render() {
					tree = render.call(this, {
						props,
						isModelSummary,
						onToggleStrategy() {
							if (!props.strategySaving) calls.push(["select-context-strategy", isModelSummary ? "sliding_window" : "model_summary"]);
						},
					}, []);
					return tree;
				},
			});
			const html = await renderToString(app);
			assert.ok(tree);
			assert.equal(tree.props.role, "switch");
			assert.equal(tree.props["aria-checked"], isModelSummary);
			assert.equal(tree.props.disabled, saving);
			assert.match(html, new RegExp(`aria-live="polite">${isModelSummary ? "摘要压缩" : "滑窗压缩"}`));
			if (!saving) {
				tree.props.onClick();
				assert.deepEqual(calls, [["select-context-strategy", isModelSummary ? "sliding_window" : "model_summary"]]);
			}
			assert.match(buttonAst.loc.source, /title="主会话与 Agent 共用/);
		});
	}
}
