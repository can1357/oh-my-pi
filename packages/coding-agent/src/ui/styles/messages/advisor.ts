/** Advisor notes (`card` `omp.advisor`): a header, then each note on a severity-tinted rail, capped while collapsed. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext, type ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { AdvisorNote } from "../../../session/transcript/messages";
import { COLLAPSED_ADVISOR_NOTES, noteSource } from "../../transcript/messages/advisor-message";
import { propsOf, termOf } from "./fill";

/** Widest a note's text runs. */
const NOTE_LINE_WIDTH = 110;

function severityColor(severity: AdvisorNote["severity"]): string {
	return severity === "blocker" ? "error" : severity === "concern" ? "warning" : "muted";
}

/** `text` wrapped at `first` cells for its first row and `rest` after. */
function wrapVarying(text: string, first: number, rest: number): string[] {
	const head = wrap(text, first);
	if (head.length <= 1) return head;
	const line = head[0]!;
	const at = text.indexOf(line);
	if (at === -1) return wrap(text, rest);
	return [line, ...wrap(text.slice(at + line.length).trimStart(), rest)];
}

function noteRows(theme: Theme, note: AdvisorNote, width: number): string[] {
	const symbols = theme.symbols;
	const color = severityColor(note.severity);
	const badge = note.severity
		? `${theme.fg(color, `${symbols.symbol("format.bracketLeft")}${note.severity}${symbols.symbol("format.bracketRight")}`)} `
		: "";
	const source = noteSource(note);
	const who = source ? `${theme.fg("dim", `[${replaceTabs(source)}]`)} ` : "";
	const age = note.turnsAgo !== undefined ? `${theme.fg("dim", `T-${note.turnsAgo}`)} ` : "";
	const railGlyph = symbols.symbol("advisor.rail");
	const rail = theme.fg(color, railGlyph);
	const quote = visibleWidth(`  ${railGlyph} `);
	const room = Math.min(NOTE_LINE_WIDTH, width);
	const first = Math.max(10, room - quote - visibleWidth(badge) - visibleWidth(age) - visibleWidth(who));
	const rest = Math.max(10, room - quote);
	const lines: string[] = [];
	note.note
		.split("\n")
		.filter(paragraph => paragraph.trim())
		.forEach((paragraph, index) =>
			lines.push(...(index === 0 ? wrapVarying(paragraph, first, rest) : wrap(paragraph, rest))),
		);
	return lines.map(
		(line, index) =>
			`  ${rail} ${index === 0 ? `${badge}${age}${who}` : ""}${theme.fg("customMessageText", replaceTabs(line))}`,
	);
}

function paintAdvisor(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const term = termOf<{ notes: readonly AdvisorNote[]; expanded: boolean; collapsedLines?: number }>(node);
	const notes = term.notes ?? [];
	const inner = Math.max(1, cx.width - 2);
	const blockers = notes.filter(note => note.severity === "blocker").length;
	const meta = [`${notes.length} ${notes.length === 1 ? "note" : "notes"}`];
	if (blockers > 0) meta.push(theme.fg("error", `${blockers} blocker${blockers === 1 ? "" : "s"}`));
	const tag = theme.fg("customMessageLabel", `\x1b[1m${theme.symbols.symbol("status.info")} Advisor\x1b[22m`);
	const rows = [truncate(`${tag} ${theme.fg("dim", meta.join(" · "))}`, inner)];
	const shown = term.expanded ? notes : notes.slice(0, COLLAPSED_ADVISOR_NOTES);
	const body: string[] = [];
	for (const note of shown) body.push(...noteRows(theme, note, inner));
	const hidden = notes.length - shown.length;
	let hasMoreHint = false;
	if (hidden > 0) {
		const rail = theme.fg("dim", theme.symbols.symbol("advisor.rail"));
		body.push(`  ${rail} ${theme.fg("dim", `… +${hidden} more ${hidden === 1 ? "note" : "notes"}`)}`);
		hasMoreHint = true;
	}
	const cap = term.expanded ? 0 : Math.max(0, Math.floor(term.collapsedLines ?? 0));
	if (cap > 0 && body.length > cap) {
		body.length = cap;
		hasMoreHint = false;
	}
	rows.push(...body.map(line => truncate(line, inner)));
	const paintedRows = rows.map(row => ` ${row}`);
	const collapsible = propsOf<{ collapsible?: boolean }>(node).collapsible === true;
	if (!collapsible) return { rows: paintedRows };
	const toggles: ToggleTarget[] = [{ row: 0, height: 1, node, collapsed: Boolean(term.expanded) }];
	if (!term.expanded && hasMoreHint && paintedRows.length > 1) {
		toggles.push({ row: paintedRows.length - 1, height: 1, node, collapsed: false });
	}
	return { rows: paintedRows, toggles };
}

defineRolePainter("card", "omp.advisor", paintAdvisor);
