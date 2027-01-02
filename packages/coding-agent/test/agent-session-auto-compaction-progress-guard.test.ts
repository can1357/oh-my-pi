import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type CompactionPreparation, resolveThresholdTokens, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { INCOMPLETE_RECOVERY_MAX_RETRIES } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import * as telemetryExport from "../src/telemetry-export";

import {
	cfgCompactionAsyncEnabled,
	cfgCompactionAutoContinue,
	cfgCompactionDropUseless,
	cfgCompaction,
	cfgCompactionEnabled,
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionReserveTokens,
	cfgCompactionSupersedeReads,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
	cfgContextPromotionEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

const OVERFLOW_ERROR = "prompt is too long: 250000 tokens > 200000 maximum";
const HANDOFF_DOC = "## Goal\nContinue the original request";
const NO_PROGRESS_FRAGMENT = "Compaction freed too little context to make progress";
const FIXED_CONTEXT_FRAGMENT = "The system prompt and always-sent tool schemas alone exceed the recovery band";
const ELIDE_NOTHING = { mode: "elide" as const, toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 };
const ELIDE_TAIL = { ...ELIDE_NOTHING, toolResultsDropped: 1, tokensFreed: 160_000, artifactId: "art-1" };

function usage(input: number, output = 0, cacheRead = 0): AssistantMessage["usage"] {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: usage(0),
		timestamp: Date.now(),
		...overrides,
	};
}

/** Threshold-tripping turn (200k window, ~80% threshold). */
const highUsage = () => assistant({ usage: usage(190_000, 1_000) });
/** Context-overflow turn (input exceeds the 200k window). */
const overflow = (text = "") =>
	assistant({
		content: [{ type: "text", text }],
		stopReason: "error",
		errorMessage: OVERFLOW_ERROR,
		usage: usage(250_000),
	});
const lengthStop = (content: AssistantMessage["content"], input = 10_000, output = 1_024) =>
	assistant({ content, stopReason: "length", usage: usage(input, output) });
const thinking = (thinkingSignature?: string): AssistantMessage["content"] => [
	{ type: "thinking", thinking: "unfinished reasoning", thinkingSignature },
];

it("clamps a reserve exceeding the window for small-window threshold recovery bands", () => {
	const settings = {
		enabled: true,
		strategy: "context-full" as const,
		thresholdTokens: -1,
		thresholdPercent: -1,
		reserveTokens: 16384,
		keepRecentTokens: 10000,
		autoContinue: true,
	};
	const threshold = resolveThresholdTokens(4096, settings);

	expect(threshold).toBe(3482);
	expect(Math.floor(threshold * 0.8)).toBe(2785);
	expect(shouldCompact(3600, 4096, settings)).toBe(true);
});

/**
 * Regression suite for the auto-compaction thrash loop: when the kept tail alone
 * exceeds the threshold, a "successful" compaction leaves context above it and the
 * success tail used to re-schedule auto-continue forever. Continuation (and the
 * overflow/incomplete retry) is gated on a post-maintenance headroom check; with
 * no headroom the session pauses with a single warning.
 */
describe("AgentSession auto-compaction progress guard", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let compactHookEnabled = true;
	let compactEvents: { fromExtension?: boolean; compactionEntry?: CompactionEntry }[] = [];
	const tempDirs: TempDir[] = [];

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	function createTestSession(manager: SessionManager): AgentSession {
		// Production hook boundary with a canned `session_before_compact` summary,
		// without compiling a temporary extension per test.
		const extensionRunner = {
			initialize: () => {},
			onError: () => {},
			hasHandlers: (type: string) => compactHookEnabled && type === "session_before_compact",
			emit: async (event: {
				type: string;
				preparation?: CompactionPreparation;
				fromExtension?: boolean;
				compactionEntry?: CompactionEntry;
			}) => {
				if (event.type === "session_compact") compactEvents.push(event);
				if (event.type !== "session_before_compact" || !event.preparation) return undefined;
				const { firstKeptEntryId, tokensBefore } = event.preparation;
				return {
					compaction: {
						summary: "compacted",
						shortSummary: undefined,
						firstKeptEntryId,
						tokensBefore,
						details: {},
					},
				};
			},
			emitBeforeAgentStart: async () => undefined,
		};
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		// Pin window/output: every usage figure below is tuned to a 200k/64k threshold.
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		return new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.autoContinue": true }),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
	}

	beforeEach(() => {
		compactHookEnabled = true;
		compactEvents = [];
		sessionManager = SessionManager.inMemory();
		// Seed a minimal branch so prepareCompaction() returns a preparation.
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		session = createTestSession(sessionManager);
	});

	afterEach(async () => {
		await session?.dispose();
		await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage?.close();
	});

	function emitTurn(message: AssistantMessage): void {
		session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	}

	/** Emit a finished turn; by default wait for the auto-compaction it triggers, then for idle. */
	async function endTurn(
		message: AssistantMessage,
		{ compacts = true, persist = false, requireResult = false } = {},
	): Promise<void> {
		const compactionDone = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && (!requireResult || event.result)) compactionDone.resolve();
		});
		if (persist) sessionManager.appendMessage(message);
		emitTurn(message);
		if (compacts) await compactionDone.promise;
		await session.waitForIdle();
	}

	/** Spy the two continuation paths: auto-continue (`prompt`) and queued/retry (`continue`). */
	function spyLoop({ drainQueue = false } = {}) {
		const prompt = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const resume = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			if (drainQueue) session.agent.clearAllQueues();
		});
		return { prompt, resume };
	}

	function residual(tokens: number, contextWindow = 200_000): void {
		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens,
			contextWindow,
			percent: (tokens / contextWindow) * 100,
		});
	}

	/** Residual stays over the recovery band until the returned callback runs. */
	function residualUntilFreed(): () => void {
		let freed = false;
		vi.spyOn(session, "getContextUsage").mockImplementation(() =>
			freed
				? { tokens: 1000, contextWindow: 200_000, percent: 0.5 }
				: { tokens: 190_000, contextWindow: 200_000, percent: 95 },
		);
		return () => {
			freed = true;
		};
	}

	function collectNotices() {
		const notices: { level: string; message: string; source?: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice")
				notices.push({ level: event.level, message: event.message, source: event.source });
		});
		return (fragment = NO_PROGRESS_FRAGMENT) =>
			notices.filter(n => n.source === "compaction" && n.message.includes(fragment));
	}

	function countCompactionStarts() {
		let starts = 0;
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") starts++;
		});
		return () => starts;
	}

	function activateOngoingGoal(id: string): void {
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id,
				objective: "finish the ongoing work",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
	}

	function queueFollowUp(): void {
		session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "Queued while compacting" }],
			display: false,
			timestamp: Date.now(),
		});
	}

	function branchHasAssistant(stopReason: AssistantMessage["stopReason"], errorMessage?: string): boolean {
		return sessionManager
			.getBranch()
			.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.stopReason === stopReason &&
					(errorMessage === undefined || entry.message.errorMessage === errorMessage),
			);
	}

	const lastCompaction = () =>
		sessionManager
			.getEntries()
			.filter((e): e is CompactionEntry => e.type === "compaction")
			.at(-1);

	/**
	 * Seed large prior turns so `prepareCompaction` has something past
	 * `keepRecentTokens` to summarize once overflow recovery drops the failed turn.
	 */
	function seedPriorTurns(repeat = 4000, input = 1000, output = 50): void {
		const text = "lorem ipsum ".repeat(repeat);
		for (let i = 0; i < 4; i++) {
			sessionManager.appendMessage(assistant({ content: [{ type: "text", text }], usage: usage(input, output) }));
			sessionManager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
		}
	}

	describe("pauses with a single warning instead of continuing", () => {
		it.each([
			{ name: "no headroom" },
			{ name: "no headroom, auto-continue disabled", autoContinue: false },
			{ name: "no headroom, queued messages drain", queued: true },
			{ name: "nothing to summarize", noPreparation: true },
			{ name: "nothing to summarize, queued messages drain", noPreparation: true, queued: true },
		])("$name", async ({ noPreparation = false, autoContinue = true, queued = false }) => {
			cfgCompactionAutoContinue.set(session.settings, autoContinue);
			const todoReminders: unknown[] = [];
			session.subscribe(event => {
				if (event.type === "todo_reminder") todoReminders.push(event);
			});
			if (queued) queueFollowUp();
			else session.setTodoPhases([{ name: "Work", tasks: [{ content: "Finish task", status: "in_progress" }] }]);
			const { prompt, resume } = spyLoop({ drainQueue: queued });
			if (noPreparation) vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
			else residual(190_000);
			const notices = collectNotices();
			const starts = countCompactionStarts();

			await endTurn(highUsage());

			expect(starts()).toBe(1);
			expect(prompt).not.toHaveBeenCalled();
			expect(resume).toHaveBeenCalledTimes(queued ? 1 : 0);
			expect(todoReminders).toHaveLength(0);
			expect(notices()).toHaveLength(1);
			expect(notices()[0].level).toBe("warning");
		});
	});

	it("skips threshold compaction and warns once when fixed context alone exceeds the recovery band", async () => {
		cfgCompactionThresholdTokens.set(session.settings, 150_000);
		// The system prompt and tool schemas are never compacted; past the band no pass can help.
		session.agent.state.systemPrompt = ["word ".repeat(150_000)];
		const { prompt } = spyLoop();
		const notices = collectNotices();
		const starts = countCompactionStarts();

		await endTurn(highUsage(), { compacts: false });
		await endTurn(highUsage(), { compacts: false });

		expect(starts()).toBe(0);
		expect(prompt).not.toHaveBeenCalled();
		expect(notices(FIXED_CONTEXT_FRAGMENT)).toHaveLength(1);
	});

	it.each([
		{ name: "does not auto-continue a terminal text answer with no queued work", goal: false },
		{ name: "auto-continues while an active goal still needs work", goal: true },
	])("$name after compaction with headroom", async ({ goal }) => {
		if (goal) activateOngoingGoal("headroom");
		const { prompt } = spyLoop();
		residual(1000);
		const notices = collectNotices();

		await endTurn(highUsage());

		expect(prompt).toHaveBeenCalledTimes(goal ? 1 : 0);
		expect(notices()).toHaveLength(0);
		// The hook-provided summary is reported to `session_compact` as extension-owned.
		expect(compactEvents).toHaveLength(1);
		expect(compactEvents[0]?.fromExtension).toBe(true);
		expect(compactEvents[0]?.compactionEntry).toMatchObject({ summary: "compacted", fromExtension: true });
	});

	it("rebases the in-flight prompt snapshot so mid-run compaction is not misread as a dead-end", async () => {
		// Regression: the per-prompt pending snapshot outlives a mid-run compaction;
		// getContextBreakdown fell back to the stale run-start figure and tripped the
		// no-progress warning although compaction had shrunk the context.
		activateOngoingGoal("in-flight-snapshot");
		const resume = vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Gate the initial prompt so the snapshot survives the compaction; the second
		// prompt call is the scheduled auto-continue.
		const gate = Promise.withResolvers<void>();
		const firstPromptCall = Promise.withResolvers<void>();
		const secondPromptCall = Promise.withResolvers<void>();
		let promptCalls = 0;
		const prompt = vi.spyOn(session.agent, "prompt").mockImplementation(() => {
			promptCalls++;
			if (promptCalls === 1) firstPromptCall.resolve();
			if (promptCalls === 2) secondPromptCall.resolve();
			return gate.promise as never;
		});
		const notices = collectNotices();
		const noProgressSeen = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "notice" && event.message.includes(NO_PROGRESS_FRAGMENT)) noProgressSeen.resolve();
		});

		// ~150k tokens: above the recovery band, below the 170k threshold.
		const inFlightPrompt = session.prompt("x".repeat(600_000));
		await firstPromptCall.promise;
		emitTurn(highUsage());
		// The headroom verdict must land while the prompt is still gated.
		await Promise.race([secondPromptCall.promise, noProgressSeen.promise]);
		gate.resolve();
		await inFlightPrompt;
		await session.waitForIdle();

		expect(prompt).toHaveBeenCalledTimes(2);
		expect(resume).not.toHaveBeenCalled();
		expect(notices()).toHaveLength(0);
	});

	it("rejects a stale pre-compaction anchor that lands past the rebase cutoff (#8887)", async () => {
		// An in-flight response assembled before the compaction lands past the rebase
		// cutoff with pre-compaction usage; position-based freshness let it out-rank
		// the rebased estimate and report a phantom overflow.
		seedPriorTurns();
		activateOngoingGoal("stale-anchor");
		const gate = Promise.withResolvers<void>();
		const firstPromptCall = Promise.withResolvers<void>();
		vi.spyOn(session.agent, "prompt").mockImplementation(() => {
			firstPromptCall.resolve();
			return gate.promise as never;
		});
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		const compactionDone = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") compactionDone.resolve();
		});

		const inFlight = session.prompt("x".repeat(600_000));
		await firstPromptCall.promise;
		const trigger = highUsage();
		emitTurn(trigger);
		await compactionDone.promise;

		expect(session.getContextBreakdown()?.usedTokens ?? 0).toBeLessThan(50_000);
		// The trigger was persisted before the compaction, so it carries the pre-compaction epoch.
		const compactionEpoch = trigger.contextSnapshot?.compactionEpoch ?? 0;
		const staleAnchor = assistant({
			content: [{ type: "text", text: "stale in-flight response" }],
			usage: usage(360_000, 500),
			contextSnapshot: { promptTokens: 360_000, nonMessageTokens: 100, compactionEpoch },
			timestamp: Date.now() + 1,
		});
		sessionManager.appendMessage(staleAnchor);
		session.agent.replaceMessages([...session.agent.state.messages, staleAnchor]);

		expect(session.getContextBreakdown()?.usedTokens ?? 0).toBeLessThan(50_000);
		gate.resolve();
		await inFlight.catch(() => {});
		await session.waitForIdle();
	});

	describe("overflow recovery retry fit", () => {
		it.each([
			// #3412 review: the retry needs to fit the window, not drop under the recovery band.
			{ name: "retries when it fits the window but stays inside the recovery band", tokens: 150_000, retries: true },
			// Bundled 4k models are smaller than the 16,384 reserve; the budget must not go negative.
			{
				name: "retries a small-window overflow when the reserve exceeds the window",
				smallSeed: true,
				window: 4096,
				reserve: 16_384,
				tokens: 1000,
				retries: true,
			},
			// GPT-3.5 16,385-token window vs the DEFAULTED 16,384 reserve (an explicit one is honored).
			{
				name: "retries a near-16k-window overflow when the default reserve leaves no budget",
				smallSeed: true,
				window: 16_385,
				tokens: 10_000,
				retries: true,
			},
			// A valid reserve above the 15% default must be respected.
			{ name: "pauses when only ignoring a valid reserve fits", window: 20_000, reserve: 5000, tokens: 16_000 },
			{ name: "pauses when a valid big reserve leaves no room", window: 100_000, reserve: 90_000, tokens: 15_000 },
			{ name: "pauses when the recovery still does not fit the window", tokens: 205_000 },
		])("$name", async ({ smallSeed, window, reserve, tokens, retries = false }) => {
			if (smallSeed) {
				cfgCompactionKeepRecentTokens.set(session.settings, 100);
				seedPriorTurns(100, 100, 10);
				session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			} else {
				seedPriorTurns();
			}
			if (window) {
				session.agent.setModel({ ...session.agent.requireModel(), contextWindow: window, maxTokens: 1024 });
				cfgContextPromotionEnabled.set(session.settings, false);
			}
			if (reserve) cfgCompactionReserveTokens.set(session.settings, reserve);
			const { resume } = spyLoop();
			residual(tokens, window);
			// The retry-fit check reads the same total from the breakdown.
			const breakdown = session.getContextBreakdown()!;
			vi.spyOn(session, "getContextBreakdown").mockReturnValue({ ...breakdown, usedTokens: tokens });
			const notices = collectNotices();
			const starts = countCompactionStarts();

			await endTurn(overflow());

			expect(starts()).toBe(1);
			expect(resume).toHaveBeenCalledTimes(retries ? 1 : 0);
			expect(notices()).toHaveLength(retries ? 0 : 1);
			if (retries) {
				// The visible overflow error is removed before retrying.
				expect(branchHasAssistant("error", OVERFLOW_ERROR)).toBe(false);
			} else {
				expect(notices()[0].level).toBe("warning");
				// Print mode and the task executor read the outcome after settle.
				expect(session.getLastAssistantMessage()).toMatchObject({
					stopReason: "error",
					errorMessage: OVERFLOW_ERROR,
				});
			}
		});
	});

	describe("overflow error when recovery does not commit a compaction", () => {
		const blockRecovery = {
			disabled: () => {
				cfgContextPromotionEnabled.set(session.settings, false);
				cfgCompactionEnabled.set(session.settings, false);
			},
			"no model": () => {
				seedPriorTurns();
				vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
			},
			"no preparation": () => {
				vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
			},
		};

		// Content-less rejection turns are live-UI only: persisting one replays an
		// empty assistant turn on reload. Contentful ones keep the only explanation
		// of why the turn stopped.
		it.each([
			{ blocker: "disabled" as const, text: "", persisted: false },
			{ blocker: "no model" as const, text: "prompt is too long", persisted: true },
			{ blocker: "no model" as const, text: "", persisted: false },
			{ blocker: "no preparation" as const, text: "prompt is too long", persisted: true },
		])("blocked by $blocker, text '$text': persisted=$persisted", async ({ blocker, text, persisted }) => {
			blockRecovery[blocker]();
			const { prompt, resume } = spyLoop();

			await endTurn(overflow(text), { compacts: blocker !== "disabled" });

			expect(prompt).not.toHaveBeenCalled();
			expect(resume).not.toHaveBeenCalled();
			expect(branchHasAssistant("error", OVERFLOW_ERROR)).toBe(persisted);
			expect(session.getLastAssistantMessage()).toMatchObject({
				stopReason: "error",
				errorMessage: OVERFLOW_ERROR,
			});
		});

		it("restores the persisted overflow error before draining queued no-op recovery", async () => {
			queueFollowUp();
			blockRecovery["no preparation"]();
			const { prompt } = spyLoop();
			let restoredBeforeDrain = false;
			const resume = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				const last = session.agent.state.messages.at(-1);
				restoredBeforeDrain =
					branchHasAssistant("error", OVERFLOW_ERROR) &&
					last?.role === "assistant" &&
					last.errorMessage === OVERFLOW_ERROR;
				session.agent.clearAllQueues();
			});

			await endTurn(overflow("prompt is too long"));

			expect(prompt).not.toHaveBeenCalled();
			expect(resume).toHaveBeenCalledTimes(1);
			expect(restoredBeforeDrain).toBe(true);
			expect(branchHasAssistant("error", OVERFLOW_ERROR)).toBe(true);
		});
	});

	it("drops a length stop and retries after handoff recovery commits", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["handoff", "soft"]);
		// Prompt over threshold: the window, not the output cap, ran out, so recovery compacts.
		cfgCompactionThresholdTokens.set(session.settings, 5_000);
		cfgCompactionKeepRecentTokens.set(session.settings, 1);
		cfgContextPromotionEnabled.set(session.settings, false);
		compactHookEnabled = false;
		sessionManager.appendMessage(
			assistant({ content: [{ type: "text", text: "completed seed" }], usage: usage(1, 1) }),
		);
		const { prompt, resume } = spyLoop();
		const handoff = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF_DOC);

		await endTurn(lengthStop([{ type: "text", text: "unfinished" }], 10_000, 1_000), { persist: true });

		expect(prompt).not.toHaveBeenCalled();
		expect(handoff).toHaveBeenCalledTimes(1);
		expect(resume).toHaveBeenCalledTimes(1);
		expect(sessionManager.getBranch().at(-1)).toMatchObject({ type: "compaction" });
		expect(branchHasAssistant("length")).toBe(false);
		// Native (handoff) compaction is not extension-owned.
		expect(compactEvents).toHaveLength(1);
		expect(compactEvents[0]?.fromExtension).toBe(false);
		expect(compactEvents[0]?.compactionEntry?.type).toBe("compaction");
		expect(compactEvents[0]?.compactionEntry?.fromExtension).toBeFalsy();
	});

	describe("length stop below the compaction threshold", () => {
		beforeEach(() => {
			cfgCompactionMethodOrder.set(session.settings, ["handoff", "soft"]);
			cfgContextPromotionEnabled.set(session.settings, false);
			compactHookEnabled = false;
		});

		const expectLengthHintRetry = () =>
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "developer",
				content: [{ type: "text", text: expect.stringContaining("1024-token output limit") }],
			});

		it("keeps a truncated deliverable without compacting or retrying", async () => {
			// The Opus 1024-token `length` stops: output cap, not window, ran out.
			const handoff = vi.spyOn(compactionModule, "generateHandoffFromContext");
			const { resume } = spyLoop();
			const warnings: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.level === "warning") warnings.push(event.message);
			});
			const truncated = lengthStop([{ type: "text", text: "half an answer" }]);

			await endTurn(truncated, { compacts: false, persist: true });

			expect(handoff).not.toHaveBeenCalled();
			expect(resume).not.toHaveBeenCalled();
			expect(warnings.some(message => /output limit/.test(message))).toBe(true);
			expect(sessionManager.getBranch().at(-1)).toMatchObject({ type: "message", message: truncated });
			expect(session.agent.state.messages).toContain(truncated);
		});

		it("retries a reasoning-only turn without compacting, telling the model its reasoning was discarded", async () => {
			// Re-sending the identical context would re-plan into the same cap forever.
			const handoff = vi.spyOn(compactionModule, "generateHandoffFromContext");
			const { resume } = spyLoop();

			await endTurn(lengthStop(thinking("sig")), { compacts: false, persist: true });

			expect(handoff).not.toHaveBeenCalled();
			expect(resume).toHaveBeenCalledTimes(1);
			expect(branchHasAssistant("length")).toBe(false);
			expectLengthHintRetry();
		});

		describe("with a configured threshold below prompt plus the discarded output (#15870)", () => {
			// The cut output never reaches the next request, so prompt + output crossing
			// `compaction.thresholdTokens` is not an exhausted window.
			beforeEach(() => {
				cfgCompactionThresholdTokens.set(session.settings, 10_500);
			});

			it.each([
				{ source: "prompt buckets", contextTokens: undefined },
				// Authoritative occupancy (Cursor checkpoints) includes the cut output.
				{ source: "reported context occupancy", contextTokens: 11_024 },
			])("retries a reasoning-only turn with the length-stop hint ($source)", async ({ contextTokens }) => {
				const handoff = vi.spyOn(compactionModule, "generateHandoffFromContext");
				const { resume } = spyLoop();
				const message = lengthStop(thinking("sig"));
				message.usage.contextTokens = contextTokens;

				await endTurn(message, { compacts: false, persist: true });

				expect(handoff).not.toHaveBeenCalled();
				expect(resume).toHaveBeenCalledTimes(1);
				expectLengthHintRetry();
			});

			it("keeps a truncated deliverable instead of compacting it away", async () => {
				cfgCompactionKeepRecentTokens.set(session.settings, 1);
				sessionManager.appendMessage({ role: "user", content: "earlier request", timestamp: Date.now() });
				const handoff = vi
					.spyOn(compactionModule, "generateHandoffFromContext")
					.mockResolvedValue("handoff document");
				const { resume } = spyLoop();
				const truncated = lengthStop([{ type: "text", text: "half an answer" }]);

				await endTurn(truncated, { compacts: false, persist: true });

				expect(handoff).not.toHaveBeenCalled();
				expect(resume).not.toHaveBeenCalled();
				expect(sessionManager.getBranch().at(-1)).toMatchObject({ type: "message", message: truncated });
				expect(session.agent.state.messages).toContain(truncated);
			});
		});
	});

	it.each([
		{ order: "shake alone", methods: ["shake"] as const, compacts: false, message: "newest" },
		{ order: "shake and a summary", methods: ["shake", "soft"] as const, compacts: true, message: "newest" },
		{ order: "shake and a summary", methods: ["shake", "soft"] as const, compacts: true, message: "only" },
	])("recovers with $order when a paste in the $message message overflows the window", async testCase => {
		const { methods, compacts, message } = testCase;
		if (message === "only") {
			await session.dispose();
			sessionManager = SessionManager.inMemory();
			session = createTestSession(sessionManager);
		}
		cfgCompactionMethodOrder.set(session.settings, [...methods]);
		cfgContextPromotionEnabled.set(session.settings, false);
		compactHookEnabled = compacts;
		const { resume } = spyLoop();
		const paste = `\`\`\`\n${"pasted log line\n".repeat(60_000)}\`\`\``;
		if (message === "newest") {
			sessionManager.appendMessage({ role: "user", content: "earlier request", timestamp: Date.now() });
			sessionManager.appendMessage(
				assistant({ content: [{ type: "text", text: "earlier answer" }], stopReason: "stop" }),
			);
		}
		sessionManager.appendMessage({ role: "user", content: `Find the error:\n${paste}`, timestamp: Date.now() });
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

		await endTurn(overflow(), { compacts, persist: true });

		expect(resume).toHaveBeenCalledTimes(1);
		const kept = JSON.stringify(sessionManager.buildSessionContext().messages);
		expect(kept).toContain("Find the error:");
		expect(kept).not.toContain("pasted log line");
		if (message === "newest") expect(kept).toContain("earlier answer");
	});

	it.each([
		{
			name: "drops the paste when a summary would lose it too",
			historyLines: 24_000,
			pasteLines: 10_000,
			reads: 3,
			keeps: "history",
		},
		{
			name: "keeps the paste when a summary alone makes room",
			historyLines: 30_000,
			pasteLines: 10_000,
			reads: 0,
			keeps: "paste",
		},
		{
			name: "keeps the paste when dropping it makes too little room",
			historyLines: 40_000,
			pasteLines: 40_000,
			reads: 0,
			keeps: "paste",
		},
		{
			name: "keeps the paste when a summary that replaces an earlier one makes room",
			earlierSummaryLines: 3_000,
			historyLines: 10_000,
			pasteLines: 37_500,
			reads: 0,
			keeps: "paste",
		},
	])("$name on an overflow with shake before a summary", async testCase => {
		const { earlierSummaryLines, historyLines, pasteLines, reads, keeps } = testCase;
		cfgCompactionMethodOrder.set(session.settings, ["shake", "soft"]);
		cfgContextPromotionEnabled.set(session.settings, false);
		const { resume } = spyLoop();
		if (earlierSummaryLines) {
			const firstKept = sessionManager.appendMessage({ role: "user", content: "go on", timestamp: Date.now() });
			sessionManager.appendCompaction("older summary line\n".repeat(earlierSummaryLines), undefined, firstKept, 0);
		}
		sessionManager.appendMessage(
			assistant({ content: [{ type: "text", text: "earlier answer line\n".repeat(historyLines) }] }),
		);
		const paste = `\`\`\`\n${"pasted log line\n".repeat(pasteLines)}\`\`\``;
		sessionManager.appendMessage({ role: "user", content: `Find the error:\n${paste}`, timestamp: Date.now() });
		for (let i = 0; i < reads; i++) {
			const toolCallId = `call-read-${i}`;
			sessionManager.appendMessage(
				assistant({
					content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: `log-${i}.ts` } }],
					stopReason: "toolUse",
				}),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: `source of file ${i}\n`.repeat(1_800) }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

		await endTurn(overflow(), { persist: true });

		expect(resume).toHaveBeenCalledTimes(1);
		const kept = JSON.stringify(sessionManager.buildSessionContext().messages);
		expect({
			history: kept.includes("earlier answer line"),
			paste: kept.includes("pasted log line"),
			reads: kept.split(`source of file ${reads - 1}`).length - 1,
			summarized: lastCompaction() !== undefined,
		}).toEqual({
			history: keeps === "history",
			paste: keeps === "paste",
			reads: reads > 0 ? 1_800 : 0,
			summarized: keeps === "paste",
		});
	});

	it("does not retry when a shake is cancelled as it drops the newest message's paste", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["shake"]);
		cfgContextPromotionEnabled.set(session.settings, false);
		const { resume } = spyLoop();
		const paste = `\`\`\`\n${"pasted log line\n".repeat(60_000)}\`\`\``;
		sessionManager.appendMessage({ role: "user", content: `Find the error:\n${paste}`, timestamp: Date.now() });
		const ends: { aborted: boolean; willRetry: boolean }[] = [];
		session.subscribe(event => {
			// The saved edit announces its transcript marker before the shake returns.
			if (event.type === "message_start" && event.message.role === "custom") session.abortCompaction();
			if (event.type === "auto_compaction_end") ends.push({ aborted: event.aborted, willRetry: event.willRetry });
		});

		await endTurn(overflow(), { persist: true });

		expect(JSON.stringify(sessionManager.buildSessionContext().messages)).not.toContain("pasted log line");
		expect(ends).toEqual([{ aborted: true, willRetry: false }]);
		expect(resume).not.toHaveBeenCalled();
		// The failed turn must not come back on top of the saved edit.
		expect(branchHasAssistant("error", OVERFLOW_ERROR)).toBe(false);
	});

	it.each([
		{
			ending: "a finished reply",
			reply: () =>
				assistant({ content: [{ type: "text", text: "Found it." }], stopReason: "stop", usage: usage(60_000) }),
		},
		{ ending: "a reply cut at its length", reply: () => lengthStop([], 60_000) },
	])(
		"keeps a fitting paste in the newest message when shake alone stays above a low threshold after $ending",
		async ({ reply }) => {
			cfgCompactionMethodOrder.set(session.settings, ["shake"]);
			cfgCompactionThresholdTokens.set(session.settings, 20_000);
			cfgContextPromotionEnabled.set(session.settings, false);
			compactHookEnabled = false;
			spyLoop();
			const paste = `\`\`\`\n${"pasted log line\n".repeat(10_000)}\`\`\``;
			sessionManager.appendMessage({ role: "user", content: `Find the error:\n${paste}`, timestamp: Date.now() });

			await endTurn(reply(), { persist: true });

			expect(JSON.stringify(sessionManager.buildSessionContext().messages)).toContain("pasted log line");
		},
	);

	it("retries an overflow that shake alone brings back inside the window but not below a low threshold", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["shake"]);
		cfgCompactionThresholdTokens.set(session.settings, 5_000);
		cfgContextPromotionEnabled.set(session.settings, false);
		compactHookEnabled = false;
		const { resume } = spyLoop();
		const paste = `\`\`\`\n${"pasted log line\n".repeat(60_000)}\`\`\``;
		const typed = "Please keep every one of these typed words. ".repeat(3_000);
		sessionManager.appendMessage({ role: "user", content: `${typed}\n${paste}`, timestamp: Date.now() });

		await endTurn(overflow(), { persist: true });

		expect(resume).toHaveBeenCalledTimes(1);
		const kept = JSON.stringify(sessionManager.buildSessionContext().messages);
		expect(kept).toContain("Please keep every one of these typed words.");
		expect(kept).not.toContain("pasted log line");
	});

	it.each([
		{ order: "shake alone", methods: ["shake"] as const, compacts: false },
		{ order: "shake before a summary", methods: ["shake", "soft"] as const, compacts: true },
	])(
		"retries an overflow with $order when the initial shake pass already fits the window above a low threshold",
		async ({ methods, compacts }) => {
			cfgCompactionMethodOrder.set(session.settings, [...methods]);
			cfgCompactionThresholdTokens.set(session.settings, 5_000);
			cfgContextPromotionEnabled.set(session.settings, false);
			compactHookEnabled = compacts;
			const { resume } = spyLoop();
			const toolCallId = "call-old-read";
			sessionManager.appendMessage(
				assistant({
					content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: "huge.log" } }],
					stopReason: "toolUse",
				}),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: "old tool output line\n".repeat(30_000) }],
				isError: false,
				timestamp: Date.now(),
			});
			sessionManager.appendMessage(assistant({ content: [{ type: "text", text: "Read it." }] }));
			const typed = "Please keep every one of these typed words. ".repeat(3_000);
			sessionManager.appendMessage({ role: "user", content: typed, timestamp: Date.now() });
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

			await endTurn(overflow(), { persist: true });

			expect(resume).toHaveBeenCalledTimes(1);
			expect(lastCompaction()).toBeUndefined();
			expect(branchHasAssistant("error", OVERFLOW_ERROR)).toBe(false);
			const kept = JSON.stringify(sessionManager.buildSessionContext().messages);
			expect(kept).toContain("Please keep every one of these typed words.");
			expect(kept).not.toContain("old tool output line");
		},
	);

	it("durably caps repeated empty length-stop recovery across restart (#10594)", async () => {
		// An empty zero-token `length` turn with no handoff document re-entered
		// shake-retry ~once/second and persisted hundreds of empty turns.
		await session.dispose();
		const tempDir = TempDir.createSync("pi-incomplete-recovery-cap-");
		tempDirs.push(tempDir);
		const sessionDir = path.join(tempDir.path(), "sessions");
		sessionManager = SessionManager.create(tempDir.path(), sessionDir);
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		session = createTestSession(sessionManager);
		cfgCompactionMethodOrder.set(session.settings, ["shake"]);
		cfgCompactionKeepRecentTokens.set(session.settings, 1);
		cfgContextPromotionEnabled.set(session.settings, false);
		compactHookEnabled = false;
		const { resume } = spyLoop();
		const errorNotices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error") errorNotices.push(event.message);
		});

		// Drive the retry loop until recovery declines to schedule a continuation.
		let attempts = 0;
		for (let i = 0; i < 20; i++) {
			const before = resume.mock.calls.length;
			await endTurn(assistant({ content: [], stopReason: "length", timestamp: Date.now() + i }), {
				compacts: false,
				persist: true,
			});
			attempts++;
			if (resume.mock.calls.length === before) break;
		}

		expect(attempts).toBe(INCOMPLETE_RECOVERY_MAX_RETRIES + 1);
		expect(resume).toHaveBeenCalledTimes(INCOMPLETE_RECOVERY_MAX_RETRIES);
		expect(errorNotices.some(message => /length/i.test(message))).toBe(true);
		// The dropped turn's failure must stay visible, or the task executor re-prompts into the loop.
		expect(session.getLastAssistantMessage()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("Length-stop recovery gave up"),
		});
		expect(branchHasAssistant("length")).toBe(false);

		// The durable branch marker, not the discarded physical leaf, selects the branch after restart.
		vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
		expect(await runPrintMode(session, { mode: "json", initialMessage: "continue" })).toBe(1);
		const reloaded = await SessionManager.open(sessionFile, sessionDir);
		expect(
			reloaded
				.getBranch()
				.some(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "length"),
		).toBe(false);
		await reloaded.close();
	});

	describe("length stop overlapping a speculative handoff", () => {
		/** Start an async speculative handoff from a sub-threshold turn and leave it running. */
		async function startSpeculativeHandoff(generate: () => Promise<string>) {
			cfgCompactionMethodOrder.set(session.settings, ["handoff"]);
			cfgCompactionAsyncEnabled.set(session.settings, true);
			cfgCompactionThresholdTokens.set(session.settings, 150_000);
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			cfgContextPromotionEnabled.set(session.settings, false);
			compactHookEnabled = false;
			const { resume } = spyLoop();
			const started = Promise.withResolvers<void>();
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
				started.resolve();
				return generate();
			});
			const trigger = assistant({ content: [{ type: "text", text: "working" }], usage: usage(143_000, 1_000) });
			sessionManager.appendMessage(trigger);
			emitTurn(trigger);
			await started.promise;
			expect(session.compactionSpeculation).toBe("running");
			await session.waitForIdle();
			return { resume, trigger };
		}

		it("settles an overlapping successful stop but resumes a thinking-only length stop", async () => {
			const handoffResult = Promise.withResolvers<string>();
			const { resume, trigger } = await startSpeculativeHandoff(() => handoffResult.promise);

			const ordinaryStop = assistant({
				content: [{ type: "text", text: "finished" }],
				usage: usage(143_000, 2_000),
				timestamp: trigger.timestamp + 1,
			});
			const ordinaryAgentEnd = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "agent_end") ordinaryAgentEnd.resolve();
			});
			sessionManager.appendMessage(ordinaryStop);
			session.agent.emitExternalEvent({ type: "message_end", message: ordinaryStop });
			await scheduler.yield();
			session.agent.emitExternalEvent({ type: "agent_end", messages: [ordinaryStop] });
			await ordinaryAgentEnd.promise;
			expect(session.compactionSpeculation).toBe("running");

			const stop = { ...lengthStop(thinking(), 150_000, 50_000), timestamp: trigger.timestamp + 2 };
			sessionManager.appendMessage(stop);
			session.agent.emitExternalEvent({ type: "message_end", message: stop });
			await scheduler.yield();
			session.agent.emitExternalEvent({ type: "agent_end", messages: [stop] });
			await scheduler.yield();
			handoffResult.resolve(HANDOFF_DOC);
			await session.waitForIdle();

			expect(resume).toHaveBeenCalledTimes(1);
			expect(sessionManager.getBranch().at(-1)).toMatchObject({ type: "compaction" });
			expect(branchHasAssistant("length")).toBe(false);
		});

		it.each([
			{ name: "retries an unsigned thinking-only stop" },
			{ name: "retries a signed thinking-only stop", signature: "sig" },
			{ name: "settles a stop with server-tool output and signed thinking", signature: "sig", serverTool: true },
			{ name: "settles a stop with signed narration", signature: "sig", narration: true },
		])(
			"$name while speculative handoff is still running",
			async ({ signature, serverTool = false, narration = false }) => {
				const handoffResult = Promise.withResolvers<string>();
				const { resume, trigger } = await startSpeculativeHandoff(() => handoffResult.promise);
				const thinkingStop: AssistantMessage = {
					...trigger,
					content: [
						{ type: "thinking", thinking: "unfinished reasoning", thinkingSignature: signature, narration },
					],
					timestamp: trigger.timestamp + 1,
				};
				if (serverTool) {
					thinkingStop.content.push(
						{
							type: "anthropicServerTool",
							block: {
								type: "server_tool_use",
								id: "search-1",
								name: "web_search",
								input: { query: "fixture" },
							},
						},
						{
							type: "anthropicServerTool",
							block: { type: "web_search_tool_result", tool_use_id: "search-1", content: [] },
						},
					);
				}
				try {
					sessionManager.appendMessage(thinkingStop);
					session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
					session.agent.emitExternalEvent({ type: "message_end", message: thinkingStop });
					await scheduler.yield();
					session.agent.emitExternalEvent({ type: "agent_end", messages: [thinkingStop] });
					await session.waitForIdle();

					expect(session.compactionSpeculation).toBe("running");
					expect(resume).toHaveBeenCalledTimes(serverTool || narration ? 0 : 1);
					if (!signature) {
						expect(sessionManager.getBranch()).not.toContainEqual(
							expect.objectContaining({ type: "message", message: thinkingStop }),
						);
					}
				} finally {
					handoffResult.resolve(HANDOFF_DOC);
				}
			},
		);

		it("resumes length recovery when overlapping speculation fails before agent_end", async () => {
			const releaseFailedHandoff = Promise.withResolvers<void>();
			let handoffCalls = 0;
			const { resume, trigger } = await startSpeculativeHandoff(async () => {
				handoffCalls++;
				if (handoffCalls > 1) return HANDOFF_DOC;
				await releaseFailedHandoff.promise;
				throw new Error("speculative handoff failed");
			});

			const stop = { ...lengthStop(thinking(), 150_000, 50_000), timestamp: trigger.timestamp + 1 };
			sessionManager.appendMessage(stop);
			session.agent.emitExternalEvent({ type: "message_end", message: stop });
			await scheduler.yield();
			releaseFailedHandoff.resolve();
			await scheduler.yield();
			expect(session.compactionSpeculation).toBe("idle");
			session.agent.emitExternalEvent({ type: "agent_end", messages: [stop] });
			await session.waitForIdle();

			expect(resume).toHaveBeenCalledTimes(1);
			expect(sessionManager.getBranch().at(-1)).toMatchObject({ type: "compaction" });
		});
	});

	it("auto-continues when residual sits at the recovery band but the trigger was already sub-band", async () => {
		// #3412 review: maintenance pruning already dropped the trigger under the band;
		// the old `residual < trigger` guard flagged a residual that merely held the
		// line as no-progress.
		activateOngoingGoal("recovery-band");
		// Exact band: floor(76384 * 0.8) = 61107.
		cfgCompactionThresholdTokens.set(session.settings, 76384);
		cfgCompactionThresholdPercent.set(session.settings, -1);
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		cfgCompactionDropUseless.set(session.settings, true);
		cfgCompactionSupersedeReads.set(session.settings, true);
		cfgCompactionKeepRecentTokens.set(session.settings, 10000);
		cfgCompactionReserveTokens.set(session.settings, 16384);
		// A large `useless` tool result plus tiny cache-warm follow-ups: maintenance
		// frees ~40k before compaction runs (the #3174 pruning shape).
		const now = Date.now();
		const toolCall = (id: string, name: string, args: Record<string, unknown>, timestamp: number) =>
			assistant({ content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", timestamp });
		sessionManager.appendMessage({ role: "user", content: "Investigate everything.", timestamp: now - 200 });
		sessionManager.appendMessage(toolCall("call-big", "grep", { pattern: "TODO" }, now - 180));
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-big",
			toolName: "grep",
			content: [{ type: "text", text: "match line\n".repeat(20000) }],
			isError: false,
			useless: true,
			timestamp: now - 170,
		});
		for (let i = 0; i < 4; i++) {
			const ts = now - 160 + i * 2;
			sessionManager.appendMessage(toolCall(`call-small-${i}`, "read", { path: `note-${i}.md` }, ts));
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: `call-small-${i}`,
				toolName: "read",
				content: [{ type: "text", text: `tiny note ${i}` }],
				isError: false,
				timestamp: ts + 1,
			});
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const { prompt } = spyLoop();
		residual(61_000);
		const notices = collectNotices();

		// Billed above the 76384 threshold so threshold compaction fires.
		await endTurn(
			assistant({
				content: [{ type: "text", text: "continuing." }],
				usage: usage(5000, 1000, 85000),
				timestamp: now,
			}),
		);

		expect(prompt).toHaveBeenCalledTimes(1);
		expect(notices()).toHaveLength(0);
	});

	describe("dead-end shake rescue", () => {
		it("auto-continues (no warning) when a shake rescue frees the oversized tail", async () => {
			activateOngoingGoal("shake-rescue");
			const { prompt } = spyLoop();
			const free = residualUntilFreed();
			const shake = vi.spyOn(session, "shake").mockImplementation(async () => {
				free();
				return ELIDE_TAIL;
			});
			const notices = collectNotices();

			await endTurn(highUsage());

			expect(shake).toHaveBeenCalledWith("elide", expect.anything());
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(notices()).toHaveLength(0);
			expect(notices("dead-end recovery")).toMatchObject([{ level: "info" }]);
		});

		it("still warns and stamps the compaction entry when a shake rescue cannot free the tail", async () => {
			const { prompt } = spyLoop();
			residual(190_000);
			const shake = vi.spyOn(session, "shake").mockResolvedValue(ELIDE_NOTHING);
			const notices = collectNotices();

			await endTurn(highUsage());

			expect(shake).toHaveBeenCalledWith("elide", expect.anything());
			expect(prompt).not.toHaveBeenCalled();
			expect(notices()).toMatchObject([{ level: "warning" }]);
			expect(notices("dead-end recovery")).toHaveLength(0);
			// The divider badges the pause and carries the warning across rebuilds/resume.
			expect(lastCompaction()?.warning).toBe(notices()[0].message);
		});

		it("auto-continues (no warning) when the image-drop tier frees an image-only tail", async () => {
			// Elide cannot touch images, so the second tier drops attached images.
			activateOngoingGoal("image-drop-rescue");
			const { prompt } = spyLoop();
			const free = residualUntilFreed();
			vi.spyOn(session, "shake").mockResolvedValue(ELIDE_NOTHING);
			const dropImages = vi.spyOn(session, "dropImages").mockImplementation(async () => {
				free();
				return { removed: 2, tokensFreed: 0 };
			});
			const notices = collectNotices();

			await endTurn(highUsage());

			expect(dropImages).toHaveBeenCalledTimes(1);
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(notices()).toHaveLength(0);
			expect(notices("dropped 2 attached images")).toMatchObject([{ level: "info" }]);
			expect(lastCompaction()?.warning).toBeUndefined();
		});

		it("re-prepares and compacts after a shake rescue frees the un-summarizable tail (#4786)", async () => {
			// A single oversized kept turn leaves nothing to summarize; after the rescue
			// elides it, prepareCompaction is retried and the normal compaction proceeds.
			activateOngoingGoal("rescue-refit");
			const firstKeptEntryId = sessionManager.getBranch().at(-1)?.id;
			if (!firstKeptEntryId) throw new Error("seeded entry has no id");
			const preparation: CompactionPreparation = {
				firstKeptEntryId,
				messagesToSummarize: [{ role: "user", content: "old", timestamp: Date.now() }],
				turnPrefixMessages: [],
				recentMessages: [],
				isSplitTurn: false,
				tokensBefore: 190_000,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: cfgCompaction.get(session.settings),
			};
			let shaken = false;
			vi.spyOn(compactionModule, "prepareCompaction").mockImplementation(() => (shaken ? preparation : undefined));
			const { prompt } = spyLoop();
			const free = residualUntilFreed();
			const shake = vi.spyOn(session, "shake").mockImplementation(async () => {
				shaken = true;
				free();
				return ELIDE_TAIL;
			});
			const notices = collectNotices();

			await endTurn(highUsage(), { requireResult: true });

			expect(shake).toHaveBeenCalledWith("elide", expect.anything());
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(notices()).toHaveLength(0);
			expect(notices("dead-end recovery")).toHaveLength(1);
		});

		it("still warns once when a no-preparation dead-end cannot be shaken", async () => {
			vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
			const { prompt, resume } = spyLoop();
			residual(190_000);
			const shake = vi.spyOn(session, "shake").mockResolvedValue(ELIDE_NOTHING);
			const notices = collectNotices();

			await endTurn(highUsage());

			expect(shake).toHaveBeenCalledWith("elide", expect.anything());
			expect(prompt).not.toHaveBeenCalled();
			expect(resume).not.toHaveBeenCalled();
			expect(notices()).toMatchObject([{ level: "warning" }]);
		});
	});
});
