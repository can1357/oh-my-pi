/**
 * The session tree's terminal look (`term.look = "omp.tree"`): a framed
 * panel with the key help, the search field, a divider, then the visible
 * entries drawn with tree guides (`├─`/`└─` at forks, `│` down an open
 * branch), the active path bulleted, labels in brackets; the selected row
 * bold on the selection band behind a `›`. The label editor replaces the
 * rows while open.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	boxBottom,
	boxRow,
	boxRule,
	boxTop,
	definePickerLook,
	PICKER_HOVER,
	PICKER_SCROLL,
	PICKER_SCROLLBAR_HIT,
	type PickerScrollbarMeta,
	type PickerScrollPin,
	type PickerTerm,
	pickerScrollWindow,
	resolvePickerScrollPin,
	scrollbar,
	sheetHit,
	withPickerScrollbar,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { caretField } from "./common";
import { canonicalKeyId } from "../../../config/keybindings/key-id";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { keyLabel } from "../../keys/hints";
import { bindingGlyph, keyLabels } from "../panels/common";
import type { SessionGraphCell } from "../../../modes/view-model/overlays/session-families";
import { graphRow, termLaneWindow } from "./fork-graph";

/** One visible entry. */
export type TreeLookRow = {
	readonly id: string;
	readonly depth: number;
	/** A fork's branch head. */
	readonly branch: boolean;
	/** The last branch of its fork. */
	readonly last: boolean;
	/** Per guide level above the row: whether a `│` runs there (a fork above it with branches still to come). */
	readonly guides: readonly boolean[];
	readonly active: boolean;
	readonly label?: string;
	readonly parts: readonly { readonly t: string; readonly s?: string; readonly strong?: boolean }[];
	/** A Branches-tab row: its lanes of the conversation's graph, drawn in place of the guides (a split hollow). */
	readonly graph?: { readonly cells: readonly SessionGraphCell[]; readonly split: boolean };
};

/** The look's term facts. */
export type TreeLookTerm = PickerTerm & {
	readonly look: "omp.tree";
	readonly entries: readonly TreeLookRow[];
	readonly field: { readonly text: string; readonly cursor: number };
	readonly maxRows: number;
	/** The open label editor's line. */
	readonly label?: { readonly text: string; readonly cursor: number };
	/** The filter's tag (` [user]`), empty for the default filter. */
	readonly filterLabel: string;
	/** Entries before filtering. */
	readonly total: number;
};

/** The graph/entry-list swap key's help, in the user's binding; none when unbound. */
function graphKey(theme: Theme): string[] {
	const key = getKeybindings().keysFor("app.tree.graph")[0];
	return key === undefined ? [] : [`${keyLabel(theme, canonicalKeyId(key))}: graph/entries.`];
}

/** The key help line, in the user's bindings (branch keys only when bound). */
function help(theme: Theme): string {
	const branchKeys = (["app.tree.previousBranch", "app.tree.nextBranch"] as const)
		.map(action => getKeybindings().keysFor(action)[0])
		.filter(key => key !== undefined)
		.map(key => keyLabel(theme, canonicalKeyId(key)))
		.join("/");
	return [
		`${bindingGlyph("tui.select.confirm", "enter", theme)}: switch.`,
		`${keyLabels(theme, ["alt+up", "alt+down"])}: previous/next turn.`,
		...(branchKeys ? [`${branchKeys}: previous/next branch.`] : []),
		`${bindingGlyph("tui.select.pageUp", "pageUp", theme)}/${bindingGlyph("tui.select.pageDown", "pageDown", theme)} (${keyLabels(theme, ["left", "right"])}): page.`,
		`${keyLabels(theme, ["home", "end"])}: first/last item.`,
		`${keyLabel(theme, "shift+enter")}: summarize & switch.`,
		`${keyLabel(theme, "shift+l")}: label.`,
		...graphKey(theme),
		`${keyLabel(theme, "ctrl+o")}: filter.`,
		`${keyLabels(theme, ["alt+d", "alt+t", "alt+u", "alt+l", "alt+a"])}: filter.`,
		"Type to search",
	].join(" ");
}

/** Cells a row's entry text keeps at least, however deep the tree. */
const TREE_MIN_CONTENT = 24;

/** A row's guide prefix: `│` under each fork still open above it, `├─`/`└─` at a branch head's own level. */
function guide(theme: Theme, row: TreeLookRow): string {
	const tree = theme.symbols;
	let out = "";
	for (let level = 0; level < row.depth; level++) {
		if (row.guides[level]) out += `${tree.symbol("tree.vertical")}  `;
		else if (row.branch && level === row.depth - 1) out += `${tree.symbol(row.last ? "tree.last" : "tree.branch")} `;
		else out += "   ";
	}
	return out;
}

function paintTree(node: UiNode, cx: PaintContext): Block {
	const width = cx.width;
	const theme = cx.theme;
	const props = node.props() as TspPickerProps & { term: TreeLookTerm };
	const term = props.term;
	const inner = Math.max(1, width - 4);
	const helpRows = wrap(theme.style("muted", help(theme)), inner);
	const head = ["", ...helpRows];
	head.push(caretField(theme, `${theme.style("muted", "Search:")} `, term.field.text, term.field.cursor, inner));
	const body: string[] = [""];
	const hits: Hit[] = [];
	let scrollbarMeta: PickerScrollbarMeta | undefined;
	if (term.label) {
		const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
		resolvePickerScrollPin(node, pin, props.selected, 0, false, props.query, term.filterLabel);
		body.push(truncate(theme.style("muted", "Label (empty to remove):"), inner));
		body.push(caretField(theme, "> ", term.label.text, term.label.cursor, inner));
		const save = keyLabel(theme, "enter");
		body.push(
			truncate(
				theme.style("dim", `${save}: save  ${bindingGlyph("tui.select.cancel", "escape", theme)}: cancel`),
				inner,
			),
		);
	} else if (term.entries.length === 0) {
		const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
		resolvePickerScrollPin(node, pin, props.selected, 0, false, props.query, term.filterLabel);
		const muted = (text: string): string => truncate(theme.style("muted", text), inner, theme.symbols.ellipsis);
		if (term.total === 0) body.push(muted("No entries found"), muted(`(0/0)${term.filterLabel}`));
		else if (term.field.text.length > 0)
			body.push(
				muted(`No entries match search "${term.field.text}"`),
				muted(`Press ${keyLabel(theme, "backspace")} to clear the search`),
				muted(`(0/${term.total})${term.filterLabel}`),
			);
		else
			body.push(
				muted(`${term.total} entries hidden by the current filter ${term.filterLabel.trim() || "[default]"}`),
				muted(`Press ${keyLabel(theme, "alt+a")} to show all, ${keyLabel(theme, "alt+d")} for default`),
				muted(`(0/${term.total})${term.filterLabel}`),
			);
	} else {
		const selectedIndex = term.entries.findIndex(row => row.id === props.selected);
		// Rows the wrapped help takes past its first come out of the list, keeping the panel's height.
		const maxRows = Math.max(1, term.maxRows - (helpRows.length - 1));
		const { start, end, pinned } = pickerScrollWindow(
			node,
			term.entries.length,
			selectedIndex,
			maxRows,
			props.selected,
			undefined,
			inner >= 1,
			term.filterLabel,
		);
		const overflow = term.entries.length > end - start && inner >= 1;
		const rowWidth = Math.max(0, overflow ? inner - 1 : inner);
		const bar = overflow ? scrollbar(theme, term.entries.length, start, end - start) : undefined;
		const hover = nodeState<string | null>(node, PICKER_HOVER, () => null)();
		const listTop = head.length + 2 + body.length;
		// Deep trees keep a content budget (24 cells or half the row): older guide levels scroll off
		// behind a leading `…`, one offset for the whole window so every row describes one shape.
		const maxLevels = Math.max(1, Math.floor((inner - Math.max(TREE_MIN_CONTENT, Math.floor(inner / 2)) - 4) / 3));
		let deepest = 0;
		for (let i = start; i < end; i++)
			if (!term.entries[i]!.graph) deepest = Math.max(deepest, term.entries[i]!.depth);
		const windowOffset = Math.max(0, deepest - maxLevels);
		// Branches rows keep the same content budget: past it, the graph shows the lanes around the selected row's
		// node, those off either side behind a `…` column.
		let lanes = 0;
		for (let i = start; i < end; i++) lanes = Math.max(lanes, term.entries[i]!.graph?.cells.length ?? 0);
		const focus = term.entries[selectedIndex]?.graph?.cells.indexOf("node") ?? 0;
		const lanesWindow = termLaneWindow(
			lanes,
			Math.max(0, focus),
			rowWidth - 2 - Math.max(TREE_MIN_CONTENT, Math.floor(inner / 2)),
		);
		for (let i = start; i < end; i++) {
			const row = term.entries[i]!;
			const selected = row.id === props.selected;
			// A Branches row marks the current branch on its node instead.
			let marks = row.active && !row.graph ? theme.style("accent", `${theme.symbols.symbol("md.bullet")} `) : "";
			if (row.label) marks += theme.style("warning", `[${row.label}] `);
			let text = "";
			for (const part of row.parts) {
				const tokens = [part.s, part.strong && !selected ? "strong" : undefined].filter(Boolean).join(" ");
				text += tokens ? theme.style(tokens, part.t) : part.t;
			}
			// A selected row is bold whole (after its marks); nested bold would close it early.
			text = marks + (selected ? theme.style("strong", text) : text);
			const lead = selected ? theme.style("accent", "› ") : "  ";
			let line: string;
			if (row.graph)
				line = `${lead}${graphRow(theme, row.graph.cells, row.active, row.graph.split, lanesWindow)}${text}`;
			else {
				let prefix = guide(theme, row);
				const hidden = Math.min(windowOffset, row.depth) * 3;
				if (hidden > 0) {
					prefix = prefix.slice(hidden);
					if (prefix.length > 0) prefix = `…${prefix.slice(1)}`;
				}
				line = `${lead}${theme.style("dim", prefix)}${text}`;
			}
			// The band goes on before the cut so the ellipsis keeps it.
			if (selected) line = theme.style("selectedBg", line);
			else if (hover === row.id)
				line = theme.bg("selectedBg", padTo(truncate(line, rowWidth, theme.symbols.ellipsis), rowWidth));
			line = truncate(line, rowWidth, theme.symbols.ellipsis);
			if (rowWidth > 0)
				hits.push({ row: head.length + 2 + body.length, col: 2, width: rowWidth, height: 1, node, item: row.id });
			body.push(bar ? `${padTo(line, rowWidth)}${bar[i - start]}` : line);
		}
		if (overflow) {
			hits.push({
				row: listTop,
				col: 2 + rowWidth,
				width: 1,
				height: end - start,
				node,
				item: PICKER_SCROLLBAR_HIT,
			});
			scrollbarMeta = {
				total: term.entries.length,
				start,
				visible: maxRows,
				height: end - start,
				selected: props.selected,
				query: props.query,
				pinned,
				context: term.filterLabel,
			};
		}
	}
	if (!term.label && term.entries.length > 0 && term.filterLabel)
		body.push(truncate(theme.style("muted", term.filterLabel.trim()), inner, theme.symbols.ellipsis));
	body.push("");
	const rows = [
		boxTop(theme, width, "Session Tree"),
		...head.map(row => boxRow(theme, width, row)),
		boxRule(theme, width),
		...body.map(row => boxRow(theme, width, row)),
		boxBottom(theme, width),
	];
	return { rows, hits: withPickerScrollbar(node, [sheetHit(node, width, rows.length), ...hits], scrollbarMeta) };
}

definePickerLook("omp.tree", paintTree);
