import { highlightSpans, supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { TspText } from "@oh-my-pi/pi-wire";

/** Location header and numbered context from formatLocationWithContext. */
export const LSP_LOCATION = /^ {2}(.+):(\d+):(\d+)$/;
export const LSP_CONTEXT = /^ {4}(\d+): ?(.*)$/;
const HOVER_FENCE = /^```([\w.+-]+)[ \t]*$/;

/** Style the combined stdout of LSP calls without feeding headers, gutters or notes to the grammar. */
export function styleLspRows(
	lines: readonly string[],
	rows: TspText[],
	from: number,
	until: number,
	firstStyled: number,
): void {
	let noClosingFence = false;
	for (let i = from; i < until; i++) {
		const line = lines[i]!;
		const location = LSP_LOCATION.exec(line);
		const lang = location ? languageFromPath(location[1]!) : !noClosingFence && HOVER_FENCE.exec(line)?.[1];
		if (!lang || !supportsLanguage(lang)) continue;

		const first = i + 1;
		let end = first;
		if (location) {
			while (end < until && LSP_CONTEXT.test(lines[end]!)) end++;
		} else {
			while (end < until && lines[end] !== "```") end++;
			if (end === until) {
				noClosingFence = true;
				continue;
			}
		}
		i = location ? end - 1 : end;
		if (end <= firstStyled || end === first) continue;

		const code = lines.slice(first, end);
		if (location) {
			for (let k = 0; k < code.length; k++) code[k] = LSP_CONTEXT.exec(code[k]!)![2]!;
		}
		const styled = highlightSpans(code.join("\n"), lang);
		for (let k = Math.max(first, firstStyled); k < end; k++) {
			const spans = styled[k - first]!;
			const raw = lines[k]!;
			rows[k] = location ? [{ t: raw.slice(0, raw.length - code[k - first]!.length) }, ...spans] : spans;
		}
	}
}
