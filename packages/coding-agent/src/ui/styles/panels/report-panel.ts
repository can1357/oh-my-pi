/** The report panel: a titled box with its scrolled body and key hint, cut to the panel's rows. */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { boxRows, termOf } from "./common";

/** How far the report body scrolls: written by each terminal paint, read by the panel's scroll handlers. */
export interface ReportGeometry {
	/** Largest body offset that still fills the viewport (0 when the body fits). */
	maxOffset: number;
}

interface ReportTerm {
	readonly title: string;
	readonly closeKey: string;
	readonly offset: number;
	readonly maxRows?: number;
	readonly geometry?: ReportGeometry;
	readonly scrollBy: (delta: number) => void;
}

/** Rows around the body: top border, blank, blank, hint, bottom border. */
const CHROME = 5;

defineRolePainter("col", "omp.report", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 6) return EMPTY_BLOCK;
	const term = termOf<ReportTerm>(node);
	const inner = cx.width - 4;
	const body = node.children().find(child => child.key() === "body");
	const viewport = term.maxRows === undefined ? Number.POSITIVE_INFINITY : Math.max(1, term.maxRows - CHROME);
	let rows = body ? [...cx.paint(body, inner).rows] : [];
	const overflow = rows.length > viewport;
	let maxOffset = 0;
	if (overflow) {
		// The scrollbar takes the last column; the body gets every column before it.
		rows = body ? [...cx.paint(body, inner - 1).rows] : [];
		const total = rows.length;
		maxOffset = total - viewport;
		const start = Math.max(0, Math.min(term.offset ?? 0, maxOffset));
		const thumb = Math.max(1, Math.floor((viewport * viewport) / total));
		const at = Math.round((start / maxOffset) * (viewport - thumb));
		rows = rows.slice(start, start + viewport).map((row, i) => {
			const bar = i >= at && i < at + thumb ? theme.fg("accent", "█") : theme.fg("dim", "│");
			return `${row}${" ".repeat(Math.max(0, inner - 1 - visibleWidth(row)))}${bar}`;
		});
	}
	if (term.geometry) term.geometry.maxOffset = maxOffset;
	const hint = `${overflow ? "PgUp/PgDn scroll · " : ""}${term.closeKey ?? "Esc"} to close`;
	const content = ["", ...rows, "", theme.fg("muted", hint)];
	const box = boxRows(theme, (term.title ?? "").replace(/\s*\n\s*/g, " "), content, cx.width);
	const shown = term.maxRows === undefined ? box : box.slice(0, Math.max(0, term.maxRows));
	return overflow
		? { rows: shown, hits: [{ row: 2, col: 0, width: cx.width, height: rows.length, node }] }
		: { rows: shown };
});

defineRoleWidget("col", "omp.report", {
	mouse(node, mouse) {
		if (mouse.action !== "press") return false;
		const { scrollBy } = termOf<ReportTerm>(node);
		if (!scrollBy) return false;
		if (mouse.button === "wheel-up") scrollBy(-1);
		else if (mouse.button === "wheel-down") scrollBy(1);
		else return false;
		return true;
	},
});
