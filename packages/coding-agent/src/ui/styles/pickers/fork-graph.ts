/**
 * Commit-style lane graphs in terminal rows, shared by the pickers that draw a conversation's branches (`/resume`
 * families, `/tree` branches): a row's lanes two cells apiece, its node in its lane, rails down the lanes running on.
 */
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { SessionFamilyShape, SessionGraphCell } from "../../../modes/view-model/overlays/session-families";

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
 * A row of a family's commit-style graph, two cells a lane: the session's node in its lane, rails down the
 * lanes still running, and a branch-out (`─┬─╮`) from the node to the lanes its forks open, each in the color
 * of the lane it opens. The current session's node is drawn strong.
 */
export function graphRow(theme: Theme, cells: readonly SessionGraphCell[], current: boolean, split = false): string {
	const symbols = theme.symbols;
	const horizontal = symbols.symbol("boxRound.horizontal");
	const node = cells.indexOf("node");
	let out = "";
	for (let lane = 0; lane < cells.length; lane++) {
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
	return out;
}

/** The lanes running on under a graph row, as wide as its graph: the guide of the line beneath it. */
export function laneGuide(theme: Theme, shape: SessionFamilyShape): string {
	let out = "";
	for (let lane = 0; lane < Math.max(shape.cells.length, shape.below.length); lane++) {
		out += shape.below[lane] ? `${theme.style(laneTone(lane), theme.symbols.symbol("boxRound.vertical"))} ` : "  ";
	}
	return out;
}
