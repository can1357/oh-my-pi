/** The plugin selector (`plugins`): a rounded frame around the plugin select list. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { definePickerLook, PICKER_HOVER, pickerTerm } from "@oh-my-pi/pi-tui/term/painters/picker";
import { nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { inputLine, selectList } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { spaces, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";

/** Rows the selector lists before it scrolls. */
export const PLUGIN_SELECTOR_ROWS = 20;

function paint(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const width = cx.width;
	const props = node.props() as TspPickerProps;
	const labels = pickerTerm(node).labels ?? {};
	const items = props.items ?? [];
	const hoverId = nodeState<string | undefined>(node, PICKER_HOVER, () => undefined)();
	const options = items.map(item => {
		const look = labels[item.id];
		return { label: look?.label ?? String(item.label), detail: look?.detail };
	});
	const selected = Math.max(
		0,
		items.findIndex(item => item.id === props.selected),
	);
	const hover = items.findIndex(item => item.id === hoverId);
	const body = Math.max(1, width - 4);
	const rowCount = Math.min(items.length, PLUGIN_SELECTOR_ROWS);
	const list = selectList(theme, options, selected, body, rowCount, hover >= 0 ? hover : undefined);
	if (typeof props.query === "string") {
		// Replace the list's overflow-only hint with the search field.
		if (items.length > rowCount) list.rows.pop();
		if (rowCount === 0 && typeof props.empty === "string") list.rows[0] = theme.fg("muted", `  ${props.empty}`);
		list.rows.push(
			props.query
				? inputLine(props.query, props.cursor ?? props.query.length, body, "  Search: ")
				: theme.fg("muted", "  Type to search"),
		);
	}
	const box = theme.symbols.box;
	const border = (text: string): string => theme.fg("border", text);
	const inner = Math.max(0, width - 2);
	const shown = truncate(" Plugins ", Math.max(0, inner - 2));
	const rows = [
		border(box.topLeft + box.horizontal) +
			theme.style("strong", theme.fg("accent", shown)) +
			border(box.horizontal.repeat(Math.max(0, inner - 1 - visibleWidth(shown))) + box.topRight),
	];
	list.rows.forEach((line, index) => {
		const item = items[list.first + index];
		const styled = item?.disabled && index < rowCount ? theme.fg("muted", line) : line;
		const cut = truncate(styled, body);
		rows.push(`${border(box.vertical)} ${cut}${spaces(body - visibleWidth(cut))} ${border(box.vertical)}`);
	});
	rows.push(border(box.bottomLeft + box.horizontal.repeat(inner) + box.bottomRight));
	const hits = items.slice(list.first, list.first + rowCount).map((item, index) => ({
		row: 1 + index,
		col: 0,
		width,
		height: 1,
		node,
		item: item.id,
	}));
	return { rows, hits: [{ row: 0, col: 0, width, height: rows.length, node }, ...hits] };
}

definePickerLook("plugins", paint);
