/** Late diagnostics (`card` `omp.diagnostics.late`): the edit/write diagnostics tree, capped while collapsed. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext, type ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { FileDiagnostics } from "../../tools/file-common";
import { diagnosticsRowsWithHint } from "../tools/file-common";
import { paddedText, propsOf, termOf } from "./fill";

function paintLateDiagnostics(node: UiNode, cx: PaintContext): Block {
	const report = termOf<{ diagnostics: FileDiagnostics }>(node).diagnostics;
	if (!report) return { rows: [] };
	const theme = cx.theme;
	const props = propsOf<{ collapsible: boolean; collapsed: boolean }>(node);
	const expanded = props.collapsed === false;
	const { rows: tree, hasHint } = diagnosticsRowsWithHint(
		theme,
		report,
		expanded,
		file => theme.symbols.langIcon(languageFromPath(file)),
		"Late diagnostics",
	);
	if (tree.length === 0) return { rows: [] };
	const rows: string[] = [];
	const starts: number[] = [];
	const heights: number[] = [];
	for (const line of tree) {
		starts.push(rows.length);
		const wrapped = paddedText(line, cx.width);
		heights.push(wrapped.length);
		rows.push(...wrapped);
	}
	if (props.collapsible !== true) return { rows };
	const toggles: ToggleTarget[] = [];
	const headHeight = heights[0] ?? 0;
	if (headHeight > 0) toggles.push({ row: starts[0]!, height: headHeight, node, collapsed: expanded });
	if (!expanded && hasHint && tree.length > 1) {
		const hintIndex = tree.length - 1;
		const hintHeight = heights[hintIndex] ?? 0;
		if (hintHeight > 0) toggles.push({ row: starts[hintIndex]!, height: hintHeight, node, collapsed: false });
	}
	return { rows, toggles };
}

defineRolePainter("card", "omp.diagnostics.late", paintLateDiagnostics);
