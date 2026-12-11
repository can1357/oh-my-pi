/**
 * Commit-style lane graphs in terminal rows, shared by the pickers that draw a conversation's branches (`/resume`
 * families, `/tree` branches): a row's lanes two cells apiece, its node in its lane, rails down the lanes running on.
 */
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import {
	type LaneWindow,
	laneWindow,
	type SessionFamilyShape,
	type SessionGraphCell,
} from "../../../modes/view-model/overlays/session-families";

/** Lane colors of an unfolded family's graph, cycled left to right as a git graph colors its branches. */
const LANE_TONES = ["accent", "success", "warning"] as const;

function laneTone(lane: number): (typeof LANE_TONES)[number] {
	return LANE_TONES[lane % LANE_TONES.length]!;
}

const GRAPH_GLYPHS: Readonly<Record<Exclude<SessionGraphCell, "node" | "rail" | "blank">, string>> = {
	across: "boxRound.horizontal",
	cross: "boxSharp.cross",
	tee: "boxSharp.teeDown",
	corner: "boxRound.topRight",
};

/**
 * The lanes of a terminal graph that fit `room` cells: all of them when they fit, else as many as fit beside the
 * `…` columns standing for the lanes left off either side, centered on the `focus` lane (the selected row's).
 */
export function termLaneWindow(lanes: number, focus: number, room: number): LaneWindow {
	return laneWindow(lanes, focus, lanes * 2 <= room ? lanes : Math.floor((room - 4) / 2));
}

/** The `…` column of lanes a window leaves off: lit where the row draws anything there. */
function elided(theme: Theme, cells: readonly (SessionGraphCell | boolean)[], from: number, to: number): string {
	for (let lane = from; lane < Math.min(to, cells.length); lane++)
		if (cells[lane] && cells[lane] !== "blank") return `${theme.style("dim", theme.symbols.ellipsis)} `;
	return "  ";
}

/**
 * A row of a family's commit-style graph, two cells a lane: the session's node in its lane, rails down the
 * lanes still running, and a branch-out (`─┬─╮`) from the node to the lanes its forks open, each in the color
 * of the lane it opens. The current session's node is drawn strong. A `window` draws only its lanes, the lanes
 * off either side as one `…` column each.
 */
export function graphRow(
	theme: Theme,
	cells: readonly SessionGraphCell[],
	current: boolean,
	split = false,
	window?: LaneWindow,
): string {
	const symbols = theme.symbols;
	const horizontal = symbols.symbol("boxRound.horizontal");
	const node = cells.indexOf("node");
	const first = window?.start ?? 0;
	const last = Math.min(cells.length, window?.end ?? cells.length);
	let out = first > 0 ? elided(theme, cells, 0, first) : "";
	for (let lane = first; lane < last; lane++) {
		const cell = cells[lane]!;
		// The branch-out right of the node takes the color of the next lane it opens.
		let opens = lane + 1;
		while (opens < cells.length && cells[opens] !== "tee" && cells[opens] !== "corner") opens++;
		const spanTone = laneTone(opens < cells.length ? opens : lane);
		let glyph: string;
		if (cell === "node") {
			// A split is drawn hollow: it is context, not a session to resume.
			const bullet = symbols.symbol(split ? "status.shadowed" : "format.bullet");
			glyph = theme.style(current ? "accent strong" : laneTone(lane), bullet);
		} else if (cell === "rail") glyph = theme.style(laneTone(lane), symbols.symbol("boxRound.vertical"));
		else if (cell === "blank") glyph = " ";
		else
			glyph = theme.style(
				cell === "tee" || cell === "corner" ? laneTone(lane) : spanTone,
				symbols.symbol(GRAPH_GLYPHS[cell]),
			);
		const joined = lane >= node && opens < cells.length;
		out += `${glyph}${joined ? theme.style(spanTone, horizontal) : " "}`;
	}
	if (window && cells.length > window.end) out += elided(theme, cells, window.end, cells.length);
	return out;
}

/** The lanes running on under a graph row, as wide as its graph: the guide of the line beneath it, in `window`. */
export function laneGuide(theme: Theme, shape: SessionFamilyShape, window?: LaneWindow): string {
	const width = Math.max(shape.cells.length, shape.below.length);
	const first = window?.start ?? 0;
	const last = Math.min(width, window?.end ?? width);
	let out = first > 0 ? elided(theme, shape.below, 0, first) : "";
	for (let lane = first; lane < last; lane++) {
		out += shape.below[lane] ? `${theme.style(laneTone(lane), theme.symbols.symbol("boxRound.vertical"))} ` : "  ";
	}
	if (window && width > window.end) out += elided(theme, shape.below, window.end, width);
	return out;
}
