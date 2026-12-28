import { describe, expect, it } from "bun:test";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { builtinThemes, loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { ForegroundKey } from "@oh-my-pi/pi-tui/theme/schema";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { figurePalette } from "../../../../src/ui/transcript/figures/svg";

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
