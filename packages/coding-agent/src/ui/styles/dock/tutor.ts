import { defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TutorRow } from "../../dock/tutor";
import { termOf } from "../messages/fill";
import { terminalPaddingX } from "../terminal-padding";

const BAR_WIDTH = 18;

defineRolePainter("col", "omp.widget.tutor", (node, cx) => {
	const { rows } = termOf<{ rows: TutorRow[] }>(node);
	if (!rows) return EMPTY_BLOCK;
	const { width, theme } = cx;
	const pad = " ".repeat(terminalPaddingX());
	const available = Math.max(0, width - pad.length);
	const check = theme.symbols.symbol("checkbox.checked");
	let longest = 0,
		description = 0,
		mark = 0;
	for (const row of rows)
		if (row.kind === "skill") {
			longest = Math.max(longest, visibleWidth(row.name));
			description = Math.max(description, visibleWidth(row.description));
			if (row.reached) mark = 1 + visibleWidth(check);
		}
	// Two cells for focus, two gaps and three for the numeric level.
	const room = Math.max(0, available - 7 - mark);
	const labels = longest + BAR_WIDTH + description + 2 <= room;
	const cells = Math.min(BAR_WIDTH, Math.max(1, room - Math.min(longest, 10)));
	const nameWidth = Math.min(longest, Math.max(0, room - cells));
	function bar(value: number, n: number): string {
		const filled = Math.round(value * n);
		return theme.fg("accent", "━".repeat(filled)) + theme.fg("dim", "─".repeat(n - filled));
	}
	return {
		rows: rows.map(row => {
			let line: string;
			if (row.kind === "header") {
				const meta = ` · ${row.counts}`;
				const free = Math.max(0, available - 8 - row.label.length);
				const countWidth = visibleWidth(meta);
				const showCounts = free >= countWidth + 6;
				const budget = free - (showCounts ? countWidth : 0);
				const n = Math.min(BAR_WIDTH, Math.max(1, budget - Math.min(visibleWidth(row.name), 12)));
				line = `${theme.fg("accent", theme.style("strong", "Tutor"))} ${truncate(row.name, Math.max(0, budget - n))} ${bar(row.value, n)} ${row.label}${showCounts ? theme.fg("dim", meta) : ""}`;
			} else if (row.kind === "skill") {
				const name = truncate(row.name, nameWidth, "…", true);
				const prefix = row.focused ? theme.fg("accent", `› ${name}`) : `  ${name}`;
				line = `${prefix} ${bar(row.value, cells)} ${row.label}${row.reached ? ` ${theme.fg("success", check)}` : ""}${labels ? theme.fg("dim", `  ${row.description}`) : ""}`;
			} else
				line = theme.fg(
					row.kind === "heading" ? "muted" : "dim",
					`${row.kind === "evidence" ? "  " : ""}${row.name}`,
				);
			return truncate(pad + line, width);
		}),
	};
});
