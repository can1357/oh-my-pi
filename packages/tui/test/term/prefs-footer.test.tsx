/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The settings window's footer keycaps follow the theme's symbol preset:
 * the ascii preset spells keys out instead of drawing unicode keycaps.
 */
import { afterEach, expect, test } from "bun:test";
import type { UiNode } from "../../src";
import "../../src/term/painters/prefs";
import { renderBlock } from "../../src/term/render";
import { setKeyHintPlatform } from "../../src/theme/keys";
import { loadThemeJsonSync, loadThemeSync } from "../../src/theme/loader";
import { createTheme } from "../../src/theme/theme";

afterEach(() => setKeyHintPlatform(undefined));

test.each([
	[
		"ascii",
		"Enter/Space to change · Tab to jump sections · Left/Right to switch tabs · Type to search · Esc to close",
	],
	["unicode", "⏎/␣ to change · ⇥ to jump sections · ←/→ to switch tabs"],
] as const)("prefs footer in the %s preset reads %j", (preset, hint) => {
	setKeyHintPlatform("darwin");
	const row = (id: string) => ({ id, label: id, control: { k: "switch" as const, on: true } });
	const prefs = (
		<prefs
			title="Settings"
			page="a"
			pages={[
				{ id: "a", label: "A" },
				{ id: "b", label: "B" },
			]}
			sections={[
				{ id: "s1", title: "S1", rows: [row("x")] },
				{ id: "s2", title: "S2", rows: [row("y")] },
			]}
		/>
	) as UiNode;
	const { rows } = renderBlock(prefs, 120, { theme: loadThemeSync("dark", { symbolPreset: preset }), height: 20 });
	expect(Bun.stripANSI(rows.at(-2)!)).toContain(hint);
});

const sectionFocusFooter = (overrides: Record<string, string>): string => {
	setKeyHintPlatform("darwin");
	const theme = createTheme({ ...loadThemeJsonSync("dark"), symbols: { preset: "unicode", overrides } });
	const prefs = (
		<prefs
			title="Settings"
			page="a"
			pages={[{ id: "a", label: "A" }]}
			sections={[
				{ id: "s1", title: "S1", rows: [{ id: "x", label: "x", control: { k: "switch" as const, on: true } }] },
			]}
			term={{ sectionFocus: true }}
		/>
	) as UiNode;
	const { rows } = renderBlock(prefs, 120, { theme, height: 20 });
	return Bun.stripANSI(rows.at(-2)!);
};

test("prefs section-jump footer drops a key the theme blanked", () => {
	const footer = sectionFocusFooter({ "key.up": "" });
	expect(footer).toContain("↓ to jump sections · ⇥/⏎ to settings");
	expect(footer).not.toContain("/↓");
});

test("prefs section-jump footer drops the whole jump phrase when the theme blanks both arrows", () => {
	const footer = sectionFocusFooter({ "key.up": "", "key.down": "" });
	expect(footer).not.toContain("to jump sections");
	expect(footer).toContain("⇥/⏎ to settings · ←/→ to switch tabs");
});
