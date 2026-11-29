import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Settings } from "../../../src/config/settings";
import {
	type CodexResetFireworksEvent,
	detectCodexResetFireworks,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/codex-reset-fireworks";
import { CodexResetFireworks } from "../../../src/ui/overlays/panels/codex-reset-fireworks";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/** The celebration on a terminal, its root focused the way the overlay focuses it. */
function mountFireworks(event: CodexResetFireworksEvent, onClose: () => void = () => {}): TestTerminal {
	const term = createTestTerminal(() => ({ layer: CodexResetFireworks({ event, startedAt: 0, onClose }) }), {
		columns: 80,
		rows: 24,
		theme: loadThemeSync("dark"),
	});
	term.focus(term.surface.layer()[0] ?? null);
	return term;
}

describe("Codex reset fireworks", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	const week = (percent: number, resetsAt?: number) => ({ percent, ...(resetsAt === undefined ? {} : { resetsAt }) });
	it.each([
		["an unscheduled weekly reset", [42, 10_000, 0], [2, 20_000, 0], { kind: "unscheduled-weekly-reset" }],
		// Newly banked resets take priority.
		["a newly banked reset", [42, 10_000, 0], [0, 20_000, 2], { kind: "saved-reset-banked", added: 2, available: 2 }],
		["no early drop when a saved reset was redeemed", [42, 10_000, 1], [0, 10_000, 0], undefined],
		["no decrease when the quota deadline did not advance", [42, 10_000, 0], [41, 10_000, 0], undefined],
		["no transition observed at its scheduled reset deadline", [42, 2_000], [0, 10_000], undefined],
		// Without the prior deadline, nothing establishes that a reset was unscheduled.
		["no reset without the prior weekly deadline", [42], [0], undefined],
		// Without the provider fetch timestamp, nothing establishes that a reset was early.
		["no reset without the fetch timestamp", [42, 10_000], [0, 10_000, undefined, "unobserved"], undefined],
	] as const)("detects %s", (_, [p0, r0, s0], [p1, r1, s1, unobserved], expected) => {
		const snapshot = (observedAt: number, percent: number, resetsAt?: number, savedResets?: number) => ({
			...(observedAt ? { observedAt } : {}),
			sevenDay: week(percent, resetsAt),
			...(savedResets === undefined ? {} : { savedResets }),
		});
		expect(
			detectCodexResetFireworks(snapshot(1_000, p0, r0, s0), snapshot(unobserved ? 0 : 2_000, p1, r1, s1)),
		).toEqual(expected);
	});

	it("renders distinct copy for usage-window and saved-reset celebrations", () => {
		const usage = mountFireworks({ kind: "unscheduled-weekly-reset" });
		const usageText = usage.screen().join("\n");
		usage.dispose();
		const saved = mountFireworks({ kind: "saved-reset-banked", added: 1, available: 3 });
		const savedText = saved.screen().join("\n");
		saved.dispose();

		expect(usageText).toContain("Weekly usage cleared early");
		expect(savedText).toContain("New reset banked · 3 available");
		expect(savedText).not.toContain("Weekly usage cleared early");
	});

	it("holds the celebration until Escape", () => {
		let closed = 0;
		const term = mountFireworks({ kind: "unscheduled-weekly-reset" }, () => closed++);
		try {
			term.tick(5_000);
			expect(closed).toBe(0);
			term.press("x");
			expect(closed).toBe(0);
			term.press("escape");
			expect(closed).toBe(1);
		} finally {
			term.dispose();
		}
	});
});
