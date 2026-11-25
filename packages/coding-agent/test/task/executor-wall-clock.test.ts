import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createSessionDefaults } from "../helpers/session-defaults";
import {
	assistantText,
	executorOptions,
	type FakeSession,
	type FakeSessionHooks,
	fakeSession,
	mockCreateAgentSession,
	yieldCall,
	yieldEnd,
} from "../helpers/ucodingagen9";

/**
 * Contract: when `task.maxRuntimeMs` is set, a subagent whose inference call
 * never resolves MUST be aborted within ~maxRuntimeMs and surface a clear
 * "runtime limit exceeded" reason — not a generic "Cancelled by caller".
 *
 * Without this defense, the executor's `await session.waitForIdle()` waits
 * indefinitely (see session 019e2b4d-fa25-7000-a725-955278e9b293, subagent 7,
 * which stayed silent for ~2 hours).
 */

/** A session whose prompt and idle wait hang until aborted; `onAbort` runs before the hang releases. */
function hangingSession(hooks: FakeSessionHooks = {}): FakeSession {
	const hang = Promise.withResolvers<void>();
	return fakeSession({
		...hooks,
		onPrompt: async (fake, index) => {
			await hooks.onPrompt?.(fake, index);
			await hang.promise;
		},
		onWaitForIdle: () => hang.promise,
		onAbort: async fake => {
			await hooks.onAbort?.(fake);
			hang.resolve();
		},
	});
}

function run(settings: Record<string, number>, fake: FakeSession, overrides = {}) {
	mockCreateAgentSession(fake.session);
	return runSubprocess(executorOptions({ settings: Settings.isolated(settings), ...overrides }));
}

describe("runSubprocess wall clock (task.maxRuntimeMs)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
	});

	it("aborts a stalled subagent and surfaces a runtime-limit reason", async () => {
		const fake = hangingSession();

		const result = await run({ "task.maxRuntimeMs": 50 }, fake);

		expect(result).toMatchObject({ aborted: true, exitCode: 1 });
		expect(result.abortReason).toContain("runtime limit exceeded");
		expect(result.abortReason).toContain("task.maxRuntimeMs=50");
		expect(fake.aborts).toBeGreaterThanOrEqual(1);
	});

	it("does not abort early when the runtime budget is unlimited", async () => {
		const result = await run({ "task.maxRuntimeMs": 0 }, fakeSession({ onPrompt: fake => fake.emit(yieldEnd()) }));

		expect(result.aborted).toBe(false);
		expect(result.abortReason).toBeUndefined();
	});

	it("aborts before prompting when the timer fires during session setup", async () => {
		// createAgentSession outlasts maxRuntimeMs, so the timer fires during async setup;
		// the executor must observe the abort before it ever calls session.prompt().
		const fake = hangingSession();
		mockCreateAgentSession(async () => {
			await Bun.sleep(200); // real delay: the executor's own setTimeout must fire first
			return fake.session;
		});

		const result = await runSubprocess(executorOptions({ settings: Settings.isolated({ "task.maxRuntimeMs": 30 }) }));

		expect(result).toMatchObject({ aborted: true, exitCode: 1 });
		expect(result.abortReason).toContain("task.maxRuntimeMs=30");
		expect(fake.prompts).toHaveLength(0);
	});

	it("a cancelled late initializer cannot replace a newer same-id worker", async () => {
		const registry = AgentRegistry.global();
		const creationGate = Promise.withResolvers<void>();
		const creationStarted = Promise.withResolvers<CreateAgentSessionOptions>();
		const lateDisposed = Promise.withResolvers<void>();
		const lateDefaults = createSessionDefaults();
		const lateSession = {
			...lateDefaults,
			dispose: async () => {
				await lateDefaults.dispose();
				lateDisposed.resolve();
			},
		} as unknown as AgentSession;
		let lateInstall = registry.get("late-generation");
		mockCreateAgentSession(async options => {
			creationStarted.resolve(options);
			await creationGate.promise;
			lateInstall = registry.registerIfAvailable(
				{
					id: "late-generation",
					displayName: "late A",
					kind: "sub",
					parentId: "Main",
					session: null,
					status: "running",
				},
				options.expectedAgentRef ?? null,
			);
			return lateSession;
		});
		const abortController = new AbortController();
		const cancelledRun = runSubprocess(
			executorOptions({
				id: "late-generation",
				settings: Settings.isolated({ "task.maxRuntimeMs": 0 }),
				signal: abortController.signal,
			}),
		);
		expect((await creationStarted.promise).expectedAgentRef).toBeNull();
		abortController.abort();
		expect((await cancelledRun).aborted).toBe(true);

		const replacementSession = createSessionDefaults() as unknown as AgentSession;
		const replacement = registry.register({
			id: "late-generation",
			displayName: "replacement B",
			kind: "sub",
			parentId: "Main",
			session: replacementSession,
			status: "idle",
		});
		creationGate.resolve();
		await lateDisposed.promise;

		expect(lateInstall).toBeUndefined();
		expect(registry.get("late-generation")).toBe(replacement);
		expect(replacement).toMatchObject({ status: "idle", session: replacementSession });
	});

	it("a late successful yield does not flip a timed-out run to success", async () => {
		// A hung subagent emits a successful `yield` while the executor tears it down after the timer abort.
		const fake = hangingSession({ onAbort: handle => handle.emit(yieldEnd({ lateButLanded: true })) });

		const result = await run({ "task.maxRuntimeMs": 30 }, fake);

		expect(fake.aborts).toBeGreaterThanOrEqual(1);
		expect(result).toMatchObject({ aborted: true, exitCode: 1 });
		expect(result.abortReason).toContain("runtime limit exceeded");
		// Yield data is preserved for inspection: the regression was only in the exit status.
		expect(result.extractedToolData?.yield).toBeDefined();
	});

	it("commits a yield tool call before the soft request budget aborts the turn", async () => {
		let abortsBeforeYieldEnd: number | undefined;
		const fake = fakeSession({
			onWaitForIdle: (handle, index) => {
				if (index !== 1) return;
				handle.say(assistantText("finishing the task"));
				handle.say(yieldCall("tool-yield-budget", { data: { finished: "unvalidated" } }));
				abortsBeforeYieldEnd = handle.aborts;
				handle.emit(yieldEnd({ finished: "validated" }, { id: "tool-yield-budget" }));
			},
		});

		const result = await run({ "task.softRequestBudget": 1 }, fake);

		expect(abortsBeforeYieldEnd).toBe(0);
		expect(result).toMatchObject({ aborted: false, exitCode: 0, requests: 2 });
		expect(result.abortReason).toBeUndefined();
		expect(JSON.parse(result.output)).toEqual({ finished: "validated" });
	});

	it("does not finalize rejected yield arguments after crossing the soft request budget", async () => {
		const abortsBeforeYieldEnd: number[] = [];
		const fake = fakeSession({
			onWaitForIdle: (handle, index) => {
				if (index === 1) {
					handle.say(assistantText("finishing the task"));
					handle.say(yieldCall("tool-yield-rejected", { data: { finished: "rejected-before-validation" } }));
					abortsBeforeYieldEnd.push(handle.aborts);
					handle.emit(
						yieldEnd(
							{ finished: "rejected-before-validation" },
							{ id: "tool-yield-rejected", status: "error", isError: true, text: "Yield rejected." },
						),
					);
				} else if (index === 2) {
					handle.say(yieldCall("tool-yield-valid", { data: { finished: "unvalidated-later" } }));
					abortsBeforeYieldEnd.push(handle.aborts);
					handle.emit(yieldEnd({ finished: "validated-later" }, { id: "tool-yield-valid" }));
				}
			},
		});

		const result = await run({ "task.softRequestBudget": 1 }, fake);

		// The rejected yield is suppressed only while it is validating (#5006): no abort before its
		// execution end. Once it errors the run is 2 requests into a budget of 1, so the deferred
		// budget check stops the turn and the reminder collects a valid yield.
		expect(abortsBeforeYieldEnd).toEqual([0, 1]);
		expect(fake.prompts[1]?.options?.synthetic).toBe(true);
		expect(result).toMatchObject({ aborted: false, exitCode: 0, requests: 3 });
		expect(result.abortReason).toBeUndefined();
		expect(JSON.parse(result.output)).toEqual({ finished: "validated-later" });
		expect(result.extractedToolData?.yield).toEqual([
			{
				data: { finished: "validated-later" },
				status: "success",
				error: undefined,
				type: undefined,
				useLastTurn: undefined,
				schemaOverridden: undefined,
			},
		]);
	});

	it("resumes the hard budget guard after an incremental yield commits", async () => {
		let abortsBeforeYieldEnd: number | undefined;
		let abortsAfterFollowingTurn: number | undefined;
		const fake = fakeSession({
			onWaitForIdle: (handle, index) => {
				if (index !== 1) return;
				handle.say(assistantText("still working"));
				handle.say(yieldCall("tool-yield-incremental", { type: ["findings"], data: { id: "saved" } }));
				abortsBeforeYieldEnd = handle.aborts;
				handle.emit(
					yieldEnd(
						{ id: "saved" },
						{ id: "tool-yield-incremental", type: ["findings"], text: "Section submitted." },
					),
				);
				handle.say(assistantText("continuing after the saved section"));
				abortsAfterFollowingTurn = handle.aborts;
			},
		});

		const result = await run({ "task.softRequestBudget": 1 }, fake);

		expect(abortsBeforeYieldEnd).toBe(0);
		expect(abortsAfterFollowingTurn).toBe(1);
		expect(result.requests).toBe(3);
		expect(result.extractedToolData?.yield).toEqual([
			{
				data: { id: "saved" },
				status: "success",
				error: undefined,
				type: ["findings"],
				useLastTurn: undefined,
				schemaOverridden: undefined,
			},
		]);
	});

	it.each([
		// No provider occupancy: the billable total is the occupied window.
		{ usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 12345 }, contextTokens: 12345 },
		// Segmented Gemini bills every continuation (275); contextTokens (165) is the occupied window.
		{
			usage: { input: 120, output: 155, cacheRead: 0, cacheWrite: 0, totalTokens: 275, contextTokens: 165 },
			contextTokens: 165,
		},
	])("reports occupied context $contextTokens on the SingleResult", async ({ usage, contextTokens }) => {
		const fake = fakeSession({
			onPrompt: handle => {
				handle.emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage },
				});
				handle.emit(yieldEnd());
			},
		});

		const result = await run({ "task.maxRuntimeMs": 0 }, fake);

		expect(result.aborted).toBe(false);
		expect(result.contextTokens).toBe(contextTokens);
		// contextWindow is only populated when the model registry resolves one.
		expect(result.contextWindow).toBeUndefined();
	});

	// Genuine delays below: the defect is the real interleaving between the executor's
	// setTimeout(maxRuntimeMs) and its async teardown, which fake timers would dictate.
	it("attributes a budget hard-abort to the budget, not a timer that fires during teardown", async () => {
		// softRequestBudget=1: the child burns 8 requests at t~0 so the budget kills the run, then
		// maxRuntimeMs=400 fires while the abort's teardown is still in flight.
		const fake = hangingSession({
			onPrompt: handle => {
				for (let i = 0; i < 8; i++)
					handle.emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: `step ${i}` }] },
					});
			},
			onAbort: () => Bun.sleep(1500),
		});

		const result = await run({ "task.softRequestBudget": 1, "task.maxRuntimeMs": 400 }, fake);

		expect(fake.aborts).toBeGreaterThanOrEqual(1);
		expect(result.aborted).toBe(true);
		expect(result.abortReason).toContain("Soft request budget exceeded");
		expect(result.abortReason).not.toContain("runtime limit exceeded");
	});

	it("does not flip a committed pre-deadline yield to an aborted timeout", async () => {
		const fake = fakeSession({
			onPrompt: handle => handle.emit(yieldEnd({ finding: "complete report" })),
			onAbort: () => Bun.sleep(1500),
		});

		const result = await run({ "task.maxRuntimeMs": 400 }, fake);

		expect(fake.aborts).toBeGreaterThanOrEqual(1);
		expect(result.extractedToolData?.yield).toBeDefined();
		expect(result).toMatchObject({ aborted: false, exitCode: 0 });
		expect(result.abortReason).toBeUndefined();
	});
});
