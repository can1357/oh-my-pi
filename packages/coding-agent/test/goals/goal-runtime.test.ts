import { describe, expect, it } from "bun:test";
import {
	GoalRuntime,
	goalTokenDelta,
	renderGoalPrompt,
	renderTrustedObjective,
} from "@oh-my-pi/pi-coding-agent/goals/runtime";
import {
	type GoalModeState,
	type GoalRuntimeEvent,
	type GoalTokenUsage,
	mergeGoalUsage,
} from "@oh-my-pi/pi-coding-agent/goals/state";
import type { Goal } from "@oh-my-pi/pi-coding-agent/tools/details/goal";
import { escapeXmlText } from "@oh-my-pi/pi-utils";

function usage(overrides: Partial<GoalTokenUsage> = {}): GoalTokenUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...overrides };
}

function goalState(goal: Partial<Goal> = {}, enabled = true): GoalModeState {
	return {
		enabled,
		mode: "active",
		goal: {
			id: "goal-1",
			objective: "Ship <fast> & safely",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 0,
			updatedAt: 0,
			...goal,
		},
	};
}

/** Runtime over an in-memory host; all state crossing the host boundary is cloned. */
function createHarness(initial?: GoalModeState) {
	let state = structuredClone(initial);
	let currentUsage = usage();
	let now = 0;
	const events: GoalRuntimeEvent[] = [];
	const persists: Array<{ mode: "goal" | "goal_paused" | "none"; state?: GoalModeState }> = [];
	const usagePersists: Goal[] = [];
	const hiddenMessages: Array<{ customType: string; content: string; deliverAs?: string }> = [];
	const runtime = new GoalRuntime({
		getState: () => structuredClone(state),
		setState: next => {
			state = structuredClone(next);
		},
		getCurrentUsage: () => ({ ...currentUsage }),
		emit: async event => {
			events.push(structuredClone(event));
		},
		persist: (mode, persisted) => {
			persists.push({ mode, state: structuredClone(persisted) });
		},
		persistUsage: goal => {
			usagePersists.push(structuredClone(goal));
		},
		sendHiddenMessage: async message => {
			hiddenMessages.push({ ...message });
		},
		now: () => now,
	});
	return {
		runtime,
		events,
		persists,
		usagePersists,
		hiddenMessages,
		getState: () => structuredClone(state),
		setState: (next: GoalModeState | undefined) => {
			state = structuredClone(next);
		},
		setUsage: (next: Partial<GoalTokenUsage>) => {
			currentUsage = usage(next);
		},
		advance: (ms: number) => {
			now += ms;
		},
		flush: () => runtime.flushUsage("suppressed"),
		expectClock(seconds: number, accountedAt: number, journalCount: number) {
			expect(structuredClone(state)?.goal.timeUsedSeconds).toBe(seconds);
			expect(runtime.snapshot.wallClock.lastAccountedAt).toBe(accountedAt);
			expect(persists.length + usagePersists.length).toBe(journalCount);
		},
	};
}

describe("goal runtime", () => {
	it("counts cache writes, ignores cache reads, and clamps token deltas at zero across resets", () => {
		const earlier = usage({ input: 10, output: 4, cacheRead: 1, cacheWrite: 5 });
		const reset = usage({ input: 100, output: 50, cacheRead: 500, cacheWrite: 20 });
		expect(goalTokenDelta(usage({ input: 13, output: 6, cacheRead: 999, cacheWrite: 8 }), earlier)).toBe(8);
		expect(goalTokenDelta(usage({ input: 10, output: 5, cacheWrite: 2 }), reset)).toBe(0);
	});

	it("accounts wall-clock time in whole seconds and persists only when tokens moved", async () => {
		const h = createHarness(goalState());
		h.runtime.onTurnStart("turn-1", usage());
		h.advance(2_500);
		await h.flush();
		h.expectClock(2, 2_000, 0);

		h.advance(400);
		h.setUsage({ input: 1 });
		await h.flush();
		h.expectClock(2, 2_000, 1);

		h.advance(700);
		h.setUsage({ input: 2 });
		await h.flush();
		h.expectClock(3, 3_000, 2);
	});

	it.each([
		// Internal compaction/session-switch aborts keep the goal running but persist wall-clock-only usage.
		["internal", {}, { enabled: true, goal: { status: "active", tokensUsed: 0, timeUsedSeconds: 2 } }, "usage"],
		[
			"interrupted",
			{ output: 4 },
			{ enabled: false, goal: { status: "paused", tokensUsed: 4, timeUsedSeconds: 2 } },
			"goal_paused",
		],
	] as const)(
		"accounts usage and persists when a task aborts with reason %s",
		async (reason, aborted, expected, persistMode) => {
			const h = createHarness(goalState());
			h.runtime.onTurnStart("turn-1", usage());
			h.advance(2_500);
			h.setUsage(aborted);
			await h.runtime.onTaskAborted({ reason });

			expect(h.getState()).toMatchObject(expected);
			if (persistMode === "usage") {
				expect(h.usagePersists.at(-1)).toMatchObject(expected.goal);
			} else {
				expect(h.persists.at(-1)).toMatchObject({ mode: persistMode, state: { goal: expected.goal } });
			}
		},
	);

	it("resets the wall-clock baseline when preserving an active goal after a no-goal switch", async () => {
		const h = createHarness(goalState());
		h.runtime.onTurnStart("turn-1", usage());
		h.setState(undefined);
		h.advance(10_000);
		h.setState(goalState());

		const resumed = await h.runtime.onThreadResumed({ preserveActiveGoal: true });
		h.advance(1_000);
		await h.flush();

		expect(resumed?.goal.status).toBe("active");
		expect(h.getState()?.goal.timeUsedSeconds).toBe(1);
		expect(h.runtime.snapshot.wallClock.lastAccountedAt).toBe(11_000);
	});

	it("steers only once until a budget mutation resets the cycle", async () => {
		const h = createHarness(goalState({ tokenBudget: 10, tokensUsed: 8 }));
		h.runtime.onTurnStart("turn-1", usage());
		h.setUsage({ input: 2 });
		await h.runtime.flushUsage("allowed");
		expect(h.getState()?.goal.status).toBe("budget-limited");
		expect(h.hiddenMessages).toEqual([
			expect.objectContaining({ customType: "goal-budget-limit", deliverAs: "steer" }),
		]);
		expect(h.persists).toEqual([
			expect.objectContaining({
				mode: "goal",
				state: expect.objectContaining({
					goal: expect.objectContaining({ tokensUsed: 10, status: "budget-limited" }),
				}),
			}),
		]);
		expect(h.usagePersists).toHaveLength(0);

		h.setUsage({ input: 5 });
		await h.runtime.flushUsage("allowed");
		expect(h.hiddenMessages).toHaveLength(1);

		await h.runtime.onBudgetMutated(20);
		expect(h.getState()).toMatchObject({ enabled: true, goal: { status: "active", tokenBudget: 20 } });
		expect(h.hiddenMessages).toHaveLength(1);

		h.setUsage({ input: 15 });
		await h.runtime.flushUsage("allowed");
		expect(h.getState()?.goal.status).toBe("budget-limited");
		expect(h.hiddenMessages).toHaveLength(2);
	});

	it("resuming a paused goal whose budget is spent stays budget-limited instead of reporting active", async () => {
		const h = createHarness(goalState({ status: "budget-limited", tokenBudget: 100_000, tokensUsed: 156_977 }));
		await h.runtime.pauseGoal();
		const resumed = await h.runtime.resumeGoal();

		expect(resumed).toMatchObject({ enabled: true, goal: { status: "budget-limited" } });
		expect(h.runtime.buildContinuationPrompt()).toBeUndefined();

		await h.runtime.onBudgetMutated(200_000);
		expect(h.getState()?.goal.status).toBe("active");
	});

	it("resuming a paused goal with budget left reactivates it", async () => {
		const h = createHarness(goalState({ status: "paused", tokenBudget: 100_000, tokensUsed: 99_999 }, false));
		const resumed = await h.runtime.resumeGoal();

		expect(resumed.goal.status).toBe("active");
		expect(h.runtime.buildContinuationPrompt()).toBeDefined();
	});

	it.each([
		["auto-pauses active goals when a thread resumes", undefined, false, "paused", 1],
		[
			"preserves an active goal during internal session-switch reconciliation",
			{ preserveActiveGoal: true },
			true,
			"active",
			0,
		],
	] as const)("%s", async (_name, options, enabled, status, persistCount) => {
		const h = createHarness(goalState());
		const resumed = await h.runtime.onThreadResumed(options);

		expect(resumed).toMatchObject({ enabled, goal: { status } });
		expect(h.getState()).toMatchObject({ enabled, goal: { status } });
		expect(h.persists).toHaveLength(persistCount);
		if (persistCount) expect(h.persists.at(-1)?.mode).toBe("goal_paused");
	});

	it("escapes XML in goal helpers and rendered prompts", () => {
		const objective = "Fix <root>&keep>safe";
		const prompt = renderGoalPrompt("active", goalState({ objective }).goal);

		expect(renderTrustedObjective(objective)).toBe("<objective>\nFix &lt;root&gt;&amp;keep&gt;safe\n</objective>");
		expect(prompt).toContain("Fix &lt;root&gt;&amp;keep&gt;safe");
		expect(prompt).not.toContain(objective);
		expect(escapeXmlText("a & b < c > d '\"`")).toBe("a &amp; b &lt; c &gt; d '\"`");
	});

	it("onBudgetMutated downward to below current usage flips active to budget-limited and steers", async () => {
		const h = createHarness(goalState({ tokenBudget: 100, tokensUsed: 30 }));
		const next = await h.runtime.onBudgetMutated(20);

		expect(next?.goal).toMatchObject({ status: "budget-limited", tokenBudget: 20, tokensUsed: 30 });
		expect(h.hiddenMessages.map(message => message.customType)).toEqual(["goal-budget-limit"]);
	});

	it("dropGoal emits goal_updated with the dropped goal and clears persisted state", async () => {
		const h = createHarness(goalState({ id: "g-99" }));
		const dropped = await h.runtime.dropGoal();

		expect(dropped).toMatchObject({ status: "dropped", id: "g-99" });
		expect(h.getState()).toBeUndefined();
		expect(h.events.at(-1)).toMatchObject({
			type: "goal_updated",
			goal: { status: "dropped" },
			state: { enabled: false },
		});
	});

	it("replaces an active goal with a fresh active goal", async () => {
		const h = createHarness(goalState({ objective: "Existing", tokenBudget: 100 }));
		h.runtime.onTurnStart("turn-1", usage());
		h.advance(1_000);
		h.setUsage({ input: 12 });

		const next = await h.runtime.replaceGoal({ objective: "Second", tokenBudget: 25 });

		expect(next).toMatchObject({
			enabled: true,
			goal: { objective: "Second", status: "active", tokenBudget: 25, tokensUsed: 0, timeUsedSeconds: 0 },
		});
		expect(next.goal.id).not.toBe("goal-1");
		expect(h.persists.at(-1)?.state?.goal.objective).toBe("Second");
	});

	it("onBudgetMutated sends no budget-limit steer once the caller's session changed during the commit", async () => {
		const h = createHarness(goalState({ tokenBudget: 100, tokensUsed: 30 }));
		let switched = false;
		const pending = h.runtime.onBudgetMutated(20, {
			assertCurrent: () => {
				if (switched) throw new Error("session changed");
			},
		});
		// The session switches while the commit awaits its goal_updated handlers.
		while (h.events.length === 0) await Promise.resolve();
		switched = true;
		await expect(pending).rejects.toThrow("session changed");
		expect(h.hiddenMessages).toEqual([]);
	});

	it("dropGoal clears nothing once the caller's session changed during its goal_updated(dropped) handlers", async () => {
		const h = createHarness(goalState({ objective: "Existing" }));
		let switched = false;
		const pending = h.runtime.dropGoal({
			assertCurrent: () => {
				if (switched) throw new Error("session changed");
			},
		});
		while (h.events.length === 0) await Promise.resolve();
		switched = true;
		await expect(pending).rejects.toThrow("session changed");
		expect(h.getState()?.goal.objective).toBe("Existing");
	});

	it("replaceGoal, onBudgetMutated, pauseGoal and dropGoal write nothing once the caller's session changed during the usage flush", async () => {
		for (const mutate of [
			(runtime: GoalRuntime, assertCurrent: () => void) =>
				runtime.replaceGoal({ objective: "Second", assertCurrent }),
			(runtime: GoalRuntime, assertCurrent: () => void) => runtime.onBudgetMutated(500, { assertCurrent }),
			(runtime: GoalRuntime, assertCurrent: () => void) => runtime.pauseGoal({ assertCurrent }),
			(runtime: GoalRuntime, assertCurrent: () => void) => runtime.dropGoal({ assertCurrent }),
		]) {
			const h = createHarness(goalState({ objective: "Existing", tokenBudget: 100 }));
			h.runtime.onTurnStart("turn-1", usage());
			h.setUsage({ input: 12 });
			// The session switches while the flush awaits its goal_updated handlers.
			let switched = false;
			const assertCurrent = () => {
				if (switched) throw new Error("session changed");
			};
			const flushed = h.events.length;
			const pending = mutate(h.runtime, assertCurrent);
			while (h.events.length === flushed) await Promise.resolve();
			switched = true;
			await expect(pending).rejects.toThrow("session changed");
			// Only the flush of the old goal's usage was written.
			expect(h.persists).toEqual([]);
			expect(h.usagePersists.map(goal => goal.objective)).toEqual(["Existing"]);
			expect(h.getState()?.goal).toMatchObject({ objective: "Existing", tokenBudget: 100 });
		}
	});
});

describe("goal usage journal replay", () => {
	it("ignores a stale goal_usage entry whose id does not match the active goal", () => {
		const modeData = { goal: goalState({ id: "goal-2", objective: "Current", tokensUsed: 5 }).goal };
		const stale = { goal: goalState({ id: "goal-1", objective: "Dropped", tokensUsed: 999 }).goal };

		expect(
			mergeGoalUsage(modeData, {
				id: "goal-1",
				tokensUsed: 999,
				timeUsedSeconds: 99,
				updatedAt: 99,
			}),
		).toBe(modeData);
		expect(mergeGoalUsage(stale, { id: "goal-2", tokensUsed: 3, timeUsedSeconds: 1, updatedAt: 2 })).toBe(stale);
	});

	it("replays a matching goal_usage entry onto the active goal counters", () => {
		const modeData = { goal: goalState({ tokensUsed: 5, timeUsedSeconds: 2 }).goal };

		const merged = mergeGoalUsage(modeData, {
			id: "goal-1",
			tokensUsed: 15,
			timeUsedSeconds: 4,
			updatedAt: 12,
		});

		expect(merged?.goal).toMatchObject({
			id: "goal-1",
			tokensUsed: 15,
			timeUsedSeconds: 4,
			updatedAt: 12,
			objective: "Ship <fast> & safely",
		});
	});

	it("keeps mode data unchanged for malformed goal_usage payloads", () => {
		const modeData = { goal: goalState({ tokensUsed: 5 }).goal };
		const malformed: unknown[] = [
			undefined,
			null,
			"x",
			{ id: "goal-1" },
			{ id: "goal-1", tokensUsed: -1, timeUsedSeconds: 0, updatedAt: 0 },
			{ id: 42, tokensUsed: 1, timeUsedSeconds: 0, updatedAt: 0 },
		];
		for (const data of malformed) {
			expect(mergeGoalUsage(modeData, data)).toBe(modeData);
		}
		expect(mergeGoalUsage(undefined, { id: "goal-1", tokensUsed: 1, timeUsedSeconds: 0, updatedAt: 0 })).toBe(
			undefined,
		);
	});
});
