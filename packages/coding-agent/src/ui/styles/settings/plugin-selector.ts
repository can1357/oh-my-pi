/** The plugin selector (`plugins`): a rounded frame around the search row and the plugin select list. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { definePickerLook, PICKER_HOVER, pickerTerm } from "@oh-my-pi/pi-tui/term/painters/picker";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { inputLine, selectList } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { nodeState } from "@oh-my-pi/pi-tui/term/widgets";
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
	const list =
		items.length === 0
			? undefined
			: selectList(
					theme,
					options,
					selected,
					body,
					Math.min(items.length, PLUGIN_SELECTOR_ROWS),
					hover >= 0 ? hover : undefined,
				);
	const box = theme.symbols.box;
	const border = (text: string): string => theme.fg("border", text);
	const inner = Math.max(0, width - 2);
	const shown = truncate(" Plugins ", Math.max(0, inner - 2));
	const boxRow = (content: string): string => {
		const cut = truncate(content, body);
		return `${border(box.vertical)} ${cut}${spaces(body - visibleWidth(cut))} ${border(box.vertical)}`;
	};
	const rows = [
		border(box.topLeft + box.horizontal) +
			theme.style("strong", theme.fg("accent", shown)) +
			border(box.horizontal.repeat(Math.max(0, inner - 1 - visibleWidth(shown))) + box.topRight),
	];
	if (typeof props.query === "string") {
		rows.push(boxRow(inputLine(props.query, props.cursor ?? props.query.length, body)));
	}
	const listFirstRow = rows.length;
	if (list === undefined) {
		const empty = props.empty ?? "No items";
		rows.push(boxRow(typeof empty === "string" ? theme.style("muted", `  ${empty}`) : styledText(theme, empty)));
	} else {
		list.rows.forEach((line, index) => {
			const item = items[list.first + index];
			const styled =
				item?.disabled && index < Math.min(items.length, PLUGIN_SELECTOR_ROWS) ? theme.fg("muted", line) : line;
			rows.push(boxRow(styled));
		});
	}
	rows.push(border(box.bottomLeft + box.horizontal.repeat(inner) + box.bottomRight));
	const first = list?.first ?? 0;
	const hits = items.slice(first, first + Math.min(items.length, PLUGIN_SELECTOR_ROWS)).map((item, index) => ({
		row: listFirstRow + index,
		col: 0,
		width,
		height: 1,
		node,
		item: item.id,
	}));
	return { rows, hits: [{ row: 0, col: 0, width, height: rows.length, node }, ...hits] };
}

definePickerLook("plugins", paint);
