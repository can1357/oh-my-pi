import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as themeService from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

/**
 * The startup header is built once, while the auto theme may still be on its dark default guess.
 * When the terminal's OSC 11 reply later reports a light background, the header must repaint in
 * the light palette: a dark-palette accent is near-white and disappears on a light background.
 */

const DARK_TRUECOLOR = {
	truecolor: true,
	colors: 16_777_216,
	dark: true,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: true,
} as const;
// Auto theme resolves dark before the terminal's appearance reply arrives.
const initDarkGuess = () => themeService.initTheme({ dark: "dark", light: "light", capabilities: DARK_TRUECOLOR });

describe("InteractiveMode startup header after the terminal reports a light background", () => {
	const h = useModeHarness();
	beforeEach(initDarkGuess);
	afterEach(initDarkGuess);

	/** The transcript row showing `text`, with its escapes, painted in the active theme. */
	function renderedLine(text: string): string {
		const term = createTestTerminal(() => ({ main: h.mode.shell.transcript.nodes }), {
			columns: 120,
			rows: 200,
			theme: currentTheme(),
		});
		const line = term.rows().find(row => Bun.stripANSI(row).includes(text));
		term.dispose();
		if (line === undefined) throw new Error(`Expected a rendered row containing ${JSON.stringify(text)}`);
		return line;
	}

	it.each([
		{
			label: "the What's New heading",
			color: "accent",
			text: "What's New",
			show: () =>
				h.mode.showStartupChangelog({
					markdown: "## [9.9.9]\n\n### Fixed\n\n- Something",
					persistCurrentVersion: true,
					truncated: false,
					selectedEntries: 1,
					totalUnseenEntries: 1,
					latestVersion: "9.9.9",
					groups: [{ name: "Fixed", items: ["- Something"] }],
				}),
		},
		{
			label: "a config warning",
			color: "warning",
			text: "Warning: theme.dark names a missing theme",
			before: () => h.session.configWarnings.push("theme.dark names a missing theme"),
		},
	] as const)(
		"recolors $label",
		async (row: { color: "accent" | "warning"; text: string; before?: () => void; show?: () => void }) => {
			row.before?.();
			await h.mode.init();
			row.show?.();
			const dark = currentTheme().fgSgr(row.color);
			expect(renderedLine(row.text)).toContain(dark);

			expect(await themeService.setTerminalAppearance("light")).toBe(true);
			expect(themeService.getCurrentThemeName()).toBe("light");
			const light = currentTheme().fgSgr(row.color);
			expect(light).not.toBe(dark);

			const repainted = renderedLine(row.text);
			expect(repainted).toContain(light);
			expect(repainted).not.toContain(dark);
		},
	);
});
