import { defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TutorRow } from "../../dock/tutor";
import { termOf } from "../messages/fill";

const BAR_WIDTH = 18;

defineRolePainter("col", "omp.hud.tutor", (node, cx) => {
	const { rows } = termOf<{ rows: TutorRow[] }>(node);
	if (!rows) return EMPTY_BLOCK;
	const { width, theme } = cx;
	// Subskill bars start in one column: every name is padded to the longest, as far as the width allows.
	let longest = 0;
	for (const row of rows) if (row.kind === "skill") longest = Math.max(longest, visibleWidth(row.name));
	return {
		rows: rows.map(row => {
			if (!("value" in row)) return theme.fg(row.kind === "note" ? "dim" : "muted", truncate(row.name, width));
			const prefix = row.kind === "header" ? theme.fg("accent", "Tutor ") : "  ";
			const suffix = row.reached
				? `${row.label} ${theme.fg("success", theme.symbols.symbol("checkbox.checked"))}`
				: row.label;
			const room = Math.max(0, width - visibleWidth(prefix) - visibleWidth(suffix) - 2);
			const cells = Math.min(BAR_WIDTH, Math.floor(room / 2));
			const filled = Math.round(cells * row.value);
			const bar = theme.fg("accent", "━".repeat(filled)) + theme.fg("dim", "─".repeat(cells - filled));
			const name =
				row.kind === "skill"
					? truncate(row.name, Math.min(longest, room - cells), "…", true)
					: truncate(row.name, room - cells);
			return truncate(`${prefix}${name} ${bar} ${suffix}`, width);
		}),
	};
});
