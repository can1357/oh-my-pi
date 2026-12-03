/**
 * The approval prompt in the terminal: a box titled with the call (and its
 * countdown), scrollable detail rows (accented, segments tinted, a
 * scrollbar when they overflow), the choices (`❯` and the choice's tone on
 * the selected one), a rule, and the dim key hints.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { padTo, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspItemProps, TspListProps, TspTextProps } from "@oh-my-pi/pi-wire";
import { bindingGlyph, boxRows, keyLabels, plainText, propsOf, selectNavGlyphs, termOf } from "./common";
import { findNode } from "../../node-tree";
import { appApproveKeys } from "../../../config/keybindings/matchers";
import { expandKeyLabel } from "../../keys/hints";

const DETAIL_ROWS = 8;

interface ApprovalTerm {
	readonly title: string;
	readonly drafting: boolean;
	readonly draftHost: boolean;
	/** Only a click, the approve keys and cancel answer; Enter never sends the draft. */
	readonly strict: boolean;
	readonly expandable: boolean;
	readonly expanded: boolean;
	readonly offset: number;
	readonly detailRows?: number;
	readonly focusLine?: number;
}

defineRolePainter("col", "omp.editor.ask.approval", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 8) return EMPTY_BLOCK;
	const inner = cx.width - 4;
	const term = termOf<ApprovalTerm>(node);
	const details = findNode(node, child => child.key() === "details");
	const entries = (details?.children() ?? []).map((line: UiNode) => {
		const props = propsOf<TspTextProps>(line);
		const text = props.spans ? styledText(theme, props.spans) : theme.fg("accent", props.text ?? "");
		return { text, wraps: props.truncate === undefined };
	});
	// Whole details (no truncation) wrap: they scroll by row.
	const layout = (width: number): { lines: string[]; focusRow?: number } => {
		const lines: string[] = [];
		let focusRow: number | undefined;
		for (const [index, entry] of entries.entries()) {
			if (index === term.focusLine) focusRow = lines.length;
			lines.push(...(entry.wraps ? wrap(entry.text, width) : [entry.text]));
		}
		return { lines, focusRow };
	};
	const choices = findNode(node, child => child.key() === "choices");
	const choiceCount = choices?.children().length ?? 0;
	const targetDetailRows = term.detailRows ?? DETAIL_ROWS;
	const detailCap =
		cx.height === undefined
			? targetDetailRows
			: Math.max(1, Math.min(targetDetailRows, cx.height - (4 + choiceCount)));
	let laid = layout(inner);
	if (laid.lines.length > detailCap) laid = layout(inner - 1);
	const { lines, focusRow } = laid;
	const content: string[] = [];
	if (lines.length === 0) content.push("");
	else if (lines.length <= detailCap)
		for (const line of lines) content.push(truncate(line, inner, theme.symbols.ellipsis));
	else {
		const lead = Math.min(2, detailCap - 1);
		const baseOffset = focusRow !== undefined && focusRow >= detailCap ? Math.max(0, focusRow - lead) : 0;
		const start = Math.max(0, Math.min(baseOffset + (term.offset ?? 0), lines.length - detailCap));
		const thumb = Math.max(1, Math.floor((detailCap * detailCap) / lines.length));
		const at = Math.round((start / (lines.length - detailCap)) * (detailCap - thumb));
		lines.slice(start, start + detailCap).forEach((line, i) => {
			const bar = i >= at && i < at + thumb ? theme.fg("accent", "█") : theme.fg("muted", "│");
			content.push(`${padTo(truncate(line, inner - 1, theme.symbols.ellipsis), inner - 1)}${bar}`);
		});
	}
	const selected = choices ? propsOf<TspListProps>(choices).selected : undefined;
	for (const choice of choices?.children() ?? []) {
		const props = propsOf<TspItemProps & { tone?: string }>(choice);
		let label = plainText(props.label);
		const id = choice.key();
		if (id === "deny" && term.drafting && !term.strict) label = "Deny and send message";
		if (id === selected)
			content.push(
				theme.style(
					"strong",
					theme.fg(props.tone === "error" ? "error" : "accent", `${theme.symbols.symbol("nav.cursor")} ${label}`),
				),
			);
		else content.push(`  ${label}`);
	}
	const approve = `${keyLabels(theme, appApproveKeys())} approve`;
	const deny = `${bindingGlyph("tui.select.cancel", "escape", theme)} deny`;
	// Strict: Enter and the arrows answer nothing, so only the approve and deny keys are hinted.
	const hints = term.strict
		? [approve, deny]
		: term.drafting
			? [`${bindingGlyph("tui.input.submit", "enter", theme)} deny and send`, approve, deny]
			: [
					`${selectNavGlyphs(theme)} choose`,
					`${bindingGlyph("tui.select.confirm", "enter", theme)} select`,
					approve,
					deny,
				];
	if (term.expandable) hints.push(`${expandKeyLabel(theme)} ${term.expanded ? "less" : "details"}`);
	// A draft holds the keys: no scrolling, and typing already steers.
	if (!term.drafting) {
		if (lines.length > detailCap)
			hints.push(
				`${bindingGlyph("tui.select.pageUp", "pageUp", theme)}/${bindingGlyph("tui.select.pageDown", "pageDown", theme)} scroll`,
			);
		if (term.draftHost && !term.strict) hints.push("type to deny and steer");
	}
	const box = theme.symbols.box;
	const rows = boxRows(
		theme,
		term.title ?? "",
		[...content, "\u0000", truncate(theme.fg("dim", hints.join(" · ")), inner, theme.symbols.ellipsis)],
		cx.width,
	);
	const ruleAt = rows.findIndex(row => row.includes("\u0000"));
	rows[ruleAt] = theme.fg("border", `${box.teeRight}${box.horizontal.repeat(cx.width - 2)}${box.teeLeft}`);
	return { rows, fittable: cx.height === undefined || rows.length <= cx.height };
});
