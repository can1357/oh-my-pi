import { describe, expect, it } from "bun:test";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import type { UsageStatistics } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { useJsCellSandbox } from "../helpers/tcodingagen33-halvejstests";

describe("executeJs workflow helpers", () => {
	const run = useJsCellSandbox("js-workflow-helpers");

	it("emits log and phase status events", async () => {
		const result = await run('log("hello"); phase("Scan");');
		expect(result.exitCode).toBe(0);
		const events = result.displayOutputs.flatMap(output => (output.type === "status" ? [output.event] : []));
		expect(events.find(e => e.op === "log")?.message).toBe("hello");
		expect(events.find(e => e.op === "phase")?.title).toBe("Scan");
	});

	it.each([
		[
			"reads the turn budget from Goal Mode",
			{
				getGoalModeState: () =>
					({ enabled: true, goal: { tokenBudget: 100_000, tokensUsed: 4_200 } }) as GoalModeState,
			},
			"[100000,4200,95800]",
		],
		[
			"falls back to session output tokens with no ceiling when Goal Mode is inactive",
			{ getUsageStatistics: () => ({ output: 777 }) as UsageStatistics },
			'[null,777,"inf"]',
		],
	])("%s via the __budget__ bridge", async (_label, session, expected) => {
		const result = await run(
			"const r = await budget.remaining(); return JSON.stringify([await budget.total(), await budget.spent(), r === Infinity ? 'inf' : r]);",
			session,
		);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe(expected);
	});
});
