import { describe, expect, it } from "bun:test";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { builtinThemes, loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { ForegroundKey } from "@oh-my-pi/pi-tui/theme/schema";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { hexToOklch, oklabDistance, oklchToHex } from "@oh-my-pi/pi-utils";
import { FIGURE_SERIES_CSS, figurePalette } from "../../../../src/ui/transcript/figures/svg";

function series(theme: Theme): string[] {
	const palette = figurePalette(theme);
	return [1, 2, 3, 4, 5, 6].map(i => palette[`c${i}`]!);
}

/** Every theme key series colors may come from. */
const SOURCE_KEYS: readonly ForegroundKey[] = [
	"accent",
	"borderAccent",
	"success",
	"warning",
	"error",
	"mdLink",
	"mdHeading",
	"mdCode",
	"mdListBullet",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"customMessageLabel",
];

describe("figure series colors", () => {
	// Regression (#22605): `c1`…`c6` were fixed UI keys, so themes with `borderAccent` = `accent` (mahogany, onyx,
	// …) drew the first two series of a stacked bar, and their legend dots, in one color.
	it("are six distinct colors in every built-in theme", () => {
		const repeated = Object.keys(builtinThemes()).filter(name => new Set(series(loadThemeSync(name))).size < 6);
		expect(repeated).toEqual([]);
	});

	it("keep the theme's own colors in order, skipping repeats", () => {
		const mahogany = loadThemeSync("mahogany");
		expect(series(mahogany).slice(0, 2)).toEqual([mahogany.hex("accent"), mahogany.hex("success")]);
	});

	it("derive distinct colors when every source key shares one color", () => {
		const base = builtinThemes().mahogany!;
		const colors = { ...base.colors };
		for (const key of SOURCE_KEYS) colors[key] = "#d9ad4c";
		const derived = series(createTheme({ ...base, colors }));
		expect(derived[0]).toBe("#d9ad4c");
		expect(new Set(derived).size).toBe(6);
	});
});

/** The six series colors Tern computes from {@link FIGURE_SERIES_CSS} for a figure whose accent is `accent`. */
function sheetSeries(accent: string): string[] {
	const declared = new Map([...FIGURE_SERIES_CSS.matchAll(/--fig-c(\d):([^;}]+)/g)].map(m => [Number(m[1]), m[2]!]));
	const base = hexToOklch(accent);
	const hue = Number.isFinite(base.h) ? base.h : 0;
	return [1, 2, 3, 4, 5, 6].map(i => {
		const value = declared.get(i) ?? "";
		if (value === "var(--fig-accent)") return accent;
		const turned =
			/^oklch\(from var\(--fig-c1\) clamp\(([\d.]+),l,([\d.]+)\) max\(c,([\d.]+)\) calc\(h \+ (\d+)\)\)$/.exec(
				value,
			);
		if (!turned) throw new Error(`--fig-c${i}: ${value}`);
		const [low, high, chroma, turn] = turned.slice(1).map(Number) as [number, number, number, number];
		return oklchToHex({
			l: Math.min(high, Math.max(low, base.l)),
			c: Math.max(base.c, chroma),
			h: (hue + turn) % 360,
		});
	});
}

/** Whether two of `colors` are less than OKLab 0.05 apart: hard to tell apart in a chart. */
function crowded(colors: readonly string[]): boolean {
	return colors.some((color, at) => colors.slice(at + 1).some(other => oklabDistance(color, other) < 0.05));
}

describe("Tern figure series sheet", () => {
	// Tern took `--c1`…`--c6` from the theme's six syntax colors, which repeat in 41 built-in themes (titanium drew
	// series 1 and 4 in one blue); the sheet turns the accent instead.
	it("gives six visibly distinct series colors in every built-in theme", () => {
		const close = Object.keys(builtinThemes()).filter(name =>
			crowded(sheetSeries(loadThemeSync(name).hex("accent"))),
		);
		expect(close).toEqual([]);
	});

	it("keeps series apart for a white or black accent, which a Tern CSS theme may set", () => {
		expect(["#ffffff", "#000000", "#f0f0f0", "#101010"].filter(accent => crowded(sheetSeries(accent)))).toEqual([]);
	});
});
