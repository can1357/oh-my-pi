/**
 * The approval prompt in the terminal: a box titled with the call (and its
 * countdown), up to eight detail rows (accented, segments tinted, a
 * scrollbar when they overflow), the choices (`❯` and the choice's tone on
 * the selected one), a rule, and the dim key hints.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { defineRoleWidget, wheelStep } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspItemProps, TspListProps, TspTextProps } from "@oh-my-pi/pi-wire";
import { bindingGlyph, boxRows, keyLabels, plainText, propsOf, selectNavGlyphs, termOf } from "./common";
import { fillRow } from "../messages/fill";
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
	readonly onWheel?: (delta: number, maxOffset: number) => void;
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
	const layout = (width: number) => entries.flatMap(entry => (entry.wraps ? wrap(entry.text, width) : [entry.text]));
	let lines = layout(inner);
	if (lines.length > DETAIL_ROWS) lines = layout(inner - 1);
	const maxOffset = Math.max(0, lines.length - DETAIL_ROWS);
	const content: string[] = [];
	if (lines.length === 0) content.push("");
	else if (lines.length <= DETAIL_ROWS)
		for (const line of lines) content.push(truncate(line, inner, theme.symbols.ellipsis));
	else {
		const start = Math.max(0, Math.min(term.offset ?? 0, lines.length - DETAIL_ROWS));
		const thumb = Math.max(1, Math.floor((DETAIL_ROWS * DETAIL_ROWS) / lines.length));
		const at = Math.round((start / (lines.length - DETAIL_ROWS)) * (DETAIL_ROWS - thumb));
		lines.slice(start, start + DETAIL_ROWS).forEach((line, i) => {
			const bar = i >= at && i < at + thumb ? theme.fg("accent", "█") : theme.fg("muted", "│");
			content.push(`${padTo(truncate(line, inner - 1, theme.symbols.ellipsis), inner - 1)}${bar}`);
		});
	}
	const choices = findNode(node, child => child.key() === "choices");
	const selected = choices ? propsOf<TspListProps>(choices).selected : undefined;
	const hoveredChoice = choices ? cx.hovered(choices)?.item : undefined;
	const hoveredAct = cx.hovered(node)?.act;
	const choiceHits: Hit[] = [];
	for (const choice of choices?.children() ?? []) {
		const props = propsOf<TspItemProps & { tone?: string }>(choice);
		let label = plainText(props.label);
		const id = choice.key();
		if (id === "deny" && term.drafting && !term.strict) label = "Deny and send message";
		let line =
			id === selected
				? theme.style(
						"strong",
						theme.fg(
							props.tone === "error" ? "error" : "accent",
							`${theme.symbols.symbol("nav.cursor")} ${label}`,
						),
					)
				: `  ${label}`;
		if (hoveredChoice !== undefined && id === hoveredChoice) {
			line = fillRow(theme, "selectedBg", truncate(line, inner, theme.symbols.ellipsis), inner);
		}
		if (choices && id !== undefined) {
			choiceHits.push({ row: 1 + content.length, col: 1, width: cx.width - 2, height: 1, node: choices, item: id });
		}
		content.push(line);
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
	const expandIndex = term.expandable ? hints.length : -1;
	if (term.expandable) hints.push(`${expandKeyLabel(theme)} ${term.expanded ? "less" : "details"}`);
	// A draft holds the keys: no scrolling, and typing already steers.
	if (!term.drafting) {
		if (lines.length > DETAIL_ROWS)
			hints.push(
				`${bindingGlyph("tui.select.pageUp", "pageUp", theme)}/${bindingGlyph("tui.select.pageDown", "pageDown", theme)} scroll`,
			);
		if (term.draftHost && !term.strict) hints.push("type to deny and steer");
	}
	let expandHit: Hit | undefined;
	const fullHints = hints.join(" · ");
	const ellipsis = theme.symbols.ellipsis;
	let hintRow = truncate(theme.fg("dim", fullHints), inner, ellipsis);
	if (expandIndex >= 0) {
		const before = hints.slice(0, expandIndex).join(" · ");
		const startCol = expandIndex > 0 ? visibleWidth(before) + 3 : 0;
		const segment = hints[expandIndex]!;
		const segWidth = visibleWidth(segment);
		const maxHintEnd = visibleWidth(fullHints) > inner ? Math.max(0, inner - visibleWidth(ellipsis)) : inner;
		if (startCol + segWidth <= maxHintEnd) {
			const hintsRow = 1 + content.length + 1;
			expandHit = { row: hintsRow, col: 2 + startCol, width: segWidth, height: 1, node, act: "expand" };
			if (hoveredAct === "expand") {
				const rendered = hints
					.map((part, idx) =>
						idx === expandIndex ? theme.bg("selectedBg", theme.fg("accent", part)) : theme.fg("dim", part),
					)
					.join(theme.fg("dim", " · "));
				hintRow = truncate(rendered, inner, ellipsis);
			}
		}
	}
	const box = theme.symbols.box;
	const rows = boxRows(theme, term.title ?? "", [...content, "\u0000", hintRow], cx.width);
	const ruleAt = rows.findIndex(row => row.includes("\u0000"));
	rows[ruleAt] = theme.fg("border", `${box.teeRight}${box.horizontal.repeat(cx.width - 2)}${box.teeLeft}`);
	const hits: Hit[] = [
		{ row: 0, col: 0, width: cx.width, height: rows.length, node, maxOffset },
		...choiceHits,
		...(expandHit ? [{ ...expandHit, maxOffset }] : []),
	];
	return { rows, hits };
});

defineRoleWidget("col", "omp.editor.ask.approval", {
	mouse(node, mouse, _at, cx, hit) {
		const step = wheelStep(mouse);
		if (step !== 0) {
			const maxOffset = hit.maxOffset ?? 0;
			if (maxOffset > 0) termOf<ApprovalTerm>(node).onWheel?.(step, maxOffset);
			return true;
		}
		if (mouse.action === "press" && mouse.button === "left" && hit.act) {
			cx.emit({ type: "action", key: cx.keypath, act: hit.act, mods: mouse.mods });
			return true;
		}
		return true;
	},
});

defineRoleWidget("list", "omp.approval.choices", {
	mouse(node, mouse, _at, cx, hit) {
		if (mouse.action === "press" && mouse.button === "left" && hit.item !== undefined) {
			const props = propsOf<TspListProps>(node);
			if (hit.item === props.selected) cx.emit({ type: "activate", key: cx.keypath, item: hit.item });
			else cx.emit({ type: "select", key: cx.keypath, item: hit.item });
			return true;
		}
		return false;
	},
});
