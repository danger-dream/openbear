import {artifactFormat} from "./artifactFiles.js";

export function isChatImage(entry) {
	if (!entry.record) return true;
	if (!entry.record.metadata) return entry.image && !!entry.record.metadataError;
	return artifactFormat(entry.record.metadata).kind === "image";
}

// Leave a usable preview and a touch target even for narrow portraits.
// The image itself keeps its ratio inside that space.
const minSlotWidth = 148;
export const imageGap = 8;

export function imageWidths(ratios, width, mobile) {
	const widths = [];
	const limit = mobile ? 220 : ratios.length > 1 ? 184 : 260;
	for (let i = 0; i < ratios.length;) {
		const remaining = ratios.length - i;
		let count = mobile ? 1 : remaining === 3 ? 3 : Math.min(2, remaining);
		let row, height;
		while (count) {
			row = ratios.slice(i, i + count);
			const room = width - imageGap * (count - 1);
			const sum = row.reduce((a, b) => a + b, 0);
			height = Math.min(limit, room / sum, 480 / Math.max(...row));
			if (count === 1) break;
			// Deduct the space reserved for narrow previews before sizing the other pictures.
			for (const ratio of [...row].sort((a,b) => a-b)) {
				if (ratio * height >= minSlotWidth) break;
				const wide = row.filter(r => r > ratio);
				if (!wide.length) break;
				height = Math.min(height, (room - (count - wide.length) * minSlotWidth) / wide.reduce((a,b) => a+b));
			}
			if (height >= 112 && row.every(r => r * height >= 56)) break;
			count--;
		}
		for (const ratio of row) {
			const slot = Math.min(width, Math.max(minSlotWidth, Math.floor(ratio * height)));
			widths.push({width: slot, height: Math.floor(height), row: i});
		}
		i += count;
	}
	return widths;
}
