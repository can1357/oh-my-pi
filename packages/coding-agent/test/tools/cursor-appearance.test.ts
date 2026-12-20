import { expect, it } from "bun:test";
import { builtinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { MAIN_AGENT_ID } from "../../src/registry/agent-hub-types";
import { cursorAppearance, cursorSlot } from "../../src/tools/cursor-appearance";

it("keeps six distinct gradients for repeated card colors and rematches them when the theme changes", () => {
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
		const fills = slots.map(slot => cursorAppearance(slot, false).fill);
		expect(new Set(fills.map(fill => fill?.join())).size).toBe(6);
		expect(assigned[6]).not.toBe(assigned[0]);
		expect(cursorAppearance(assigned[6], true).fill).toEqual(cursorAppearance(assigned[0], false).fill);
		setCurrentTheme(
			createTheme({ ...base, colors: { ...colors, subagent1: colors.subagent2, subagent2: colors.subagent1 } }),
		);
		expect(cursorAppearance(slots[0], true)).toEqual({ dark: true, fill: fills[1] });
		expect(cursorAppearance(slots[1], false)).toEqual({ dark: false, fill: fills[0] });
		expect(cursorAppearance(cursorSlot(MAIN_AGENT_ID), true).fill).toBeUndefined();
		expect(cursorAppearance(undefined, false).fill).toBeUndefined();
	} finally {
		setCurrentTheme(saved);
	}
});
