/**
 * The generic `tool` (any tool without a look of its own): a head line
 * (status glyph, title, target, meta, badges, note, exit code) over its
 * body, boxed like a card for `frame:"card"`, indented under the head for
 * `frame:"inline"`; collapsed, the body keeps its `preview` rows.
 */
import type { TspCardStatus, TspPreview, TspTone, TspToolProps } from "@oh-my-pi/pi-wire";
import { truncate, visibleWidth } from "../../text/width";
import { type Block, definePainter, EMPTY_BLOCK, type PaintContext, type ToggleTarget } from "../paint";
import { bodyParts, borderOf, boxRows, disclosedBody } from "./card";
import { shiftToggle, styledText } from "./layout";
import { spinnerIndex } from "./spinner";

/** The status glyph of a tool head: the spinner while it works (still at a 0 spinner interval). */
function statusGlyph(cx: PaintContext, status: TspCardStatus, tone: TspTone | undefined): string {
	const theme = cx.theme;
	const symbol = (key: string, color: string): string => theme.style(color, theme.symbols.symbol(key));
	switch (status) {
		case "running":
		case "pending": {
			const frames = theme.symbols.spinnerFrames;
			if (cx.spinnerInterval === 0 || frames.length === 0) return symbol("status.pending", "muted");
			return theme.style("accent", frames[spinnerIndex(cx, frames.length)]!);
		}
		case "error":
			return symbol("status.error", "error");
		case "cancelled":
			return symbol("status.aborted", "muted");
		default:
			return tone === "warning" ? symbol("status.warning", "warning") : symbol("status.success", "success");
	}
}

/** The head line of a tool: glyph, title, target, meta, badges, note, exit code. */
function toolHead(
	cx: PaintContext,
	props: TspToolProps & { tone?: TspTone },
): { readonly head: string; readonly prefixWidth: number } {
	const theme = cx.theme;
	const prefix = `${statusGlyph(cx, props.status, props.tone)} `;
	let line = `${prefix}${theme.style("accent", styledText(theme, props.title))}`;
	const target = styledText(theme, props.target);
	if (target) line += ` ${theme.style("muted", target.replace(/[\r\n]+/g, " "))}`;
	const meta = (props.meta ?? []).map(item => styledText(theme, item)).filter(item => item.length > 0);
	if (meta.length > 0) line += ` ${theme.style("dim", meta.join(theme.symbols.symbol("sep.dot")))}`;
	for (const badge of props.badges ?? [])
		line += ` ${theme.style(badge.tone ?? "muted", `${theme.symbols.symbol("format.bracketLeft")}${badge.text}${theme.symbols.symbol("format.bracketRight")}`)}`;
	const note = styledText(theme, props.note);
	if (note) line += ` ${theme.style("dim", note)}`;
	if (props.exit !== undefined && props.exit !== null && props.exit !== 0)
		line += ` ${theme.style("error", `exit ${props.exit}`)}`;
	return { head: line, prefixWidth: visibleWidth(prefix) };
}

definePainter("tool", (node, cx): Block => {
	const props = node.props() as TspToolProps & {
		tone?: TspTone;
		collapsible?: boolean;
		collapsed?: boolean;
		preview?: TspToolProps["preview"] | TspPreview;
	};
	const theme = cx.theme;
	if (cx.width <= 0) return EMPTY_BLOCK;
	const { head, prefixWidth } = toolHead(cx, props);
	const collapsed = props.collapsed === true;
	const toggles: ToggleTarget[] = [];
	if (props.frame === "inline") {
		const childBody = bodyParts(node, cx, cx.width - 2);
		const { rows: body, truncated } = disclosedBody(theme, childBody.rows, collapsed, props.preview);
		const rows = [truncate(head, cx.width, theme.symbols.ellipsis)];
		for (const row of body) rows.push(truncate(`  ${row}`, cx.width, ""));
		if (props.collapsible && rows.length > 0) {
			toggles.push({ row: 0, height: 1, col: 0, width: prefixWidth, node, collapsed: !collapsed });
			if (truncated) toggles.push({ row: rows.length - 1, height: 1, node, collapsed: false });
		}
		if (!collapsed) {
			for (const target of childBody.toggles) toggles.push(shiftToggle(target, 1, 2));
		}
		return { rows, ...(props.collapsible || toggles.length > 0 ? { toggles } : {}) };
	}
	const childBody = bodyParts(node, cx, cx.width - 4);
	const { rows: body, truncated } = disclosedBody(theme, childBody.rows, collapsed, props.preview);
	const rows = boxRows(theme, body, cx.width, head, borderOf(props.tone, props.status));
	const boxed = cx.width >= 4;
	if (boxed) {
		if (props.collapsible && rows.length > 0) {
			const box = theme.symbols.box;
			toggles.push({
				row: 0,
				height: 1,
				col: 0,
				width: visibleWidth(`${box.topLeft}${box.horizontal} `) + prefixWidth,
				node,
				collapsed: !collapsed,
			});
			if (collapsed) {
				if (truncated && rows.length >= 2)
					toggles.push({ row: rows.length - 2, height: 1, node, collapsed: false });
				if (rows.length > 1) toggles.push({ row: rows.length - 1, height: 1, node, collapsed: false });
			}
		}
		if (!collapsed) {
			for (const target of childBody.toggles) toggles.push(shiftToggle(target, 1, 2));
		}
	} else {
		if (props.collapsible && truncated && rows.length > 0) {
			toggles.push({ row: rows.length - 1, height: 1, node, collapsed: false });
		}
		if (!collapsed) {
			for (const target of childBody.toggles) toggles.push(target);
		}
	}
	return { rows, ...(props.collapsible || toggles.length > 0 ? { toggles } : {}) };
});
