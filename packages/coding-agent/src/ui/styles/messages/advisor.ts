/** Advisor notes (`card` `omp.advisor`): a header, then each note on a severity-tinted rail, capped while collapsed. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	clipSelection,
	offsetSelection,
	selectableSpanRow,
	type SelectionJoin,
	type SelectionRow,
	sliceSelection,
	trimmedEndCol,
} from "@oh-my-pi/pi-tui/term/selection";
import { replaceTabs, truncate, visibleWidth, type WrappedLines, wrapWithBreaks } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { AdvisorNote } from "../../../session/transcript/messages";
import { COLLAPSED_ADVISOR_NOTES, noteSource } from "../../transcript/messages/advisor-message";
import { termOf } from "./fill";

/** Widest a note's text runs. */
const NOTE_LINE_WIDTH = 110;

function severityColor(severity: AdvisorNote["severity"]): string {
	return severity === "blocker" ? "error" : severity === "concern" ? "warning" : "muted";
}

/** `text` wrapped at `first` cells for its first row and `rest` after, preserving soft-wrap join semantics. */
function wrapVarying(text: string, first: number, rest: number): WrappedLines {
	const head = wrapWithBreaks(text, first);
	if (head.rows.length <= 1) return head;
	const line = head.rows[0]!;
	const at = text.indexOf(line);
	if (at === -1) return wrapWithBreaks(text, rest);
	const after = text.slice(at + line.length);
	const tailText = after.trimStart();
	const hadSpace = after.length > tailText.length;
	const tail = wrapWithBreaks(tailText, rest);
	const tailHasContent = tail.rows.some(row => trimmedEndCol(row) > 0);
	return {
		rows: [line, ...tail.rows],
		breaks: [tailHasContent ? (hadSpace ? "space" : "none") : "newline", ...tail.breaks],
	};
}

function noteRows(theme: Theme, note: AdvisorNote, width: number): { rows: string[]; selection: SelectionRow[] } {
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
	const breaks: SelectionJoin[] = [];
	note.note
		.split("\n")
		.filter(paragraph => paragraph.trim())
		.forEach((paragraph, index) => {
			const wrapped = index === 0 ? wrapVarying(paragraph, first, rest) : wrapWithBreaks(paragraph, rest);
			lines.push(...wrapped.rows);
			breaks.push(...wrapped.breaks);
		});
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	lines.forEach((line, index) => {
		const row = `  ${rail} ${index === 0 ? `${badge}${age}${who}` : ""}${theme.fg("customMessageText", replaceTabs(line))}`;
		rows.push(row);
		selection.push(selectableSpanRow(quote, trimmedEndCol(row), breaks[index] ?? "newline"));
	});
	return { rows, selection };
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
	const headRow = truncate(`${tag} ${theme.fg("dim", meta.join(" · "))}`, inner);
	const rows = [headRow];
	const innerSelection: SelectionRow[] = [selectableSpanRow(0, trimmedEndCol(headRow))];
	const shown = term.expanded ? notes : notes.slice(0, COLLAPSED_ADVISOR_NOTES);
	const body: string[] = [];
	const bodySelection: SelectionRow[] = [];
	for (const note of shown) {
		const painted = noteRows(theme, note, inner);
		body.push(...painted.rows);
		bodySelection.push(...painted.selection);
	}
	const hidden = notes.length - shown.length;
	if (hidden > 0) {
		const railGlyph = theme.symbols.symbol("advisor.rail");
		const rail = theme.fg("dim", railGlyph);
		const quote = visibleWidth(`  ${railGlyph} `);
		const row = `  ${rail} ${theme.fg("dim", `… +${hidden} more ${hidden === 1 ? "note" : "notes"}`)}`;
		body.push(row);
		bodySelection.push(selectableSpanRow(quote, trimmedEndCol(row)));
	}
	const cap = term.expanded ? 0 : Math.max(0, Math.floor(term.collapsedLines ?? 0));
	const keptBody = cap > 0 ? body.slice(0, cap) : body;
	const keptSelection = cap > 0 ? sliceSelection(bodySelection, 0, cap) : bodySelection;
	rows.push(...keptBody.map(line => truncate(line, inner)));
	innerSelection.push(...clipSelection(keptSelection, inner));
	return {
		rows: rows.map(row => ` ${row}`),
		selection: offsetSelection(innerSelection, 0, 1),
	};
}

defineRolePainter("card", "omp.advisor", paintAdvisor);
