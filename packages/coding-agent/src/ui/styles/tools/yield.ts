/** `yield`: a status box with the error, the data (JSON tree or Markdown source) and a note. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { jsonRows } from "@oh-my-pi/pi-tui/term/painters/json";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { displayLines } from "@oh-my-pi/pi-tui/text/sanitize";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { boxTint, liveMark, nodePlain, nodeStyle, styledLines, tintBox } from "./agent-common";
import { bracketed, COLLAPSED_JSON, EXPANDED_JSON, expandHint, moreLinesHint } from "./frame";
import { defineToolLook, isExpanded, type ToolProps, toolProps } from "./look";

/** Markdown source lines a collapsed box shows. */
const TEXT_ROWS_COLLAPSED = 4;

/** `glyph Title: target ⟦badge⟧ meta`. */
export function statusHead(cx: PaintContext, props: ToolProps, mark = liveMark(cx, props)): string {
	const theme = cx.theme;
	let head = `${mark} ${theme.fg("accent", styledText(theme, props.title))}`;
	if (props.target !== undefined) head += `: ${theme.fg("muted", styledText(theme, props.target))}`;
	for (const badge of props.badges ?? []) head += ` ${theme.fg(badge.tone ?? "muted", bracketed(theme, badge.text))}`;
	if (props.meta && props.meta.length > 0)
		head += ` ${theme.fg("dim", props.meta.map(fact => styledText(theme, fact)).join(" "))}`;
	return head;
}

/** Body lines of a status box's children (wrapped later by the box), plus collapsed hint indices. */
function statusBodyPainted(
	node: UiNode,
	cx: PaintContext,
	expanded: boolean,
): { readonly lines: string[]; readonly hintIndices: ReadonlySet<number> } {
	const theme = cx.theme;
	const content = Math.max(1, cx.width - 2);
	const lines: string[] = [];
	const hintIndices = new Set<number>();
	for (const child of node.children()) {
		const props = child.props() as { value?: unknown; text?: string };
		switch (child.kind) {
			case "json": {
				const tree = jsonRows(theme, props.value, expanded ? EXPANDED_JSON : COLLAPSED_JSON);
				lines.push(...tree.rows);
				if (tree.cut) {
					if (!expanded) hintIndices.add(lines.length);
					lines.push(expanded ? theme.fg("dim", "…") : expandHint(theme));
				}
				break;
			}
			case "md": {
				const source = displayLines((props.text ?? "").trimEnd());
				const shown = expanded ? source : source.slice(0, TEXT_ROWS_COLLAPSED);
				for (const line of shown) {
					const styled = theme.fg("muted", line);
					lines.push(expanded ? styled : truncate(styled, content));
				}
				if (!expanded && source.length > TEXT_ROWS_COLLAPSED) {
					hintIndices.add(lines.length);
					lines.push(moreLinesHint(theme, source.length - TEXT_ROWS_COLLAPSED));
				}
				break;
			}
			case "code":
				lines.push(...styledLines(theme, "error", props.text ?? ""));
				break;
			default:
				lines.push(...styledLines(theme, nodeStyle(child), nodePlain(child)));
		}
	}
	return { lines, hintIndices };
}

/** Body lines of a status box's children (wrapped later by the box). */
export function statusBodyLines(node: UiNode, cx: PaintContext, expanded: boolean): string[] {
	return statusBodyPainted(node, cx, expanded).lines;
}

function paintYield(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const expanded = isExpanded(props);
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const mark = liveMark(cx, props);
	const body = statusBodyPainted(node, cx, expanded);
	const lines = [statusHead(cx, props, mark), ...body.lines];
	const rows = tintBox(cx.theme, boxTint(props), cx.width, lines);
	if (!foldable || rows.length === 0) return { rows };
	const toggles: ToggleTarget[] = [
		{ row: 1, height: 1, col: 0, width: Math.min(cx.width, 1 + visibleWidth(`${mark} `)), node, collapsed: expanded },
	];
	if (!expanded && body.hintIndices.size > 0 && rows.length > 2) {
		const content = Math.max(1, cx.width - 2);
		let row = 1 + wrap(lines[0]!, content).length;
		body.lines.forEach((line, index) => {
			const span = line === "" ? 1 : wrap(line, content).length;
			if (body.hintIndices.has(index) && row < rows.length - 1) {
				toggles.push({ row, height: Math.min(span, rows.length - 1 - row), node, collapsed: false });
			}
			row += span;
		});
	}
	return { rows, toggles };
}

defineToolLook("yield", { paint: paintYield, margin: true, animated: true });
