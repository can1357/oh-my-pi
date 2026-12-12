import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

/** Colors that tell ctrl+p segments apart, most preferred first. */
const SEGMENT_COLORS = [
	"accent",
	"success",
	"warning",
	"error",
	"mdCode",
	"mdLink",
	"syntaxString",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxNumber",
	"syntaxOperator",
	"syntaxVariable",
];

/** Distinct rendered colors, including the terminal default for picker tabs but not dock chips. */
export function segmentPalette(theme: Theme, count: number, terminalDefault: "include" | "skip" = "include"): string[] {
	const palette: string[] = [];
	const seen = new Set<string>();
	for (const color of SEGMENT_COLORS) {
		if (terminalDefault === "skip" && !theme.has(color)) continue;
		const sgr = theme.fgSgr(color);
		if (seen.has(sgr)) continue;
		seen.add(sgr);
		palette.push(color);
		if (palette.length >= count) break;
	}
	return palette.length > 0 ? palette : ["accent"];
}
