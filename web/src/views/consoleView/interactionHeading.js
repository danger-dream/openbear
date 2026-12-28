const controlTitles = new Map([
	["确认执行：restart", "重启 OpenBear 主控？"],
	["确认执行：new", "新建会话？"],
	["确认执行：stop", "停止当前任务？"],
	["确认执行：mcp_reload", "重新加载 MCP 配置？"],
]);

// The control tool sends a fixed report followed by a free-form reason. Never
// extract status from the reason or hide an unfamiliar version of the report.
function restartReport(body) {
	const match = /^这会重启 OpenBear 服务，当前回复会先完成收尾，随后由 systemd-run 延迟执行重启。\n运行中 OpenBear 回合：(\d{1,9})\nRath 任务：(\d{1,9})\n子进程：(\d{1,9})(?:\n\n原因：([\s\S]+))?$/.exec(body);
	if (!match) return null;
	const [, runs, tasks, processes, reason = ""] = match;
	return {
		runs: Number(runs), tasks: Number(tasks), processes: Number(processes),
		busy: Number(runs) > 1 || Number(tasks) > 0 || Number(processes) > 0,
		details: body.split("\n\n", 1)[0], reason,
	};
}

export function interactionHeading(item = {}) {
	const native = item.action === "confirm" && item.sourceTool === "OpenBearControl" && item.requiresAuthorization && !item.sensitive;
	const title = (native && controlTitles.get(item.title)) || item.title || "";
	const body = String(item.body || "");
	const restart = native && item.title === "确认执行：restart" ? restartReport(body) : null;
	const copy = restart ? restart.reason : body;
	const brief = item.action !== "group_proposal" && !item.sensitive && copy.length <= 46 && !/[\r\n`*_\[\]<>#|~]|^\s*(?:[-+]|\d+[.)])\s|https?:\/\//.test(copy);
	return {title, restart, subtitle: brief ? copy : "", body: brief ? "" : copy};
}

export function remainingTime(item, now) {
	const seconds = Math.ceil((Number(item?.expiresAtMs) - now) / 1000);
	if (!Number.isFinite(seconds) || seconds <= 0) return "";
	const pad = n => String(n).padStart(2, "0");
	const hours = Math.floor(seconds / 3600);
	return `${hours ? `${hours}:` : ""}${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}
