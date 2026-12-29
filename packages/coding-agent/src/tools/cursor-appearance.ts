import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { hexToOklch, hueDistance } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { agentPalette, agentSlot } from "../ui/tools/agent-identity";
import palettes from "./cursor-palettes.generated.json" with { type: "json" };

export interface CursorAppearance {
	readonly dark: boolean;
	/** An index into the agent cursor art (`agentCursorArt` in the native addon): 0 is Main's Pass. */
	readonly palette: number;
}

const kCursors = Symbol("omp.agent-cursors");

// Match the subagent palettes to the theme's task colors at once. Two similar task colors must not claim the same one.
function matchPalettes(slots: readonly string[]): number[] {
	const candidates = palettes.map((_, index) => index).slice(1);
	const hues = candidates.map(index => hexToOklch(`#${palettes[index]![1]!.toString(16).padStart(6, "0")}`).h);
	const costs = candidates.map((_, i) => {
		const { c, h } = hexToOklch(slots[i % slots.length]!);
		return hues.map(hue => (c >= 0.03 ? hueDistance(h, hue) : 0));
	});
	const order: number[] = [];
	let best: number[] = [];
	let minimum = Infinity;
	function assign(used: number, cost: number): void {
		if (cost >= minimum) return;
		if (order.length === candidates.length) {
			best = order.slice();
			minimum = cost;
			return;
		}
		const row = costs[order.length]!;
		for (let i = 0; i < candidates.length; i++) {
			if (used & (1 << i)) continue;
			order.push(i);
			assign(used | (1 << i), cost + row[i]!);
			order.pop();
		}
	}
	assign(0, 0);
	return best.map(index => candidates[index]!);
}

/** Main has no slot. Keep the full arrival number: only the palette repeats after six agents. */
export function cursorSlot(agentId: string | undefined): number | undefined {
	return !agentId || agentId === MAIN_AGENT_ID ? undefined : agentSlot(agentId);
}

/** Choose the face per call. Only the assignment of palettes to agent slots depends on the theme. */
export function cursorAppearance(slot: number | undefined, dark: boolean): CursorAppearance {
	if (slot === undefined) return { dark, palette: 0 };
	const theme = currentTheme();
	const tagged = theme as typeof theme & { [kCursors]?: readonly number[] };
	const cursors = (tagged[kCursors] ??= matchPalettes(agentPalette(theme).subagents));
	return { dark, palette: cursors[slot % cursors.length]! };
}
