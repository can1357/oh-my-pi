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

/** The six series colors Tern computes from {@link FIGURE_SERIES_CSS} for a theme whose accent is `accent`. */
function sheetSeries(accent: string): string[] {
	const declared = new Map([...FIGURE_SERIES_CSS.matchAll(/--fig-c(\d):([^;}]+)/g)].map(m => [Number(m[1]), m[2]!]));
	const base = hexToOklch(accent);
	const hue = Number.isFinite(base.h) ? base.h : 0;
	return [1, 2, 3, 4, 5, 6].map(i => {
		const value = declared.get(i) ?? "";
		if (value.startsWith("var(--omp-accent")) return accent;
		const turned = /^oklch\(from var\(--fig-c1\) l max\(c,([\d.]+)\) calc\(h \+ (\d+)\)\)$/.exec(value);
		if (!turned) throw new Error(`--fig-c${i}: ${value}`);
		return oklchToHex({ l: base.l, c: Math.max(base.c, Number(turned[1])), h: (hue + Number(turned[2])) % 360 });
	});
}

describe("Tern figure series sheet", () => {
	// Tern took `--c1`…`--c6` from the theme's six syntax colors, which repeat in 41 built-in themes (titanium drew
	// series 1 and 4 in one blue); the sheet turns the accent instead.
	it("gives six visibly distinct series colors in every built-in theme", () => {
		const close = Object.keys(builtinThemes()).filter(name => {
			const colors = sheetSeries(loadThemeSync(name).hex("accent"));
			return colors.some((color, at) => colors.slice(at + 1).some(other => oklabDistance(color, other) < 0.05));
		});
		expect(close).toEqual([]);
	});
});
