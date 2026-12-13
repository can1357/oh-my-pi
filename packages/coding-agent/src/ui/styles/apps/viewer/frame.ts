/** `omp.viewer.frame`: a debug viewer's rounded box of header rows, a scrollable body window and footer rows. */
import type { UiKind, UiNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { boxBottom, boxRow, boxRule, boxTop, scrollbar } from "@oh-my-pi/pi-tui/term/painters/picker";
import { padTo, truncate } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";

/** The terminal role of a viewer frame's `canvas`. */
export const FRAME_ROLE = "omp.viewer.frame";

/** One resolved frame: content rows and the body window. */
export interface ViewerFrameLayout {
	readonly title: string;
	readonly header: readonly string[];
	readonly body: readonly string[];
	/** First body row shown. */
	readonly top: number;
	readonly bodyHeight: number;
	readonly footer: readonly string[];
}

/** The frame's rows at `width`. */
export function paintViewerFrame(theme: Theme, layout: ViewerFrameLayout, width: number): string[] {
	const inner = Math.max(0, width - 4);
	const ellipsis = theme.symbols.ellipsis;
	const line = (text: string): string => boxRow(theme, width, truncate(text, inner, ellipsis));
	const rows = [boxTop(theme, width, layout.title)];
	for (const header of layout.header) rows.push(line(header));
	rows.push(boxRule(theme, width));
	const total = layout.body.length;
	const overflow = total > layout.bodyHeight;
	const bar = overflow ? scrollbar(theme, total, layout.top, layout.bodyHeight) : undefined;
	for (let i = 0; i < layout.bodyHeight; i++) {
		const text = layout.body[layout.top + i] ?? "";
		if (!bar) rows.push(line(text));
		else rows.push(boxRow(theme, width, `${padTo(truncate(text, inner - 1, ellipsis), inner - 1)}${bar[i]}`));
	}
	rows.push(boxRule(theme, width));
	for (const footer of layout.footer) rows.push(line(footer));
	rows.push(boxBottom(theme, width));
	return rows;
}

defineRolePainter("canvas", FRAME_ROLE, (node: UiNode, cx) => {
	const frame = (node.props() as { term?: { frame?: { layout(width: number): ViewerFrameLayout } } }).term?.frame;
	return { rows: frame ? paintViewerFrame(cx.theme, frame.layout(cx.width), cx.width) : [] };
});

/** A debug viewer model carried as `term.viewer`: its frame and pointer handling. */
interface ViewerModel {
	readonly frame: { layout(width: number): ViewerFrameLayout };
	mouse(row: number, mouse: MouseEvent): boolean;
}

/** Draws `term.viewer`'s frame for `kind` nodes of `role`; pointer events anywhere on it go to the viewer. */
export function defineViewerRole(kind: UiKind, role: string): void {
	const viewerOf = (node: UiNode) => (node.props() as { term?: { viewer?: ViewerModel } }).term?.viewer;
	defineRolePainter(kind, role, (node, cx): Block => {
		const viewer = viewerOf(node);
		if (!viewer) return { rows: [] };
		const rows = paintViewerFrame(cx.theme, viewer.frame.layout(cx.width), cx.width);
		return { rows, hits: [{ row: 0, col: 0, width: cx.width, height: rows.length, node }] };
	});
	defineRoleWidget(kind, role, { mouse: (node, mouse, at) => viewerOf(node)?.mouse(at.row, mouse) ?? false });
}
