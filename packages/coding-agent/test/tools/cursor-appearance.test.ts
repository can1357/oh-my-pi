import { expect, it } from "bun:test";
import { builtinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { MAIN_AGENT_ID } from "../../src/registry/agent-hub-types";
import { cursorAppearance } from "../../src/tools/cursor-appearance";
import { agentSlot } from "../../src/ui/tools/agent-identity";

it("keeps six distinct gradients for repeated card colors and rematches them when the theme changes", () => {
	const saved = currentTheme();
	const base = builtinThemes().mahogany!;
	const ids = Array.from({ length: 7 }, (_, i) => `CursorPalette${i}`);
	const slots = ids.slice(0, 6);
	for (const id of slots) agentSlot(id);
	slots.sort((a, b) => (agentSlot(a) % 6) - (agentSlot(b) % 6));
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
		const fills = slots.map(id => cursorAppearance(id, false).fill);
		expect(new Set(fills.map(fill => fill?.join())).size).toBe(6);
		expect(cursorAppearance(ids[6], true).fill).toEqual(cursorAppearance(ids[0], false).fill);
		setCurrentTheme(
			createTheme({ ...base, colors: { ...colors, subagent1: colors.subagent2, subagent2: colors.subagent1 } }),
		);
		expect(cursorAppearance(slots[0], true)).toEqual({ dark: true, fill: fills[1] });
		expect(cursorAppearance(slots[1], false)).toEqual({ dark: false, fill: fills[0] });
		expect(cursorAppearance(MAIN_AGENT_ID, true).fill).toBeUndefined();
		expect(cursorAppearance(undefined, false).fill).toBeUndefined();
	} finally {
		setCurrentTheme(saved);
	}
});
