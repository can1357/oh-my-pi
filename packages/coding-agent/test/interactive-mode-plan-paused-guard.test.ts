/**
 * Contract: once plan mode is toggled off into the *paused* state, the guards that block goal/vibe
 * entry say the plan session is paused (and how to fully exit) rather than the stale "Exit plan
 * mode first." (#11692). While the plan session is still *active*, the guard keeps that wording.
 */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode paused-plan guard message", () => {
	const h = useModeHarness({
		eventBus: true,
		agent: {
			streamFn: () => {
				throw new Error("No test stream configured");
			},
		},
	});
	beforeEach(() => {
		vi.spyOn(h.modelRegistry, "getApiKey").mockResolvedValue("test-key");
	});

	const warningsFrom = async (...commands: (() => Promise<unknown>)[]) => {
		const warn = vi.spyOn(h.mode, "showWarning");
		for (const command of commands) await command();
		return warn.mock.calls.map(call => String(call[0]).toLowerCase());
	};

	it("warns that plan mode is paused when a paused session blocks vibe/goal", async () => {
		// Enter plan mode, then toggle off — no draft content, so this pauses.
		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);
		await h.mode.handlePlanModeCommand();
		expect([h.mode.planModeEnabled, h.mode.planModePaused]).toEqual([false, true]);

		const messages = await warningsFrom(
			() => h.mode.handleVibeModeCommand(),
			() => h.mode.handleGoalModeCommand(),
		);
		expect(messages).toHaveLength(2);
		for (const message of messages) {
			expect(message).toContain("paused");
			expect(message).toContain("/plan");
		}
	});

	it("keeps 'Exit plan mode first.' while the plan session is still active", async () => {
		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);

		const messages = await warningsFrom(() => h.mode.handleVibeModeCommand());
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("exit plan mode");
		expect(messages[0]).not.toContain("paused");
	});
});
