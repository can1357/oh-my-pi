import { expect, test } from "bun:test";
import { relativeLuminance } from "@oh-my-pi/pi-utils";
import { loadTheme, loadThemeJson } from "@oh-my-pi/pi-tui/theme/loader";
import { resolveColorValue } from "@oh-my-pi/pi-tui/theme/theme";

/** WCAG contrast ratio between two resolved colors. */
function contrastRatio(foreground: string | number, background: string | number, label: string): number {
	const foregroundLuminance = relativeLuminance(foreground);
	const backgroundLuminance = relativeLuminance(background);
	if (foregroundLuminance === undefined || backgroundLuminance === undefined) {
		throw new Error(`${label} has an invalid foreground or background color`);
	}
	return (
		(Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
		(Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
	);
}

/** A theme loaded at truecolor plus its resolved `export.pageBg`. */
async function themeWithPageBg(name: string) {
	const [theme, themeJson] = await Promise.all([loadTheme(name, { depth: "truecolor" }), loadThemeJson(name)]);
	const pageBgToken = themeJson.export?.pageBg;
	if (pageBgToken === undefined) throw new Error(`${name} does not define export.pageBg`);
	const pageBg = resolveColorValue(pageBgToken, themeJson.vars ?? {});
	if (typeof pageBg !== "string") throw new Error(`${name} export.pageBg is not an RGB color`);
	return { theme, pageBg };
}

/**
 * The fence border paints the whole ```lang / ```start:end:path info line, so it carries navigation
 * info and must stay legible against the page background, not sink into a near-background surface tone.
 * These themes once pinned mdCodeBlockBorder to such a tone; 2.4 sits just below Nord's 2.43:1 minimum.
 */
test.each(["dark", "dark-catppuccin", "dark-nord", "dark-eclipse", "dark-retro"])(
	"%s: mdCodeBlockBorder is legible against the theme page background",
	async name => {
		const { theme, pageBg } = await themeWithPageBg(name);
		expect(contrastRatio(theme.hex("mdCodeBlockBorder"), pageBg, name)).toBeGreaterThanOrEqual(2.4);
	},
);

test("Obsidian task instructions and usage limits remain readable on their backgrounds", async () => {
	const { theme, pageBg } = await themeWithPageBg("obsidian");
	for (const [name, background] of [
		["task/page", pageBg],
		["usage/status", theme.hex("statusLineBg")],
	]) {
		expect(contrastRatio(theme.hex("muted"), background, "Obsidian"), name).toBeGreaterThanOrEqual(4.5);
	}
});
