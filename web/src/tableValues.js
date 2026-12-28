// The offline chart exporter embeds this factory without the module loader.
export function tableValueParser() {
	const MISSING_RE = /^(?:—|–|-|--|n\/a|na|null|none|无|缺测|空|暂无)$/i;
	const BYTE_UNITS = {
		b: 1, byte: 1, bytes: 1,
		kb: 1e3, kib: 1024, k: 1024,
		mb: 1e6, mib: 1024 ** 2, m: 1024 ** 2,
		gb: 1e9, gib: 1024 ** 3, g: 1024 ** 3,
		tb: 1e12, tib: 1024 ** 4, t: 1024 ** 4,
		pb: 1e15, pib: 1024 ** 5,
	};

	const DURATION_UNITS = {
		ns: 1e-6,
		us: 1e-3, "µs": 1e-3, "μs": 1e-3,
		ms: 1, 毫秒: 1,
		s: 1e3, sec: 1e3, secs: 1e3, 秒: 1e3,
		min: 60e3, mins: 60e3, 分钟: 60e3, 分: 60e3,
		h: 3600e3, hr: 3600e3, hrs: 3600e3, 小时: 3600e3, 时: 3600e3,
		d: 86400e3, day: 86400e3, days: 86400e3, 天: 86400e3, 日: 86400e3,
	};

	const CURRENCY_PREFIX = {
		"¥": "cny", "￥": "cny", rmb: "cny", cny: "cny",
		"$": "usd", usd: "usd",
		"€": "eur", eur: "eur",
		"£": "gbp", gbp: "gbp",
	};

	const CURRENCY_SUFFIX = {
		元: "cny", 块: "cny", rmb: "cny", cny: "cny",
		美元: "usd", usd: "usd",
		欧元: "eur", eur: "eur",
		英镑: "gbp", gbp: "gbp",
	};

	return function parseCellValue(raw) {
		const text = String(raw ?? "").replace(/\s+/g, " ").trim();
		if (!text || MISSING_RE.test(text)) return {kind: "missing", text};

		// ISO date / datetime (require YYYY-MM-DD shape so ordinary numbers aren't misread)
		const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
		if (isoMatch) {
			const normalized = isoMatch[4] ? text.replace(" ", "T") : `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}T00:00:00Z`;
			const ms = Date.parse(normalized);
			if (Number.isFinite(ms)) return {kind: "numeric", family: "date", value: ms, text};
		}

		// Prefix currency e.g. ¥45, -¥12.5, $12.5/月, CNY 120
		const curPre = text.match(/^([+-])?\s*(¥|￥|\$|€|£|RMB|CNY|USD|EUR|GBP)\s*([+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?|[+-]?\d+(?:\.\d+)?)(?:\s*\/\s*(?:月|年|天|日|周|小时|mo|yr|day|h))?$/i);
		if (curPre) {
			const sign = curPre[1] === "-" ? -1 : 1;
			const family = `currency:${CURRENCY_PREFIX[curPre[2].toLowerCase()] || curPre[2].toLowerCase()}`;
			const suffix = text.includes("/") ? text.slice(text.indexOf("/")).replace(/\s+/g, "").toLowerCase() : "";
			const rawNum = Number(curPre[3].replace(/,/g, ""));
			const value = curPre[1] && rawNum >= 0 ? sign * rawNum : rawNum;
			if (Number.isFinite(value)) return {kind: "numeric", family: suffix ? `${family}${suffix}` : family, value, text};
		}

		// Number + optional unit (%, bytes, duration, rate, currency suffix, plain number)
		const numMatch = text.match(/^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([^\d\s,+-].*)?$/);
		if (numMatch) {
			const value = Number(numMatch[1].replace(/,/g, ""));
			const unitRaw = (numMatch[2] || "").trim();
			if (Number.isFinite(value)) {
				if (!unitRaw) return {kind: "numeric", family: "number", value, text};
				if (unitRaw === "%" || unitRaw === "％") return {kind: "numeric", family: "percent", value, text};
				const unitKey = unitRaw.toLowerCase().replace(/\s+/g, "");
				const rate = unitRaw.match(/^([kmg]?)(i?)([bB])(?:ps|\/s)$/i);
				if (rate) {
					const scale = (rate[2] ? 1024 : 1000) ** (' kmg'.indexOf(rate[1].toLowerCase()));
					return {kind: 'numeric', family: 'rate', value: value * scale * (rate[3] === 'B' ? 8 : 1), text};
				}
				if (Object.hasOwn(BYTE_UNITS, unitKey)) {
					return {kind: "numeric", family: "bytes", value: value * BYTE_UNITS[unitKey], text};
				}
				if (Object.hasOwn(DURATION_UNITS, unitKey)) {
					return {kind: "numeric", family: "duration", value: value * DURATION_UNITS[unitKey], text};
				}
				const curSuf = unitRaw.match(/^(元|块|RMB|CNY|USD|EUR|GBP|美元|欧元|英镑)(?:\s*\/\s*(?:月|年|天|日|周|小时))?$/i);
				if (curSuf) {
					const base = CURRENCY_SUFFIX[curSuf[1].toLowerCase()] || curSuf[1].toLowerCase();
					const suffix = unitRaw.includes("/") ? unitRaw.slice(unitRaw.indexOf("/")).replace(/\s+/g, "").toLowerCase() : "";
					return {kind: "numeric", family: `currency:${base}${suffix}`, value, text};
				}
				// Any other consistent unit suffix (e.g. "核", "台", "分", "次")
				if (unitRaw.length <= 12 && !/\s/.test(unitRaw)) {
					return {kind: "numeric", family: `unit:${unitKey}`, value, text};
				}
			}
		}

		return {kind: "text", text};
	}
}

export const parseCellValue = tableValueParser();
