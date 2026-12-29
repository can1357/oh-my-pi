import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS,
	PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS,
	type PrintModeOptions,
	runPrintMode,
} from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { TextOutputSink } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/credential-disabled-notice";
import { SHARPSHOOTER_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/sharpshooter/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PlanProposalHandler } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { assistantText, type CapturedStdio, captureStdio, fakePrintSession } from "./helpers/ucodingagen17";

/** A session whose prompt blocks until `resolvePrompt`, then replies with `finalText`. */
function createDelayedSession(finalText: string, { defaultPlanMode = false } = {}) {
	const promptStarted = Promise.withResolvers<void>();
	const promptReleased = Promise.withResolvers<void>();
	let advisorDrainPrepared = false;
	let planModeState: PlanModeState | undefined;
	let planModeAtPrompt: PlanModeState | undefined;
	let enabledToolNames = ["read"];
	const modeChanges: Array<{ mode: string; data?: Record<string, unknown> }> = [];
	let planProposalHandler: PlanProposalHandler | undefined;
	let subscriber: ((event: AgentSessionEvent) => void) | undefined;
	let textOutput: TextOutputSink = "committed";
	const session = fakePrintSession({
		sessionManager: {
			getHeader: () => undefined,
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
			appendModeChange: (mode: string, data?: Record<string, unknown>) => {
				modeChanges.push({ mode, data });
				return "mode-change";
			},
		},
		settings: Settings.isolated({ "plan.enabled": true, "plan.defaultOnStartup": defaultPlanMode }),
		model: undefined,
		getPlanReferencePath: () => "",
		getEnabledToolNames: () => enabledToolNames,
		hasBuiltInTool: (name: string) => name === "write",
		setActiveToolsByName: async (names: string[]) => {
			enabledToolNames = names;
		},
		getPlanModeState: () => planModeState,
		setPlanModeState: (state: PlanModeState | undefined) => {
			planModeState = state;
		},
		preparePlanForReview: async (title: string) => ({
			content: [{ type: "text" as const, text: "Plan ready for review." }],
			details: { planFilePath: `local://${title}-plan.md`, title, planExists: true },
		}),
		setPlanProposalHandler: (handler: PlanProposalHandler | null) => {
			planProposalHandler = handler ?? undefined;
		},
		resolveRoleModelWithThinking: () => ({
			model: undefined,
			thinkingLevel: undefined,
			explicitThinkingLevel: false,
		}),
		markPlanInternalAbortPending: () => {},
		clearPlanInternalAbortPending: () => {},
		abort: async () => {},
		setTextOutput: (sink: TextOutputSink) => {
			textOutput = sink;
		},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			subscriber = listener;
			return () => {};
		},
		prompt: async () => {
			planModeAtPrompt = planModeState;
			if (advisorDrainPrepared) throw new Error("headless advisor delivery armed before prompt completion");
			promptStarted.resolve();
			await promptReleased.promise;
			session.state.messages.push(assistantText(finalText));
			return true;
		},
		prepareForHeadlessAdvisorDrain: () => {
			advisorDrainPrepared = true;
		},
		waitForAdvisorCatchup: async () => {
			if (!advisorDrainPrepared) throw new Error("advisor catch-up started before headless delivery was armed");
		},
	});
	return {
		session,
		promptStarted: promptStarted.promise,
		resolvePrompt: () => promptReleased.resolve(),
		planModeAtPrompt: () => planModeAtPrompt,
		modeChanges,
		planProposalHandler: () => planProposalHandler,
		textOutput: () => textOutput,
		emit: (event: AgentSessionEvent) => subscriber?.(event),
	};
}

/** A session whose advisor catch-up blocks until `release`, recording its timeout. */
function createCatchupSession(reply: AgentMessage, onCatchup?: () => void) {
	const catchup = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const state = { disposed: false, timeoutMs: undefined as number | undefined };
	const session = fakePrintSession(
		{
			waitForAdvisorCatchup: async (timeoutMs: number) => {
				state.timeoutMs = timeoutMs;
				started.resolve();
				await catchup.promise;
				onCatchup?.();
			},
			dispose: async () => {
				state.disposed = true;
			},
		},
		reply,
	);
	return { session, state, started: started.promise, release: () => catchup.resolve() };
}

const failure = () => assistantText("", { stopReason: "error", errorMessage: "primary request failed" });

describe("print mode working indicator", () => {
	let stdio: CapturedStdio;
	beforeEach(() => {
		stdio = captureStdio();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Runs print mode, calling `whilePending` once the prompt has started and before it resolves. */
	async function runDelayed(
		delayed: { session: AgentSession; promptStarted: Promise<void>; resolvePrompt(): void },
		options: Omit<PrintModeOptions, "initialMessage">,
		whilePending: () => void = () => {},
	) {
		const run = runPrintMode(delayed.session, { initialMessage: "hello", ...options });
		await delayed.promptStarted;
		try {
			whilePending();
		} finally {
			delayed.resolvePrompt();
			await run;
		}
	}

	it("does not enter startup plan mode in headless print mode and warns instead (#8272)", async () => {
		const delayed = createDelayedSession("final answer", { defaultPlanMode: true });
		await runDelayed(delayed, { mode: "text" }, () => {
			expect(delayed.planModeAtPrompt()).toBeUndefined();
			expect(delayed.modeChanges).toEqual([]);
			expect(delayed.planProposalHandler()).toBeUndefined();
			expect(stdio.err()).toContain("plan.defaultOnStartup is ignored in print mode");
		});
		expect(stdio.out()).toBe("final answer\n");
	});

	it("suppresses the startup-default note when the headless plan flow is already active", async () => {
		const delayed = createDelayedSession("final answer", { defaultPlanMode: true });
		await runDelayed(delayed, { mode: "text", planYolo: true }, () => {
			expect(stdio.err()).not.toContain("plan.defaultOnStartup");
		});
	});

	it("writes the text-mode working indicator once, before the prompt resolves, then prints the final answer", async () => {
		const delayed = createDelayedSession("final answer");
		await runDelayed(delayed, { mode: "text", messages: ["follow-up"] }, () => {
			expect(stdio.err()).toBe("Working...\n");
			expect(stdio.out()).toBe("");
			expect(delayed.textOutput()).toBe("buffered");
		});
		expect(stdio.err()).toBe("Working...\n");
		expect(stdio.out()).toContain("final answer\n");
		expect(delayed.textOutput()).toBe("committed");
	});

	it("does not write the working indicator in JSON mode", async () => {
		const delayed = createDelayedSession("json answer");
		await runDelayed(delayed, { mode: "json" }, () => {
			expect(stdio.err()).toBe("");
			expect(delayed.textOutput()).toBe("discardable");
		});
	});

	it("writes an automatic sign-out notice to stderr in text mode and no other notice", async () => {
		const delayed = createDelayedSession("final answer");
		const signedOut = "A Test account was signed out automatically. Run /login to sign in again.";
		await runDelayed(delayed, { mode: "text" }, () => {
			delayed.emit({ type: "notice", level: "warning", message: "Advisor lagging", source: "advisor" });
			delayed.emit({
				type: "notice",
				level: "warning",
				message: signedOut,
				source: CREDENTIAL_DISABLED_NOTICE_SOURCE,
			});
		});
		expect(stdio.err()).toBe(`Working...\nWarning: ${signedOut}\n`);
		expect(stdio.out()).toBe("final answer\n");
	});

	it("writes a Sharpshooter memory warning to stderr in text mode", async () => {
		const delayed = createDelayedSession("final answer");
		await runDelayed(delayed, { mode: "text" }, () => {
			delayed.emit({
				type: "notice",
				level: "warning",
				message: "No extraction model",
				source: SHARPSHOOTER_NOTICE_SOURCE,
			});
		});
		expect(stdio.err()).toBe("Working...\nWarning: No extraction model\n");
		expect(stdio.out()).toBe("final answer\n");
	});

	it("flushes late JSON advisor events after catch-up before disposing", async () => {
		let subscriber: ((event: AgentSessionEvent) => void) | undefined;
		const fixture = createCatchupSession(assistantText("advisor-aware answer"), () =>
			subscriber?.({
				type: "message_end",
				message: {
					role: "custom",
					customType: "advisor",
					content: "late advisor review",
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				},
			}),
		);
		Object.assign(fixture.session, {
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				subscriber = listener;
				return () => {};
			},
		});

		const run = runPrintMode(fixture.session, { mode: "json", initialMessage: "hello" });
		await fixture.started;
		expect(fixture.state.disposed).toBe(false);
		fixture.release();
		await run;

		expect(fixture.state).toEqual({ disposed: true, timeoutMs: PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS });
		expect(stdio.out()).toContain("late advisor review");
		expect(stdio.stdoutEvents.at(-1)).toBe("flush");
	});

	it("waits for the shorter advisor catch-up before returning a terminal failure", async () => {
		const fixture = createCatchupSession(failure());
		const run = runPrintMode(fixture.session, { mode: "text", initialMessage: "hello" });
		await fixture.started;
		expect(fixture.state.disposed).toBe(false);
		fixture.release();

		expect(await run).toBe(1);
		expect(fixture.state).toEqual({ disposed: true, timeoutMs: PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS });
		expect(stdio.err()).toContain("primary request failed");
	});

	it("returns exit code 1 for a terminal failure in JSON mode without writing to stderr (#11498)", async () => {
		let disposed = false;
		const session = fakePrintSession(
			{
				dispose: async () => {
					disposed = true;
				},
			},
			failure(),
		);
		expect(await runPrintMode(session, { mode: "json", initialMessage: "hello" })).toBe(1);
		expect(disposed).toBe(true);
		expect(stdio.err()).toBe("");
	});
});
