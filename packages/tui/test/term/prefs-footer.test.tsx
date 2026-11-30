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
import { loadThemeSync } from "../../src/theme/loader";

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
