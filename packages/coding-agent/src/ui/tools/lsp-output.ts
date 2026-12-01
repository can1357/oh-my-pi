import { highlightRows, supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { fileLanguage } from "./bash-output/file";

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
		const fence = !location && !noClosingFence && HOVER_FENCE.exec(line)?.[1];
		const lang = location ? fileLanguage(location[1]!) : fence && supportsLanguage(fence) ? fence : undefined;
		if (!lang) continue;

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
		const heads = location
			? code.map(raw => raw.slice(0, raw.length - LSP_CONTEXT.exec(raw)![2]!.length))
			: undefined;
		if (heads) for (let k = 0; k < code.length; k++) code[k] = code[k]!.slice(heads[k]!.length);
		const styled = highlightRows(code, lang, heads);
		for (let k = Math.max(first, firstStyled); k < end; k++) rows[k] = styled[k - first]!;
	}
}
