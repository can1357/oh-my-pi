import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as availability from "@oh-my-pi/pi-coding-agent/session/provider-exhaustion";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { drive } from "../helpers/fake-clock";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	sessionEvents,
	testAgent,
	yieldEnd,
} from "../helpers/Ucodingagen10";
import { mockCreateAgentSession } from "../helpers/ucodingagen9";

/**
 * Contracts under test — a subagent that answers with nothing but incremental
 * `yield` sections must still be bounded:
 *
 * 1. Incremental yields are budget-bound. Every turn that carries a `yield`
 *    tool call latches the pending-commit flag, so a run whose turns are all
 *    yield turns must not slip past the soft budget stop and its hard-abort
 *    grace window.
 * 2. A forced final yield terminates the run. Once the reminder ladder pins
 *    the model to `yield` (`toolChoice`), an incremental section is the report
 *    it is going to produce: accept it instead of re-prompting forever, since
 *    an incremental yield satisfies the pin without ending the run.
 */

/** Emit budget: a guard must stop the run well before this many yield turns. */
const YIELD_TURN_CAP = 200;

interface MockSessionHandle {
	session: AgentSession;
	prompts: Array<{ text: string; options?: PromptOptions }>;
	abortCalls: () => number;
	/** An owner job that keeps the run open and can wake it, as the quiescence barrier sees it; the test flips it. */
	asyncPending: { value: boolean };
}

interface PromptTurn {
	promptIndex: number;
	emit: (event: AgentSessionEvent) => void;
	pushMessage: (message: unknown) => void;
}
type OnPrompt = (turn: PromptTurn) => "dropped" | void | Promise<"dropped" | void>;

function createMockSession(onPrompt: OnPrompt): MockSessionHandle {
	const { emit, subscribe } = sessionEvents();
	const messages: unknown[] = [];
	const prompts: Array<{ text: string; options?: PromptOptions }> = [];
	let abortCount = 0;
	let promptIndex = 0;
	const asyncPending = { value: false };

	const session = {
		...childSessionDefaults(),
		state: { messages: [] } as never,
		model: { api: "anthropic-messages" } as never,
		subscribe,
		prompt: async (text: string, options?: PromptOptions) => {
			promptIndex += 1;
			prompts.push({ text, options });
			const outcome = await onPrompt({ promptIndex, emit, pushMessage: message => messages.push(message) });
			// Mirrors AgentSession.prompt(): a dropped prompt resolves `true` unless the caller opted into rejection.
			if (outcome === "dropped" && options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		},
		getLastAssistantMessage: () => messages[messages.length - 1] as never,
		sendUserMessage: async () => {},
		get isRunActive() {
			return asyncPending.value;
		},
		hasQueuedSteering: () => false,
		get wakeSources() {
			return asyncPending.value ? { jobs: ["bg_1"], agents: [], queued: false } : undefined;
		},
		getAsyncJobSnapshot: () => ({
			running: asyncPending.value
				? [{ id: "bg_1", label: "pytest", type: "bash" as const, status: "running" as const, startTime: 0 }]
				: [],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		}),
		waitForRunEnd: async () => {
			asyncPending.value = false;
		},
		abort: async () => {
			abortCount += 1;
		},
	};

	return {
		session: session as unknown as AgentSession,
		prompts,
		abortCalls: () => abortCount,
		asyncPending,
	};
}

describe("runSubprocess incremental yield loops", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		tempDir = TempDir.createSync("pi-yield-loop-");
		// Drop recovery backs off on timers; `drive` advances the fake clock.
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		tempDir[Symbol.dispose]();
	});

	function baseOptions(id: string, softRequestBudget: number) {
		return executorOptions(id, {
			agent: testAgent("scout"),
			outputSchema: {},
			task: "inventory the api surface",
			settings: Settings.isolated({ "task.softRequestBudget": softRequestBudget }),
			artifactsDir: tempDir.path(),
		});
	}

	/**
	 * A mock session for a spawn of `id`, whose session creation registers `id` as running (a revive passes the parked
	 * ref it reuses).
	 */
	function runningSession(id: string, onPrompt: OnPrompt) {
		const handle = createMockSession(onPrompt);
		mockCreateAgentSession(options => {
			if (options.expectedAgentRef === null) {
				AgentRegistry.global().register({
					id,
					displayName: id,
					kind: "sub",
					session: handle.session,
					sessionFile: null,
					status: "running",
				});
			}
			return handle.session;
		});
		return handle;
	}

	it("reports a cold unavailable provider as infrastructure before catalog resolution or child dispatch", async () => {
		const create = vi.spyOn(sdkModule, "createAgentSession");
		vi.spyOn(availability, "providerExhaustionExclusion").mockReturnValue({
			provider: "codex-lb",
			reason: "provider unavailable (discovery)",
			until: Date.now() + 300_000,
		});
		vi.spyOn(availability, "providerExhaustionRecord").mockReturnValue(undefined);
		const result = await drive(
			runSubprocess({
				...baseOptions("cold-provider", 10),
				modelOverride: "codex-lb/gpt-6.1-sol",
			}),
		);
		expect(result.exitCode).toBe(1);
		expect(result.failureKind).toBe("infrastructure");
		expect(JSON.parse(result.error!)).toMatchObject({
			code: "provider_chain_unavailable",
			providers: [{ provider: "codex-lb", reason: "provider unavailable (discovery)" }],
		});
		expect(create).not.toHaveBeenCalled();
	});

	for (const [status, errorType, expectedClass] of [
		[402, "billing_error", "entitlement"],
		[500, "server_error", undefined],
	] as const) {
		it(`classifies terminal ${status} as ${expectedClass ? "infrastructure" : "ordinary"} failure`, async () => {
			const handle = createMockSession(({ pushMessage }) => {
				pushMessage({
					role: "assistant",
					content: [],
					stopReason: "error",
					provider: "muse",
					model: "test",
					errorStatus: status,
					errorType,
					errorMessage: "opaque provider response",
				});
			});
			mockCreateAgentSession(handle.session);
			const result = await drive(runSubprocess(baseOptions(`terminal-${status}`, 10)));
			expect(result.exitCode).toBe(1);
			expect(result.failureKind).toBe(expectedClass ? "infrastructure" : undefined);
			if (expectedClass) expect(result.error).toBe(`provider unavailable (${expectedClass})`);
			else expect(result.error).toContain("opaque provider response");
		});
	}

	function emitMessage(turn: PromptTurn, message: unknown) {
		turn.pushMessage(message);
		turn.emit({ type: "message_end", message } as AgentSessionEvent);
	}

	function say(turn: PromptTurn, text = "Working") {
		emitMessage(turn, assistantStop(text));
	}

	function emitYield(turn: PromptTurn, label: string, section?: number) {
		const id = `yield-${label}`;
		const type = section === undefined ? undefined : ["progress"];
		const data = type ? { section: `cleanup-${section}` } : { report: label };
		const args = type ? { type, result: { data } } : { data };
		emitMessage(turn, {
			role: "assistant",
			content: [{ type: "toolCall", id, name: "yield", arguments: args }],
			stopReason: "toolUse",
		});
		if (type) turn.emit({ type: "tool_execution_start", toolCallId: id, toolName: "yield", args: { type } });
		turn.emit(yieldEnd(data, id, type));
	}

	it.each([true, false])("stops retrying a dropped assignment after four attempts (delivered=%s)", async delivered => {
		const id = "RetryAssignment";
		const handle = runningSession(id, turn => {
			if (!delivered || turn.promptIndex < 4) return "dropped";
			emitYield(turn, "RECOVERED");
		});
		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts.map(({ text }) => text)).toEqual(Array(4).fill("inventory the api surface"));
		expect(result.exitCode).toBe(delivered ? 0 : 1);
		if (delivered) expect(result.output).toContain("RECOVERED");
		else expect(result.error).toContain("initial prompt dropped before provider dispatch after 4 attempts");
	});

	it.each([true, false])("retries the same dropped yield reminder (delivered=%s)", async delivered => {
		const id = "RetryReminder";
		const handle = runningSession(id, turn => {
			if (turn.promptIndex === 1) say(turn);
			else if (!delivered || turn.promptIndex === 2) return "dropped";
			else emitYield(turn, "REMINDER");
		});
		const result = await drive(runSubprocess(baseOptions(id, 0)));
		const reminders = handle.prompts.slice(1).map(({ text }) => text);
		expect(reminders).toEqual(Array(delivered ? 2 : 4).fill(reminders[0]));
		expect(result.exitCode).toBe(delivered ? 0 : 1);
		if (delivered) expect(result.output).toContain("REMINDER");
		else expect(result.error).toContain("yield reminder dropped before provider dispatch after 4 attempts");
	});

	it("keeps a section from another turn incremental while a dropped final reminder retries", async () => {
		const id = "ForcedDropScout";
		let droppedFinal: PromptTurn | undefined;
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex <= 3) {
				say(turn, `still working (${promptIndex})`);
				return;
			}
			if (promptIndex === 4) {
				droppedFinal = turn;
				return "dropped";
			}
			emitYield(turn, "FINAL");
		});
		handle.session.waitForIdle = async () => {
			if (!droppedFinal) return;
			// A concurrent wake turn submits a section while the dropped final
			// reminder waits to retry; the forced-final pin was never delivered.
			emitYield(droppedFinal, "late-section", 1);
			droppedFinal = undefined;
		};

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(5);
		expect(handle.prompts[4]?.text).toBe(handle.prompts[3]?.text);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FINAL");
	});

	it("keeps a run of incremental-yield-only turns inside the soft budget", async () => {
		const id = "YieldLoopScout";
		// Budget 2 → stop at 3 requests, hard abort at 3 + BUDGET_STOP_GRACE_REQUESTS.
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex !== 1) return;
			for (let i = 1; i <= YIELD_TURN_CAP; i++) {
				// A real agent loop keeps taking turns until the monitor aborts
				// the session; the second abort is the budget hard-abort (the
				// first is the soft stop, which does not end the run).
				if (handle.abortCalls() >= 2) break;
				emitYield(turn, `section-${i}`, i);
			}
		});

		const result = await drive(runSubprocess(baseOptions(id, 2)));

		expect(result.requests).toBeLessThan(YIELD_TURN_CAP);
		expect(result.aborted).toBe(true);
		expect(result.abortReason).toMatch(/budget/i);
	});

	it("ends the run when the forced final yield comes back incremental", async () => {
		const id = "PinnedScout";
		// Budget disabled: only the forced-yield ladder can bound this run.
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex <= 3) {
				// Text-only turns walk the reminder ladder to its final retry,
				// which pins `toolChoice` to `yield`.
				say(turn, `still working (${promptIndex})`);
				return;
			}
			for (let i = 1; i <= YIELD_TURN_CAP; i++) {
				if (handle.abortCalls() >= 1) break;
				emitYield(turn, `section-${i}`, i);
			}
		});

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		// The final reminder pins the model to `yield`.
		expect(handle.prompts).toHaveLength(4);
		expect(handle.prompts[3]?.options?.toolChoice).toEqual({ type: "tool", name: "yield" });
		// The pinned yield ends the run with the section it submitted.
		expect(result.requests).toBeLessThan(YIELD_TURN_CAP);
		expect(result.aborted).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toMatchObject({ progress: { section: "cleanup-1" } });
	});

	it("does not finalize a section submitted after the forced yield parked", async () => {
		const id = "ParkedScout";
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex <= 3) {
				say(turn, `still working (${promptIndex})`);
				return;
			}
			if (promptIndex === 4) {
				// Owner work starts on the forced final reminder. Its terminal
				// yield parks behind the quiescence barrier.
				handle.asyncPending.value = true;
				emitYield(turn, "PARKED");
				return;
			}
			if (promptIndex === 5) return "dropped";
			if (promptIndex === 6) {
				// The retried notice can make progress without satisfying the
				// terminal yield parked behind the quiescence barrier.
				handle.asyncPending.value = false;
				emitYield(turn, "section-1", 1);
				return;
			}
			emitYield(turn, "FRESH");
		});

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		// The notice turn's section did not end the run: the ladder ran again
		// and the run completed on the fresh terminal yield.
		expect(handle.prompts[4]?.text).toBe(handle.prompts[5]?.text);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FRESH");
	});

	it("fails when every async-pending notice dispatch is dropped", async () => {
		const id = "LostNoticeScout";
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex > 1) return "dropped";
			emitYield(turn, "PARKED");
		});
		handle.asyncPending.value = true;

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(5);
		expect(handle.prompts.slice(1).map(({ text }) => text)).toEqual(Array(4).fill(handle.prompts[1]?.text));
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("async-pending notice dropped before provider dispatch after 4 attempts");
	});
});
