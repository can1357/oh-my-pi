/**
 * `code`: source text, highlighted by `lang` (else the language of `path`).
 * With `numbers` each row leads with its line number (`start` up, or `nums`
 * per line, a dim `…` row where the numbers jump), a marked line's number in
 * its tone with `*`. `wrap` soft-wraps long lines under the gutter; else
 * they are cut. A `tone` colors unhighlighted text.
 */
import type { TspCodeProps, TspTone } from "@oh-my-pi/pi-wire";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { highlightCode, supportsLanguage } from "../../text/highlight";
import { languageFromPath } from "../../text/lang";
import { replaceTabs, truncate, visibleWidth } from "../../text/width";
import { type Block, definePainter, EMPTY_BLOCK } from "../paint";
import {
	BLANK_LINE_ROW,
	DECORATIVE_ROW,
	selectableSpanRow,
	type SelectionRow,
	trimmedEndCol,
	wrapWithSelection,
} from "../selection";

definePainter("code", (node, cx): Block => {
	const props = node.props() as TspCodeProps & { tone?: TspTone };
	const theme = cx.theme;
	const width = cx.width;
	if (width <= 0) return EMPTY_BLOCK;
	// Source text is plain: a file's own escape sequences (OSC 52 clipboard writes, cursor moves) never reach the terminal.
	const source = sanitizeText((props.text ?? "").replace(/\r\n?/g, "\n"));
	if (source.length === 0) return EMPTY_BLOCK;
	const lines = source.split("\n").map(line => replaceTabs(line));
	const lang = props.lang ?? (props.path ? languageFromPath(props.path) : undefined);
	const styled =
		lang && supportsLanguage(lang)
			? highlightCode(lines.join("\n"), lang, theme)
			: lines.map(line => (props.tone ? theme.style(props.tone, line) : line));
	const numbers = props.numbers
		? lines.map((_, i) =>
				props.nums && props.nums.length === lines.length ? props.nums[i]! : (props.start ?? 1) + i,
			)
		: undefined;
	const marks = new Map((props.marks ?? []).map(mark => [mark.line, mark.tone ?? "accent"]));
	const gutterWidth = numbers ? String(Math.max(...numbers)).length + 1 : 0;
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	for (let i = 0; i < styled.length; i++) {
		let gutter = "";
		let rest = "";
		let colOffset = 0;
		if (numbers) {
			const n = numbers[i]!;
			if (i > 0 && n !== numbers[i - 1]! + 1) {
				rows.push(theme.style("dim", `${" ".repeat(gutterWidth - 1)}… `));
				selection.push(DECORATIVE_ROW);
			}
			const tone = marks.get(n);
			const label = `${tone ? "*" : " "}${String(n).padStart(gutterWidth - 1)}`;
			gutter = `${tone ? theme.style(tone, label) : theme.style("dim", label)} `;
			colOffset = visibleWidth(gutter);
			rest = " ".repeat(colOffset);
		}
		const room = Math.max(1, width - colOffset);
		const line = styled[i] ?? "";
		if (props.wrap) {
			const wrapped = wrapWithSelection(line, room, colOffset);
			if (wrapped.rows.length === 0) {
				rows.push(gutter);
				selection.push(BLANK_LINE_ROW);
			} else {
				wrapped.rows.forEach((part, j) => {
					rows.push(`${j === 0 ? gutter : rest}${part}`);
					selection.push(wrapped.selection[j]!);
				});
			}
		} else {
			const cut = truncate(line, room, theme.symbols.ellipsis);
			rows.push(`${gutter}${cut}`);
			const end = trimmedEndCol(cut);
			selection.push(end === 0 ? BLANK_LINE_ROW : selectableSpanRow(colOffset, colOffset + end));
		}
	}
	return { rows, selection };
});
