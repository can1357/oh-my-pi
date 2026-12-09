/**
 * `section`: its head (`▸`/`▾` before it when collapsible, its run time
 * after), then its children indented two cells; a collapsed section shows its
 * head only.
 */
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { TspSectionProps, TspTone } from "@oh-my-pi/pi-wire";
import { truncate, visibleWidth } from "../../text/width";
import { type Block, definePainter, EMPTY_BLOCK, type ToggleTarget } from "../paint";
import { bodyParts, marker } from "./card";
import { shiftToggle, styledText } from "./layout";

definePainter("section", (node, cx): Block => {
	const props = node.props() as TspSectionProps & { tone?: TspTone };
	const theme = cx.theme;
	if (cx.width <= 0) return EMPTY_BLOCK;
	const head = styledText(theme, props.head);
	const rows: string[] = [];
	const toggles: ToggleTarget[] = [];
	if (head || props.collapsible) {
		const mark = marker(theme, props.collapsible, props.collapsed);
		let line = `${mark}${props.tone ? theme.style(props.tone, head) : theme.style("strong", head)}`;
		if (props.took !== undefined) line += theme.style("dim", ` ${formatDuration(props.took)}`);
		rows.push(truncate(line, cx.width, theme.symbols.ellipsis));
		if (props.collapsible) {
			toggles.push({
				row: 0,
				height: 1,
				...(head ? { col: 0, width: visibleWidth(mark) } : {}),
				node,
				collapsed: props.collapsed !== true,
			});
		}
	}
	if (props.collapsed) return { rows, ...(props.collapsible || toggles.length > 0 ? { toggles } : {}) };
	const indent = head ? 2 : 0;
	const offset = rows.length;
	const childBody = bodyParts(node, cx, cx.width - indent);
	for (const row of childBody.rows) rows.push(truncate(`${" ".repeat(indent)}${row}`, cx.width, ""));
	for (const target of childBody.toggles) toggles.push(shiftToggle(target, offset, indent));
	return { rows, ...(props.collapsible || toggles.length > 0 ? { toggles } : {}) };
});
