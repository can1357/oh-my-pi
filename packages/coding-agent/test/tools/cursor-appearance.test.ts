import { expect, it } from "bun:test";
import { builtinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { MAIN_AGENT_ID } from "../../src/registry/agent-hub-types";
import { cursorAppearance, cursorSlot } from "../../src/tools/cursor-appearance";

it("keeps six distinct palettes for repeated card colors and rematches them when the theme changes", () => {
	const saved = currentTheme();
	const base = builtinThemes().mahogany!;
	const ids = Array.from({ length: 7 }, (_, i) => `CursorPalette${i}`);
	const assigned = ids.map(id => cursorSlot(id)!);
	const slots = assigned.slice(0, 6).sort((a, b) => (a % 6) - (b % 6));
	const colors = {
		...base.colors,
		subagent1: "#46da36",
		subagent2: "#344dfa",
		subagent3: "#808080",
		subagent4: "#808080",
		subagent5: "#808080",
		subagent6: "#808080",
	};
	try {
		setCurrentTheme(createTheme({ ...base, colors }));
		const palettes = slots.map(slot => cursorAppearance(slot, false).palette);
		// Main keeps Pass to itself: subagents share the other six.
		expect(new Set(palettes)).toEqual(new Set([1, 2, 3, 4, 5, 6]));
		expect(assigned[6]).not.toBe(assigned[0]);
		expect(cursorAppearance(assigned[6], true).palette).toBe(cursorAppearance(assigned[0], false).palette);
		setCurrentTheme(
			createTheme({ ...base, colors: { ...colors, subagent1: colors.subagent2, subagent2: colors.subagent1 } }),
		);
		expect(cursorAppearance(slots[0], true)).toEqual({ dark: true, palette: palettes[1] });
		expect(cursorAppearance(slots[1], false)).toEqual({ dark: false, palette: palettes[0] });
		expect(cursorAppearance(cursorSlot(MAIN_AGENT_ID), true)).toEqual({ dark: true, palette: 0 });
		expect(cursorAppearance(undefined, false)).toEqual({ dark: false, palette: 0 });
	} finally {
		setCurrentTheme(saved);
	}
});
