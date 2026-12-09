/** The `autoresearch` looks: call headers, run results with the output tail, running benchmarks, logged experiments. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { AutoresearchTerm } from "../../tools/autoresearch";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Characters of a header argument shown. */
const ARG_CHARS = 100;
/** Output lines a collapsed run shows (its tail). */
const COLLAPSED_TAIL = 5;

function outputRows(cx: PaintContext, output: string, tail?: number): string[] {
	const lines = output.split("\n");
	const shown = tail !== undefined && lines.length > tail ? lines.slice(-tail) : lines;
	return shown.flatMap(line => wrap(cx.theme.fg("dim", replaceTabs(line)), cx.width));
}

function paintAutoresearch(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as AutoresearchTerm | undefined;
	const theme = cx.theme;
	const rows: string[] = [];
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const expanded = isExpanded(props);
	let headPrefixWidth = 2;
	if (term?.head) {
		let head = "";
		term.head.forEach((span, i) => {
			const text = i === term.head!.length - 1 && i > 0 ? truncate(span.t, ARG_CHARS) : span.t;
			head += span.s ? theme.style(span.s, text) : text;
		});
		if (term.head[0]?.t) headPrefixWidth = Math.min(cx.width, visibleWidth(term.head[0].t));
		rows.push(...wrap(head, cx.width));
	}
	const withToggles = (): Block => {
		if (!foldable || rows.length === 0) return { rows };
		const toggles: ToggleTarget[] = [
			{ row: 0, height: 1, col: 0, width: Math.max(1, headPrefixWidth), node, collapsed: expanded },
		];
		return { rows, toggles };
	};
	if (term?.run) {
		const run = term.run;
		rows.push(...wrap(theme.style(run.tone, `${run.status}${run.facts ? ` ${run.facts}` : ""}`), cx.width));
		if (run.output) rows.push(...outputRows(cx, run.output, expanded ? undefined : COLLAPSED_TAIL));
		if (expanded && run.fullOutputPath)
			rows.push(...wrap(theme.fg("warning", `Full output: ${run.fullOutputPath}`), cx.width));
		return withToggles();
	}
	if (term?.running) {
		rows.push(...wrap(theme.fg("warning", `Running ${term.running.elapsed}...`), cx.width));
		if (term.running.output) rows.push(...outputRows(cx, term.running.output));
		return withToggles();
	}
	if (term?.logged) {
		const logged = term.logged;
		let text = `${theme.style(logged.tone, logged.status)} ${theme.fg("muted", truncate(logged.description, ARG_CHARS))}`;
		if (logged.metric) text += ` ${theme.fg("accent", logged.metric)}`;
		if (logged.baseline) text += ` ${theme.fg("dim", `baseline ${logged.baseline}`)}`;
		if (logged.confidence) text += ` ${theme.fg("dim", `conf ${logged.confidence}`)}`;
		if (logged.deviations) text += ` ${theme.fg("warning", `deviations:${logged.deviations}`)}`;
		rows.push(...wrap(text, cx.width));
		return withToggles();
	}
	for (const child of node.children()) rows.push(...cx.paint(child, cx.width).rows);
	return withToggles();
}

const look = { paint: paintAutoresearch, margin: true };
defineToolLook("autoresearch", look);
// Results without a view (an empty init) still paint through this look.
for (const tool of ["init_experiment", "log_experiment", "run_experiment", "update_notes"]) defineToolLook(tool, look);
