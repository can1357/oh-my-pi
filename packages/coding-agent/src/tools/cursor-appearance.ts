import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { hexToOklch, hueDistance } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { agentPalette, agentSlot } from "../ui/tools/agent-identity";

export interface CursorAppearance {
	readonly dark: boolean;
	/** Three sRGB stops, 0xRRGGBB. Main keeps the renderer's amber-to-pink fill. */
	readonly fill?: readonly [number, number, number];
}

const RAMPS = [
	[0xfff782, 0xd0f700, 0x00f672],
	[0xc4ff19, 0x00c751, 0x00a38d],
	[0x5bffcd, 0x00fdfd, 0x50a9ff],
	[0x8ae3ff, 0x44b9ff, 0x5240d5],
	[0x00cdea, 0x3041fe, 0xaf21f4],
	[0x9786f0, 0xa438cc, 0xec1bae],
] as const;
const kCursors = Symbol("omp.agent-cursors");

// Match the whole palette once. Two similar task colours must not claim the same ramp.
function matchRamps(slots: readonly string[]): (typeof RAMPS)[number][] {
	const hues = RAMPS.map(([, mid]) => hexToOklch(`#${mid.toString(16).padStart(6, "0")}`).h);
	const costs = RAMPS.map((_, i) => {
		const { c, h } = hexToOklch(slots[i % slots.length]!);
		return hues.map(hue => (c >= 0.03 ? hueDistance(h, hue) : 0));
	});
	const order: number[] = [];
	let best: number[] = [];
	let minimum = Infinity;
	function assign(used: number, cost: number): void {
		if (cost >= minimum) return;
		if (order.length === RAMPS.length) {
			best = order.slice();
			minimum = cost;
			return;
		}
		const row = costs[order.length]!;
		for (let i = 0; i < RAMPS.length; i++) {
			if (used & (1 << i)) continue;
			order.push(i);
			assign(used | (1 << i), cost + row[i]!);
			order.pop();
		}
	}
	assign(0, 0);
	return best.map(index => RAMPS[index]!);
}

/** Main has no slot. Keep the full arrival number: only the gradient repeats after six agents. */
export function cursorSlot(agentId: string | undefined): number | undefined {
	return !agentId || agentId === MAIN_AGENT_ID ? undefined : agentSlot(agentId);
}

/** Choose the face per call. Only the assignment of gradients to agent slots depends on the theme. */
export function cursorAppearance(slot: number | undefined, dark: boolean): CursorAppearance {
	if (slot === undefined) return { dark };
	const theme = currentTheme();
	const tagged = theme as typeof theme & { [kCursors]?: readonly (typeof RAMPS)[number][] };
	const cursors = (tagged[kCursors] ??= matchRamps(agentPalette(theme).subagents));
	return { dark, fill: cursors[slot % cursors.length]! };
}
