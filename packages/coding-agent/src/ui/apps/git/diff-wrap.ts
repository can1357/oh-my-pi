import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";

/** A half-open interval of display columns in the original line. */
export interface WrapSpan {
	readonly start: number;
	readonly end: number;
}

// Vim's `breakat` plus closing brackets. Keep apostrophes, backticks, and sigils attached.
const BREAK_AFTER = /[!@*\-+;:,./?)\]}]/;
const DIGIT = /^\d$/;

/** Greedy word wrap. Break whitespace drops out; tokens wider than a row break between graphemes. */
export function wrapDiffLine(text: string, width: number, measuredWidth?: number): WrapSpan[] {
	const fit = measuredWidth ?? visibleWidth(text);
	if (fit <= width) return [{ start: 0, end: fit }];
	const segments = Array.from(segmentGraphemes(text), part => part.segment);
	let total = 0;
	const clusters = segments.map((segment, index) => {
		const col = total;
		const cells = visibleWidth(segment);
		total += cells;
		const betweenDigits = DIGIT.test(segments[index - 1] ?? "") && DIGIT.test(segments[index + 1] ?? "");
		return {
			col,
			cells,
			blank: cells > 0 && segment.trim() === "",
			breakAfter: cells > 0 && !betweenDigits && BREAK_AFTER.test(segment),
		};
	});
	const spans: WrapSpan[] = [];
	let index = 0;
	while (index < clusters.length) {
		// Drop break whitespace, but keep the line's own leading indentation.
		if (index > 0) while (clusters[index]?.blank) index++;
		if (index >= clusters.length) break;
		const start = clusters[index]!.col;
		let end = index;
		let hasContent = false;
		let firstContent = -1;
		let breakEnd = -1;
		let breakNext = -1;
		while (end < clusters.length) {
			const cluster = clusters[end]!;
			if (end > index && cluster.col + cluster.cells - start > width) {
				// A blank starting at or past the margin still marks a break after the preceding word.
				if (cluster.blank && hasContent && !clusters[end - 1]?.blank) {
					breakEnd = cluster.col;
					breakNext = end;
				}
				break;
			}
			if (cluster.blank) {
				if (hasContent && !clusters[end - 1]?.blank) {
					breakEnd = cluster.col;
					breakNext = end;
				}
			} else {
				if (!hasContent) firstContent = end;
				hasContent = true;
				if (cluster.breakAfter) {
					breakEnd = cluster.col + cluster.cells;
					breakNext = end + 1;
				}
			}
			end++;
		}
		if (end === clusters.length) {
			spans.push({ start, end: total });
			break;
		}
		if (breakNext > index) {
			spans.push({ start, end: breakEnd });
			index = breakNext;
		} else if (index === 0 && firstContent > index) {
			// Leading indentation pushed the first token past the margin. Keep the
			// token whole on the next row when it fits an empty row; otherwise
			// hard-split it in place so we don't emit an empty-looking indent row.
			let tokenEnd = firstContent;
			while (tokenEnd < clusters.length && !clusters[tokenEnd]!.blank) {
				const nextEnd = tokenEnd + 1;
				if (clusters[tokenEnd]!.breakAfter) {
					tokenEnd = nextEnd;
					break;
				}
				tokenEnd = nextEnd;
			}
			const tokenEndCol = tokenEnd < clusters.length ? clusters[tokenEnd]!.col : total;
			if (tokenEndCol - clusters[firstContent]!.col <= width) {
				spans.push({ start, end: clusters[firstContent]!.col });
				index = firstContent;
			} else {
				spans.push({ start, end: clusters[end]!.col });
				index = end;
			}
		} else {
			spans.push({ start, end: clusters[end]!.col });
			index = end;
		}
	}
	return spans;
}
