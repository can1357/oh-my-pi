/**
 * The history search's terminal look (`term.look = "omp.history"`): a framed
 * sheet with the query field, the prompts (whole prompt on one row, query
 * words marked, age flush right; the selected row bold on the selection
 * band) and the key hints, set apart by blank rows. The list keeps the
 * tallest height it has had since the sheet opened, so a query that narrows
 * the results never moves the screen around the sheet.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	boxedSheet,
	definePickerLook,
	PICKER_HOVER,
	PICKER_SCROLL,
	PICKER_SCROLLBAR_HIT,
	type PickerScrollbarMeta,
	type PickerScrollPin,
	type PickerTerm,
	pickerEntries,
	pickerPage,
	pickerScrollWindow,
	pointer,
	resolvePickerScrollPin,
	scrollbar,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { keyLabel } from "../../keys/hints";
import { bindingGlyph, selectNavGlyphs } from "../panels/common";
import { caretField, highlightRanges, keyHintRows, tokenHits } from "./common";

/** The look's term facts. */
export type HistoryLookTerm = PickerTerm & {
	readonly look: "omp.history";
	readonly title: string;
	readonly field: { readonly text: string; readonly cursor: number };
	/** Each result's whole prompt on one line, by item id. */
	readonly prompts: Readonly<Record<string, string>>;
	/** The words the results were searched for. */
	readonly tokens: readonly string[];
	/** Whether the results answer a query (the empty copy says so). */
	readonly searched: boolean;
};

/** Node state: the most list rows the sheet has drawn. */
const TALLEST = "tallest";

/** The key hints, in the user's bindings. */
function hints(theme: Theme): (readonly [string, string])[] {
	return [
		[selectNavGlyphs(theme), "navigate"],
		[bindingGlyph("tui.select.confirm", "enter", theme), "select"],
		[keyLabel(theme, "delete"), "delete at end"],
		[bindingGlyph("tui.select.cancel", "escape", theme), "cancel"],
	];
}

function paintHistory(node: UiNode, cx: PaintContext): Block {
	const width = cx.width;
	const theme = cx.theme;
	const props = node.props() as TspPickerProps & { term: HistoryLookTerm };
	const term = props.term;
	const inner = Math.max(0, width - 4);
	const body: string[] = ["", caretField(theme, "> ", term.field.text, term.field.cursor, inner), ""];
	const hits: Hit[] = [];
	const entries = pickerEntries(props);
	const listTop = body.length;
	const visible = pickerPage(node);
	let scrollbarMeta: PickerScrollbarMeta | undefined;
	if (entries.length === 0) {
		const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
		resolvePickerScrollPin(node, pin, props.selected, 0, false, props.query);
		const message = term.searched ? "No matching history" : "No history yet";
		body.push(theme.style("muted", `  ${theme.symbols.symbol("status.info")} ${message}`));
	} else {
		const selectedIndex = entries.findIndex(entry => entry.kind === "item" && entry.item.id === props.selected);
		const { start, end, pinned } = pickerScrollWindow(
			node,
			entries.length,
			selectedIndex,
			visible,
			props.selected,
			undefined,
			inner >= 1,
		);
		const overflow = entries.length > visible && inner >= 1;
		const rowWidth = Math.max(0, overflow ? inner - 1 : inner);
		const bar = overflow ? scrollbar(theme, entries.length, start, end - start) : undefined;
		const hover = nodeState<string | null>(node, PICKER_HOVER, () => null)();
		const scrollbarTop = body.length + 1;
		const gutter = 2;
		for (let i = start; i < end; i++) {
			const entry = entries[i]!;
			if (entry.kind !== "item") continue;
			const item = entry.item;
			const selected = item.id === props.selected;
			const time = String(item.facts?.when ?? "");
			const timeWidth = visibleWidth(time);
			const showTime = rowWidth >= gutter + 12 + timeWidth;
			const budget = Math.max(4, rowWidth - gutter - (showTime ? timeWidth + 1 : 0));
			const prompt = truncate(term.prompts[item.id] ?? "", budget, theme.symbols.ellipsis);
			const marked = highlightRanges(theme, prompt, tokenHits(prompt, term.tokens));
			const lead = selected ? theme.style("accent", pointer(theme, true)) : pointer(theme, false);
			let line = lead + (selected ? theme.style("strong", marked) : marked);
			if (showTime) {
				line = `${truncate(line, rowWidth - timeWidth - 1, theme.symbols.ellipsis, true)} ${theme.style("dim", time)}`;
			}
			line = selected
				? theme.style("selectedBg", truncate(line, rowWidth, "", true))
				: hover === item.id
					? theme.bg("selectedBg", padTo(truncate(line, rowWidth), rowWidth))
					: truncate(line, rowWidth);
			if (rowWidth > 0) hits.push({ row: body.length + 1, col: 2, width: rowWidth, height: 1, node, item: item.id });
			body.push(bar ? `${padTo(line, rowWidth)}${bar[i - start]}` : line);
		}
		if (overflow) {
			hits.push({
				row: scrollbarTop,
				col: 2 + rowWidth,
				width: 1,
				height: end - start,
				node,
				item: PICKER_SCROLLBAR_HIT,
			});
			scrollbarMeta = {
				total: entries.length,
				start,
				visible,
				height: end - start,
				selected: props.selected,
				query: props.query,
				pinned,
			};
		}
	}
	const tallest = nodeState(node, TALLEST, () => 0);
	const drawn = body.length - listTop;
	if (drawn > tallest.peek()) tallest.set(drawn);
	for (let row = drawn; row < tallest.peek(); row++) body.push("");
	body.push("", ...keyHintRows(theme, hints(theme), inner), "");
	return boxedSheet(node, theme, width, term.title, body, hits, scrollbarMeta);
}

definePickerLook("omp.history", paintHistory);
