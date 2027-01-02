import { asGlobalFetch } from "./helpers/fetch-mock";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type CompactionMethod,
	HandoffTimeoutError,
	resolveSpeculationMethod,
} from "@oh-my-pi/pi-coding-agent/session/compaction";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompactModule from "@oh-my-pi/snapcompact";

import {
	cfgCompaction,
	cfgCompactionAsyncEnabled,
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionRemoteEndpoint,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

const CONTEXT_WINDOW = 100_000;
const THRESHOLD = 50_000;
const SPECULATION_BAND_START = THRESHOLD - 8_192;
const LENGTH_FAILURE = () =>
	new compactionModule.NativeCompactionError(
		new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
	);
// The Anthropic Messages provider loop already retried this pre-response closure before compact() reported it.
const RETRIED_TRANSPORT_FAILURE = () =>
	new compactionModule.NativeCompactionError(
		new Error(
			"Anthropic compaction failed: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		),
		true,
	);

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(text: string, model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10_000,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10_100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("async speculative compaction", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let defaultModel: Model;
	let sessionManager: SessionManager;
	let maintenance: SessionMaintenance;
	let maintenanceSettings: Settings;
	let agent: Agent;
	let events: string[];

	function appendSummarizableConversation(): void {
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("response ".repeat(8_000), model));
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("final response", model));
	}

	type HostOptions = {
		asyncEnabled?: boolean;
		prePromptTokens?: number;
		methodOrder?: CompactionMethod[];
		experimental?: boolean;
		notesRollover?: boolean;
		recoveryTools?: boolean;
	} & Partial<
		Pick<
			SessionMaintenanceHost,
			| "obfuscatePreparationForProvider"
			| "convertToLlmForSideRequest"
			| "persistTurnMessagesForMidRunCompaction"
			| "generateHandoffDocument"
			| "extensionRunner"
			| "nonMessageTokenSource"
			| "printMode"
			| "shake"
		>
	>;

	function createMaintenance({
		asyncEnabled = true,
		prePromptTokens,
		methodOrder = ["soft"],
		experimental = false,
		notesRollover = true,
		recoveryTools = true,
		...overrides
	}: HostOptions = {}): SessionMaintenance {
		agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		maintenanceSettings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": asyncEnabled,
			"compaction.methodOrder": methodOrder,
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": experimental,
			"compaction.notesRollover": notesRollover,
		});
		const fields: Record<string, unknown> = {
			agent,
			sessionManager,
			settings: maintenanceSettings,
			modelRegistry,
			extensionRunner: undefined,
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			providerSessionState: new Map(),
			model: () => model,
			promptGeneration: () => 0,
			getContextBreakdown: () => (prePromptTokens === undefined ? undefined : { usedTokens: prePromptTokens }),
			hasExperimentalContextRolloverTools: () => recoveryTools,
			queueExperimentalContextNotesReminder: () => events.push("notes-reminder"),
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			emitSessionEvent: async (event: { type: string }) => void events.push(event.type),
			persistTurnMessagesForMidRunCompaction: async () => false,
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages,
			buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
			obfuscateTextForProvider: (text: string | undefined) => text,
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
			runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
			...overrides,
		};
		// Every other host callback is a no-op returning undefined.
		const host = new Proxy(fields, {
			get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
		}) as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	/** Spies `compact`; call `n` returns `summary n` plus `extra(n)`, after awaiting `before`. */
	function stubCompact(
		extra: (call: number) => Partial<compactionModule.CompactionResult> = () => ({}),
		before?: () => Promise<void>,
	) {
		let call = 0;
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			const n = ++call;
			await before?.();
			return {
				summary: `summary ${n}`,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
				...extra(n),
			};
		});
	}

	function stubSnapcompact() {
		return vi.spyOn(snapcompactModule, "compact").mockImplementation(async preparation => ({
			summary: "snapcompact archive",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
	}

	/** Holds the stubbed summarizer until `release()`. */
	function gate() {
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		return {
			started: started.promise,
			release: () => released.resolve(),
			hold: async () => {
				started.resolve();
				await released.promise;
			},
		};
	}

	function useModel(provider: string, id: string, methodOrder: CompactionMethod[] = ["remote"]): void {
		const bundled = getBundledModel(provider, id);
		if (!bundled) throw new Error(`Expected built-in ${provider}/${id}`);
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime(provider, "test-key");
		maintenance = createMaintenance({ methodOrder });
	}

	async function waitForState(state: "idle" | "running" | "armed"): Promise<void> {
		for (let microtask = 0; microtask < 100 && maintenance.speculationState !== state; microtask++) {
			await Promise.resolve();
		}
		if (maintenance.speculationState !== state) throw new Error(`Speculation did not become ${state}`);
	}

	async function arm(): Promise<void> {
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
	}

	const defer = (tokens: number) => maintenance.deferThresholdCompactionToSpeculation(tokens, CONTEXT_WINDOW);
	const runThreshold = (triggerContextTokens = THRESHOLD, pendingContextTokens?: number) =>
		maintenance.runAutoCompaction("threshold", false, { triggerContextTokens, pendingContextTokens });
	const compactions = () => sessionManager.getEntries().filter(entry => entry.type === "compaction");
	const lastCompaction = () => compactions().at(-1);
	const rewindLastReply = () => {
		const branch = sessionManager.getBranch();
		sessionManager.branch(branch[branch.length - 2].id);
	};

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in model");
		defaultModel = { ...bundled, contextWindow: CONTEXT_WINDOW };
	});

	beforeEach(() => {
		model = defaultModel;
		sessionManager = SessionManager.inMemory();
		events = [];
		appendSummarizableConversation();
		maintenance = createMaintenance();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	it("reminds only near threshold once per experimental window, including the first and reset windows", async () => {
		maintenance = createMaintenance({ experimental: true });
		const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		const reminders = () => events.filter(event => event === "notes-reminder").length;
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(reminders()).toBe(0);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		maintenance.resetForNewPrompt();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 1, CONTEXT_WINDOW);
		expect(reminders()).toBe(1);
		expect(maintenance.speculationState).toBe("idle");

		await runThreshold();
		expect(lastCompaction()?.details).toEqual({ kind: "experimental-context-rollover", version: 1 });
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(2);
		sessionManager.appendResetBoundary();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(3);
		expect(network).not.toHaveBeenCalled();
	});

	it("keeps the notebook through the configured summary when notes rollover is off", async () => {
		sessionManager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "Ship after the backup." });
		sessionManager.appendMessage(userMessage("next request"));
		sessionManager.appendMessage(assistantMessage("next response", model));
		maintenance = createMaintenance({ experimental: true, notesRollover: false });
		stubCompact();
		await arm();
		expect(events).toContain("notes-reminder");
		await runThreshold();
		expect(lastCompaction()).toMatchObject({ summary: "summary 1", details: {} });
		expect(JSON.stringify(sessionManager.buildSessionContext().messages)).toContain("Ship after the backup.");
	});

	it("keeps the running request after new_context and returns to the methods with the next one", async () => {
		maintenance = createMaintenance({ experimental: true, notesRollover: false });
		const compact = stubCompact();
		sessionManager.appendMessage(userMessage("Ship the audit."));
		sessionManager.appendMessage(assistantMessage("first step", model));
		sessionManager.appendMessage(assistantMessage("second step", model));
		await maintenance.runAutoCompaction("threshold", false, { explicitNewContextRequest: true });
		sessionManager.appendMessage({ ...userMessage("Do not deploy."), steering: true });
		sessionManager.appendMessage(assistantMessage("third step", model));
		sessionManager.appendMessage(assistantMessage("fourth step", model));
		await runThreshold();
		expect(compactions()).toHaveLength(2);
		expect(compact).not.toHaveBeenCalled();
		const context = JSON.stringify(sessionManager.buildSessionContext().messages);
		for (const text of ["Ship the audit.", "Do not deploy."]) expect(context).toContain(text);

		sessionManager.appendMessage(userMessage("Next task."));
		sessionManager.appendMessage(assistantMessage("next response", model));
		await runThreshold();
		expect(compact).toHaveBeenCalledTimes(1);
	});

	it("keeps a steer after new_context in a reset session that a peer message woke", async () => {
		maintenance = createMaintenance({ experimental: true, notesRollover: false });
		const compact = stubCompact();
		const wakeFromPeer = () => {
			sessionManager.appendResetBoundary();
			const details = { id: "peer", from: "Peer", message: "The build is green." };
			sessionManager.appendCustomMessageEntry("irc:incoming", details.message, true, details, "agent");
			sessionManager.appendMessage(assistantMessage("first step", model));
		};
		wakeFromPeer();
		sessionManager.appendMessage({ ...userMessage("Do not deploy."), steering: true });
		sessionManager.appendMessage(assistantMessage("second step", model));
		sessionManager.appendMessage(assistantMessage("third step", model));
		await maintenance.runAutoCompaction("threshold", false, { explicitNewContextRequest: true });
		expect(compactions()).toHaveLength(1);
		sessionManager.appendMessage(assistantMessage("fourth step", model));
		sessionManager.appendMessage(assistantMessage("fifth step", model));
		await runThreshold();
		expect(compactions()).toHaveLength(2);
		expect(JSON.stringify(sessionManager.buildSessionContext().messages)).toContain("Do not deploy.");
		expect(compact).not.toHaveBeenCalled();

		// A rollover from before the latest reset has nothing left to carry over.
		wakeFromPeer();
		sessionManager.appendMessage(assistantMessage("second step", model));
		await runThreshold();
		expect(compact).toHaveBeenCalledTimes(1);
	});

	it("reminds again after a shake when notes rollover is off", async () => {
		const call = { type: "toolCall" as const, id: "big", name: "bash", arguments: { command: "cat log" } };
		sessionManager.appendMessage({ ...assistantMessage("", model), content: [call], stopReason: "toolUse" });
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "big",
			toolName: "bash",
			content: [{ type: "text", text: "log line\n".repeat(20_000) }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(assistantMessage("read it ".repeat(40_000), model));
		maintenance = createMaintenance({
			experimental: true,
			notesRollover: false,
			methodOrder: ["shake"],
			shake: (mode, opts) => maintenance.shake(mode, opts),
		});
		const reminders = () => events.filter(event => event === "notes-reminder").length;
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(1);
		await runThreshold();
		expect(compactions()).toHaveLength(0);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(2);
	});

	it.each([
		{ cache: "never", phase: "pre_turn", methods: ["handoff", "soft"], handoff: false },
		{ cache: "never", phase: "mid_turn", methods: ["handoff", "soft"], handoff: false },
		{ cache: "turn-end", phase: "mid_turn", methods: ["handoff", "soft"], handoff: false },
		{ cache: "turn-end", phase: "pre_turn", methods: ["handoff", "soft"], handoff: true },
		{ cache: "always", phase: "mid_turn", methods: ["handoff", "soft"], handoff: true },
		// The live session is warm between turns only.
		{ cache: "never", session: "live", phase: "pre_turn", methods: ["handoff", "soft"], handoff: true },
		{ cache: "never", session: "live", phase: "mid_turn", methods: ["handoff", "soft"], handoff: false },
		// Compacting cold beats not compacting at all.
		{ cache: "never", phase: "pre_turn", methods: ["handoff"], handoff: true },
	] as Array<{
		cache: Model["sideTurnCache"];
		session?: Model["handoffSession"];
		phase: "pre_turn" | "mid_turn";
		methods: CompactionMethod[];
		handoff: boolean;
	}>)(
		"threshold compaction with side-turn-cache $cache, handoff-session $session at $phase over $methods runs handoff: $handoff",
		async ({ cache, session, phase, methods, handoff }) => {
			model = { ...defaultModel, sideTurnCache: cache, handoffSession: session };
			const generateHandoffDocument = vi.fn<SessionMaintenanceHost["generateHandoffDocument"]>(
				async () => "## Goal\nContinue",
			);
			const compactSpy = stubCompact();
			maintenance = createMaintenance({ asyncEnabled: false, methodOrder: methods, generateHandoffDocument });
			await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD, phase });
			expect(generateHandoffDocument).toHaveBeenCalledTimes(handoff ? 1 : 0);
			if (handoff) expect(generateHandoffDocument.mock.calls[0]![1].betweenTurns).toBe(phase === "pre_turn");
			expect(compactSpy).toHaveBeenCalledTimes(handoff ? 0 : 1);
			expect(compactions()).toHaveLength(1);
		},
	);

	const interceptingExtension = {
		hasHandlers: (event: string) => event === "session_before_compact",
		emit: async () => undefined,
	} as unknown as SessionMaintenanceHost["extensionRunner"];
	const prepared = { thresholdPercent: 50, speculationPercent: (SPECULATION_BAND_START / CONTEXT_WINDOW) * 100 };
	const blocking = { thresholdPercent: 50, speculationPercent: null };
	it.each<{ when: string; options: HostOptions; textOnly?: boolean; expected: object | null }>([
		{ when: "a summary is prepared", options: {}, expected: prepared },
		{ when: "background preparation is off", options: { asyncEnabled: false }, expected: blocking },
		{
			when: "an extension intercepts compaction",
			options: { extensionRunner: interceptingExtension },
			expected: blocking,
		},
		{ when: "rollover needs no method", options: { experimental: true, methodOrder: [] }, expected: blocking },
		{
			when: "the only method needs images on a text-only model",
			options: { methodOrder: ["snapcompact"] },
			textOnly: true,
			expected: null,
		},
		{
			when: "fixed context overfills the threshold",
			options: { nonMessageTokenSource: () => ({ systemPrompt: ["word ".repeat(CONTEXT_WINDOW)] }) },
			expected: null,
		},
	])("reports the boundaries a threshold pass acts on when $when", async ({ options, textOnly, expected }) => {
		if (textOnly) model = { ...defaultModel, input: ["text"] };
		stubCompact();
		maintenance = createMaintenance(options);
		expect(maintenance.compactionBoundaries).toEqual(expected as never);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		if (expected) expect(maintenance.speculationState !== "idle").toBe(expected === prepared);
		await runThreshold();
		expect(compactions()).toHaveLength(expected ? 1 : 0);
	});

	it("keeps legacy speculation when experimental recovery tools are unavailable", async () => {
		maintenance = createMaintenance({ experimental: true, recoveryTools: false });
		const compactSpy = stubCompact();
		await arm();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).not.toContain("notes-reminder");
	});

	it.each([THRESHOLD - 1_000, THRESHOLD + 1_000])(
		"does not start a summary after a final print answer at %i tokens",
		async input => {
			maintenance = createMaintenance({ printMode: true, prePromptTokens: THRESHOLD + 1_000 });
			const compact = stubCompact();
			const answer = assistantMessage("Done.", model);
			answer.usage.totalTokens = input;
			await maintenance.checkCompaction(answer);
			await maintenance.speculationCompletion();
			expect(compact).not.toHaveBeenCalled();

			await maintenance.runPrePromptCompactionIfNeeded([userMessage("Continue.")]);
			await waitForState("armed");
			expect(compact).toHaveBeenCalledTimes(1);
		},
	);

	it("recovers from a failed compaction between print prompts without summarizing the final answer", async () => {
		maintenance = createMaintenance({ printMode: true, asyncEnabled: false, prePromptTokens: THRESHOLD + 1_000 });
		const compact = stubCompact(n => (n === 1 ? { summary: "expanding summary ".repeat(20_000) } : {}));
		const high = assistantMessage("Large answer", model);
		high.usage.totalTokens = THRESHOLD + 1_000;
		expect((await maintenance.checkCompaction(high)).automaticContinuationBlocked).toBe(true);
		cfgCompactionAsyncEnabled.override(maintenanceSettings, true);
		await maintenance.runPrePromptCompactionIfNeeded([userMessage("Try again.")]);
		expect(maintenance.speculationState).toBe("idle");

		const recovered = assistantMessage("Done.", model);
		recovered.usage.totalTokens = 39_000;
		await maintenance.checkCompaction(recovered);
		expect(compact).toHaveBeenCalledTimes(1);
		await maintenance.runPrePromptCompactionIfNeeded([userMessage("Continue.")]);
		await waitForState("armed");
		expect(compact).toHaveBeenCalledTimes(2);
	});

	it("commits an already prepared summary when a print answer crosses the threshold", async () => {
		maintenance = createMaintenance({ printMode: true });
		const compact = stubCompact();
		await arm();
		const answer = assistantMessage("Done.", model);
		answer.usage.totalTokens = THRESHOLD + 1_000;
		await maintenance.checkCompaction(answer);
		expect(lastCompaction()?.summary).toBe("summary 1");
		expect(compact).toHaveBeenCalledTimes(1);
	});

	it("still runs blocking compaction past the grace cap in print mode", async () => {
		maintenance = createMaintenance({ printMode: true });
		const compact = stubCompact();
		const answer = assistantMessage("Done.", model);
		answer.usage.totalTokens = THRESHOLD + 8_192;
		await maintenance.checkCompaction(answer);
		expect(lastCompaction()?.summary).toBe("summary 1");
		expect(compact).toHaveBeenCalledTimes(1);
	});

	it.each(["long-lived session", "print run with a queued follow-up"])(
		"prepares a summary for the next prompt in a %s",
		async host => {
			if (host === "print run with a queued follow-up") {
				maintenance = createMaintenance({ printMode: true });
				agent.followUp(userMessage("Continue."));
			}
			const compact = stubCompact();
			const answer = assistantMessage("Done.", model);
			answer.usage.totalTokens = THRESHOLD - 1_000;
			await maintenance.checkCompaction(answer);
			await waitForState("armed");
			await runThreshold();
			expect(lastCompaction()?.summary).toBe("summary 1");
			expect(compact).toHaveBeenCalledTimes(1);
		},
	);

	it("does not call the summarizer below the speculative band, then arms inside it", async () => {
		const compactSpy = stubCompact();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("does not recall unused memory while arming native Codex compaction", async () => {
		useModel("openai-codex", "gpt-5.6-sol");
		cfgMemoryBackend.override(maintenanceSettings, "hindsight");
		const recallSpy = vi.spyOn(hindsightBackend, "preCompactionContext").mockResolvedValue("fresh memory");
		stubCompact(() => ({
			preserveData: { openaiRemoteCompaction: { provider: model.provider, replacementHistory: [] } },
		}));
		await arm();
		expect(recallSpy).not.toHaveBeenCalled();
	});

	it("applies an Anthropic snapshot after append-only growth without dropping its tail or new turns", async () => {
		useModel("anthropic", "claude-sonnet-4-6");
		const held = gate();
		const compactSpy = stubCompact(
			() => ({
				preserveData: {
					anthropicCompaction: { provider: "anthropic", content: "summary 1", signature: "snapshot-signature" },
				},
			}),
			held.hold,
		);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await held.started;
		const snapshotLeafId = sessionManager.getBranch().at(-1)?.id;
		// Growth beyond the recovery band does not change the signed snapshot.
		const added = [
			userMessage(`post-snapshot request ${"growth ".repeat(45_000)}`),
			assistantMessage("post-snapshot reply", model),
		];
		for (const message of added) sessionManager.appendMessage(message);
		held.release();
		await waitForState("armed");

		await runThreshold();
		expect(lastCompaction()?.providerReplayThroughEntryId).toBe(snapshotLeafId);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		const rebuilt = sessionManager.buildSessionContext().messages;
		for (const messages of [agent.state.messages, rebuilt]) {
			expect(messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user", "assistant"]);
			expect(messages[0]).toMatchObject({ providerPayload: { signature: "snapshot-signature" } });
			expect(messages.slice(-2)).toEqual(added);
		}
	});

	it("invalidates an Anthropic snapshot when its prefix is rewound", async () => {
		useModel("anthropic", "claude-sonnet-4-6");
		const compactSpy = stubCompact(n => ({
			preserveData: {
				anthropicCompaction: { provider: "anthropic", content: `summary ${n}`, signature: `signature ${n}` },
			},
		}));
		await arm();
		rewindLastReply();
		sessionManager.appendMessage(assistantMessage("rewritten prefix", model));
		sessionManager.appendMessage(userMessage("new suffix"));

		await runThreshold();
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it("preserves an in-flight native interval through the next compaction", async () => {
		useModel("openai", "gpt-5");
		const held = gate();
		stubCompact(
			() => ({
				preserveData: {
					openaiRemoteCompaction: {
						version: "v2",
						provider: model.provider,
						replacementHistory: [{ type: "compaction_summary", summary: "snapshot" }],
						usedTokens: 1_000,
					},
				},
			}),
			held.hold,
		);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await held.started;
		sessionManager.appendMessage(userMessage("post-snapshot request"));
		sessionManager.appendMessage({
			...assistantMessage("", model),
			content: [{ type: "toolCall", id: "call-after-snapshot", name: "read", arguments: { path: "src/index.ts" } }],
			stopReason: "toolUse",
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-after-snapshot",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(userMessage("post-snapshot follow-up"));
		held.release();
		await waitForState("armed");

		await runThreshold();
		expect(agent.state.messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
		expect(agent.state.messages[1]).toMatchObject({ content: [{ type: "text", text: "post-snapshot request" }] });

		const prepare = () => {
			const preparation = compactionModule.prepareCompaction(
				sessionManager.getBranch(),
				{ ...compactionModule.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
				model,
				agent.tokenizer,
			);
			if (!preparation) throw new Error("Expected a compactable branch");
			const all = [
				...preparation.messagesToSummarize,
				...preparation.turnPrefixMessages,
				...preparation.recentMessages,
			];
			return { preparation, all };
		};
		const replayedInterval = agent.state.messages.slice(1);
		// The journal still ends at the compaction record, but the payload does
		// not cover the user/tool exchange appended after its snapshot.
		const next = prepare();
		expect(next.all).toEqual(replayedInterval);
		expect(next.preparation.recentMessages.map(message => message.role)).toEqual(["user"]);

		const afterCommit = userMessage("request after native commit");
		sessionManager.appendMessage(afterCommit);
		const later = prepare();
		expect(later.all).toEqual([...replayedInterval, afterCommit]);
		expect(later.preparation.previousPreserveData).toEqual(next.preparation.previousPreserveData);

		sessionManager.appendResetBoundary();
		const fresh = [userMessage("fresh history after clear"), userMessage("fresh retained request")];
		for (const message of fresh) sessionManager.appendMessage(message);
		const cleared = prepare();
		expect(cleared.preparation.previousPreserveData).toBeUndefined();
		expect(cleared.all).toEqual(fresh);
	});

	/** Two parallel calls and their results, in the order a turn stores them. */
	function toolBatch(): [AssistantMessage, ToolResultMessage, ToolResultMessage] {
		const callIds = ["call-1", "call-2"];
		const [first, second] = callIds.map((toolCallId): ToolResultMessage => ({
			role: "toolResult",
			toolCallId,
			toolName: "read",
			content: [{ type: "text", text: `content of ${toolCallId}` }],
			isError: false,
			timestamp: Date.now(),
		}));
		return [
			{
				...assistantMessage("", model),
				content: callIds.map(id => ({ type: "toolCall", id, name: "read", arguments: {} })),
				stopReason: "toolUse",
			},
			first,
			second,
		];
	}

	it("keeps a tool batch whole in the kept tail when its results are still being stored", async () => {
		useModel("openai-codex", "gpt-5.6-sol");
		const compactSpy = stubCompact(() => ({
			preserveData: {
				openaiRemoteCompaction: {
					version: "v2",
					provider: model.provider,
					replacementHistory: [{ type: "compaction_summary", summary: "snapshot" }],
					usedTokens: 1_000,
				},
			},
		}));
		const beforeBatch = sessionManager.getBranch().at(-1)?.id;
		const [batch, first, second] = toolBatch();
		sessionManager.appendMessage(batch);
		sessionManager.appendMessage(first);
		// A turn boundary does not wait for the journal: both tools are done, one result is stored.
		await arm();
		sessionManager.appendMessage(second);
		await runThreshold();

		const [{ messagesToSummarize, turnPrefixMessages, recentMessages }] = compactSpy.mock.calls[0];
		expect([...messagesToSummarize, ...turnPrefixMessages, ...recentMessages]).not.toContainEqual(batch);
		// The prepared result was committed, not a blocking retry.
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(lastCompaction()?.providerReplayThroughEntryId).toBe(beforeBatch);
		expect(sessionManager.buildSessionContext().messages.slice(-3)).toEqual([batch, first, second]);
	});

	it("routes speculative compaction through the session secret boundary", async () => {
		model = { ...getBundledModel("openai", "gpt-5")!, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({
			methodOrder: ["remote"],
			obfuscatePreparationForProvider: preparation => ({ ...preparation, previousSummary: "MARKED PREVIOUS" }),
			convertToLlmForSideRequest: messages =>
				messages.map(message =>
					"content" in message && typeof message.content === "string"
						? { ...message, content: `MARKED:${message.content}` }
						: message,
				) as never,
		});
		const compactSpy = stubCompact();
		await arm();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		const [capturedPreparation, , , , , capturedOptions] = compactSpy.mock.calls[0] ?? [];
		expect(capturedPreparation?.previousSummary).toBe("MARKED PREVIOUS");
		const converted = capturedOptions?.convertToLlm?.([{ role: "user", content: "probe", timestamp: 1 }]);
		expect(converted?.[0]).toMatchObject({ role: "user", content: "MARKED:probe" });
	});

	it("discards stale remote speculation when visible native replacement history exceeds recovery headroom", async () => {
		useModel("openai", "gpt-5");
		const nativeCompactionItem = { type: "compaction", encrypted_content: "opaque-state" };
		const retainedNativeMessage = {
			role: "user",
			content: [{ type: "input_text", text: "native-history-token ".repeat(45_000) }],
		};
		const compactSpy = stubCompact(n =>
			n === 1
				? {
						preserveData: {
							openaiRemoteCompaction: {
								provider: model.provider,
								replacementHistory: [retainedNativeMessage, nativeCompactionItem],
								compactionItem: nativeCompactionItem,
							},
						},
					}
				: {},
		);
		await arm();
		sessionManager.appendMessage(userMessage("post-snapshot request"));

		await runThreshold(THRESHOLD + 1_000);
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it("keeps a shrinking native compaction even when its opaque ciphertext is large", async () => {
		model = { ...getBundledModel("openai", "gpt-5")!, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({ asyncEnabled: false, methodOrder: ["remote"] });
		const nativeCompactionItem = { type: "compaction", encrypted_content: "opaque-native-state ".repeat(50_000) };
		stubCompact(() => ({
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [nativeCompactionItem],
					compactionItem: nativeCompactionItem,
				},
			},
		}));

		await runThreshold();
		expect(lastCompaction()?.method).toBe("remote");
		expect(lastCompaction()?.tokensAfter).toBeLessThan(THRESHOLD);
		expect(agent.state.messages[0]).toMatchObject({
			role: "compactionSummary",
			providerPayload: { type: "openaiResponsesHistory", items: [nativeCompactionItem] },
		});
	});

	it("does not use cleared native history to accept an expanding post-clear summary", async () => {
		sessionManager.appendCompaction("old native summary", undefined, "", THRESHOLD, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [
						{ role: "user", content: [{ type: "input_text", text: "cleared history ".repeat(40_000) }] },
					],
				},
			},
		});
		sessionManager.appendResetBoundary();
		const freshUser = userMessage("fresh conversation ".repeat(400));
		sessionManager.appendMessage(freshUser);
		sessionManager.appendMessage(assistantMessage("fresh response ".repeat(400), model));
		sessionManager.appendMessage(userMessage("retained request"));
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		stubCompact(() => ({ summary: "expanding summary ".repeat(4_000) }));

		const result = await runThreshold();
		expect(result.automaticContinuationBlocked).toBe(true);
		expect(compactions()).toHaveLength(1);
		expect(agent.state.messages[0]).toEqual(freshUser);
	});

	/** A short conversation ending in `last`. */
	function appendShortConversation(last: AssistantMessage): AssistantMessage {
		sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(userMessage("earlier request ".repeat(400)));
		sessionManager.appendMessage(assistantMessage("earlier response ".repeat(400), model));
		sessionManager.appendMessage(userMessage("retained request"));
		sessionManager.appendMessage(last);
		return last;
	}

	it("neither speculates nor compacts again once compaction could not get under the ceiling", async () => {
		const boundary = assistantMessage("tool boundary", model);
		boundary.usage = { ...boundary.usage, input: THRESHOLD + 1_000, output: 0, totalTokens: THRESHOLD + 1_000 };
		appendShortConversation(boundary);
		maintenance = createMaintenance({
			asyncEnabled: false,
			persistTurnMessagesForMidRunCompaction: async () => true,
		});
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const activeMessages = agent.state.messages;
		const compactSpy = stubCompact(() => ({ summary: "expanding summary ".repeat(20_000) }));
		const context = { message: boundary, toolResults: [], willContinue: true };
		const midRun = async () => {
			await maintenance.maintainContextMidRun(activeMessages, undefined, context);
			await maintenance.speculationCompletion();
		};

		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		cfgCompactionAsyncEnabled.override(maintenanceSettings, true);
		// A new cut point does not lift the stop either.
		const nextRequest = userMessage("new request opens a cut point");
		sessionManager.appendMessage(nextRequest);
		activeMessages.push(nextRequest);
		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(compactions()).toHaveLength(0);
	});

	/** A short conversation ending in a tool call whose result has not arrived. */
	function appendPendingToolCall(): AssistantMessage {
		return appendShortConversation({
			...assistantMessage("", model),
			content: [{ type: "toolCall", id: "call-1", name: "wait", arguments: {} }],
			stopReason: "toolUse",
		});
	}

	it("uses the live post-rescue token count and the persisted count after a reload", async () => {
		const kept = () => maintenance.bridgeCompactionEstimate(80_000)?.keptTokens;
		using dir = TempDir.createSync("bridge-estimate-");
		sessionManager = SessionManager.create(dir.path(), dir.path());
		try {
			maintenance = createMaintenance({ methodOrder: ["handoff"] });
			const root = sessionManager.appendMessage(userMessage("retained"));
			sessionManager.appendCompaction("summary", undefined, root, THRESHOLD, { tokensAfter: 4_000 });
			await sessionManager.ensureOnDisk();
			expect(kept()).toBe(4_000);
			const entry = sessionManager.getLeafEntry();
			if (entry?.type !== "compaction") throw new Error("Expected a compaction");
			entry.tokensAfter = 2_000;
			await sessionManager.rewriteEntries();
			expect(kept()).toBe(2_000);
			entry.tokensAfter = 1_000;
			expect(kept()).toBe(1_000);
			await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
			expect(kept()).toBe(2_000);
		} finally {
			await sessionManager.close();
		}
	});

	it("bridges a pending tool call from what preceded it and commits at the tool's turn end below the threshold", async () => {
		const pending = appendPendingToolCall();
		let handoffMessages: readonly AgentMessage[] | undefined;
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			persistTurnMessagesForMidRunCompaction: async () => true,
			generateHandoffDocument: async (_instructions, options) => {
				handoffMessages = options.messages;
				return "## Goal\nFinish once the tool returns.\n";
			},
		});
		// The live loop holds the call while its tool runs.
		agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
		expect(maintenance.bridgeCompactionEstimate(80_000)).toEqual({ summaryTokens: 5_000, keptTokens: 5_001 });

		expect(await maintenance.startBridgeCompaction()).toBe("armed");
		// The call's result has not arrived: the summarized request is the one the cache holds.
		expect(handoffMessages?.map(message => message.role)).toEqual(["user", "assistant", "user"]);

		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "wait",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: Date.now(),
		};
		sessionManager.appendMessage(result);
		agent.state.messages.push(result);
		await maintenance.maintainContextMidRun(agent.state.messages, undefined, {
			message: pending,
			toolResults: [result],
			willContinue: true,
		});

		expect(compactions()).toHaveLength(1);
		const roles = sessionManager.buildSessionContext().messages.map(message => message.role);
		expect(roles[0]).toBe("compactionSummary");
		expect(roles.slice(-2)).toEqual(["assistant", "toolResult"]);
	});

	it("reports whether a failed bridge reached the provider, and offers none without a bridge-capable method", async () => {
		const pending = appendPendingToolCall();
		for (const billed of [false, true]) {
			maintenance = createMaintenance({
				methodOrder: ["handoff"],
				generateHandoffDocument: async (_instructions, options) => {
					if (billed) options.onAttempt?.(assistantMessage("", model));
					return undefined;
				},
			});
			agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
			expect(maintenance.bridgeCompactionEstimate(80_000)).toBeDefined();
			expect(await maintenance.startBridgeCompaction()).toBe(billed ? "failed-accepted" : "failed-unaccepted");
			// The unusable handoff is not offered to the next long tool call.
			expect(maintenance.bridgeCompactionEstimate(80_000)).toBeUndefined();
		}

		// Soft summaries read nothing from the prompt cache; compaction hooks keep exact blocking semantics.
		expect(createMaintenance({ methodOrder: ["soft"] }).bridgeCompactionEstimate(80_000)).toBeUndefined();
		const hooked = createMaintenance({
			methodOrder: ["handoff"],
			extensionRunner: { hasHandlers: (event: string) => event === "session_before_compact" } as never,
		});
		expect(hooked.bridgeCompactionEstimate(80_000)).toBeUndefined();
	});

	it.each([
		[
			"a reset boundary",
			THRESHOLD,
			undefined,
			() => {
				sessionManager.appendResetBoundary();
				appendSummarizableConversation();
			},
		],
		[
			"post-snapshot branch growth prevents recovery headroom",
			THRESHOLD + 40_000,
			undefined,
			() => {
				// Pushes projected tokens above the recovery band (40k).
				sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));
			},
		],
		[
			"a persisted custom message prevents recovery headroom",
			THRESHOLD + 40_000,
			undefined,
			() => {
				// Custom messages participate in the rebuilt model context like an assistant turn.
				sessionManager.appendCustomMessageEntry(
					"skill-prompt",
					"large-custom-token ".repeat(45_000),
					true,
					undefined,
					"user",
				);
			},
		],
		[
			"a pending prompt exhausts recovery headroom",
			THRESHOLD + 45_000,
			45_000,
			() => {
				sessionManager.appendMessage(userMessage("post-snapshot request"));
			},
		],
	] as const)("discards an armed summary after %s and re-summarizes", async (_label, trigger, pending, change) => {
		const compactSpy = stubCompact();
		await arm();
		change();
		await runThreshold(trigger, pending);
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it.each<[string, HostOptions]>([
		["async compaction is disabled", { asyncEnabled: false }],
		// Snapcompact is local and effectively instant: no summarization latency to hide.
		["snapcompact leads the configured methods", { methodOrder: ["snapcompact", "soft"] }],
	])("neither speculates nor defers when %s", (_label, options) => {
		maintenance = createMaintenance(options);
		const compactSpy = vi.spyOn(compactionModule, "compact");
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(defer(THRESHOLD + 1)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("discards an armed summary when the real pass resolves to snapcompact", async () => {
		const compactSpy = stubCompact();
		const snapSpy = stubSnapcompact();
		await arm();
		// Method order changed after arming: the stale LLM summary must not override the local method.
		cfgCompactionMethodOrder.override(maintenanceSettings, ["snapcompact"]);

		await runThreshold();
		expect(snapSpy).toHaveBeenCalledTimes(1);
		expect(lastCompaction()?.summary).toBe("snapcompact archive");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("clears an armed speculation when manual compaction starts, re-issuing the agent's effective system prompt", async () => {
		// A per-turn `before_agent_start` override lives only on the agent; provider-native compaction
		// re-issues the live request, so it must carry that prompt to share the cached prefix.
		const compactSpy = stubCompact();
		agent.setSystemPrompt(["per-turn override"]);
		await arm();
		await maintenance.compact();

		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).toHaveBeenCalledTimes(2);
		for (const call of compactSpy.mock.calls) expect(call[5]?.remoteSystemPrompt).toEqual(["per-turn override"]);
		// Speculative background compaction isolates its transport socket; blocking manual compaction shares it.
		expect(compactSpy.mock.calls[0]?.[5]?.isolateCompactionTransport).toBe(true);
		expect(compactSpy.mock.calls[1]?.[5]?.isolateCompactionTransport).toBeUndefined();
	});

	it("defers a threshold pass that jumped past the band, then commits the armed result for free", async () => {
		const compactSpy = stubCompact();
		// One large turn skipped the pre-threshold band: deferral starts the speculation itself.
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		expect(maintenance.speculationState).toBe("running");
		expect(defer(THRESHOLD + 1_500)).toBe(true);
		await waitForState("armed");

		// Armed: deferral ends so the real pass splices the result in immediately.
		expect(defer(THRESHOLD + 2_000)).toBe(false);
		await runThreshold(THRESHOLD + 2_000);
		expect(lastCompaction()?.summary).toBe("summary 1");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).toEqual(expect.arrayContaining(["auto_compaction_start", "auto_compaction_end"]));
	});

	it("stops deferring at the grace cap so the blocking pass reclaims context", () => {
		const compactSpy = vi.spyOn(compactionModule, "compact");
		// Lead floor (8192) bounds the band for a 50K threshold.
		expect(defer(THRESHOLD + 8_192)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("falls back without re-sending a native speculation that failed for good", async () => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "snapcompact"]);
		// Ran out of output tokens: the same request fails the same way at every later boundary.
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(LENGTH_FAILURE());
		const snapSpy = stubSnapcompact();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(defer(THRESHOLD + 1_000)).toBe(false);

		await runThreshold(THRESHOLD + 1_000);
		expect(lastCompaction()?.method).toBe("snapcompact");
		expect(snapSpy).toHaveBeenCalledTimes(1);
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The committed compaction starts a new cycle with a fresh native attempt.
		appendSummarizableConversation();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it.each([
		["an output-limit failure", LENGTH_FAILURE],
		["a transport failure the provider already retried", RETRIED_TRANSPORT_FAILURE],
	])("speculates the next configured method after %s", async (_label, failure) => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "soft"]);
		const compactSpy = stubCompact();
		compactSpy.mockRejectedValueOnce(failure());

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The failed native method is skipped; soft still runs in the background.
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		await waitForState("armed");

		await runThreshold(THRESHOLD + 1_000);
		expect(lastCompaction()).toMatchObject({ method: "soft", summary: "summary 1" });
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it.each([
		[
			"keeps speculating natively after a failure a retry can clear",
			() =>
				new compactionModule.NativeCompactionError(
					new AIError.ProviderHttpError("Anthropic compaction failed: Overloaded", 529),
				),
			async () => {},
		],
		[
			"gives a new session a fresh native speculation",
			LENGTH_FAILURE,
			async () => {
				await sessionManager.newSession();
				appendSummarizableConversation();
			},
		],
	])("%s", async (_label, failure, between) => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "snapcompact"]);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(failure());
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		await between();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	const REMOTE_ENDPOINT = "https://compaction.example.test/openai/v1/chat/completions";

	/** Remote endpoint answers `status`; returns the endpoint request count and the handoff spy. */
	function useRejectingRemoteEndpoint(status: number) {
		const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue from the handoff.\n");
		maintenance = createMaintenance({ methodOrder: ["remote", "handoff"], generateHandoffDocument });
		cfgCompactionRemoteEndpoint.override(maintenanceSettings, REMOTE_ENDPOINT);
		// End on a turn start: a split turn summarizes its prefix through the side stream, which this host rejects.
		sessionManager.appendMessage(userMessage("Continue the task."));
		// Speculation passes no fetch override, so requestRemoteCompaction uses the global fetch.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				if (String(input) !== REMOTE_ENDPOINT) throw new Error(`Unexpected request to ${String(input)}`);
				return Response.json({ error: { message: "rejected" } }, { status });
			}),
		);
		return { endpointCalls: () => fetchSpy.mock.calls.length, generateHandoffDocument };
	}

	it.each([404, 400, 403])(
		"drops the remote method for the cycle after the endpoint rejects it with %d",
		async status => {
			const { endpointCalls, generateHandoffDocument } = useRejectingRemoteEndpoint(status);
			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			const rejected = endpointCalls();
			expect(rejected).toBeGreaterThan(0);
			expect(maintenance.speculationState).toBe("idle");

			// The next deferral speculates the next configured method instead of re-sending the request.
			expect(defer(THRESHOLD + 2_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(maintenance.speculationState).toBe("armed");

			await runThreshold(THRESHOLD + 2_000);
			expect(lastCompaction()?.summary).toContain("Continue from the handoff.");
			expect(endpointCalls()).toBe(rejected);
		},
	);

	it("keeps the remote method after a retriable endpoint rejection", async () => {
		const { endpointCalls, generateHandoffDocument } = useRejectingRemoteEndpoint(429);
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		await maintenance.speculationCompletion();
		expect(endpointCalls()).toBe(1);

		// A rate limit clears with time, so the next deferral sends the remote request again.
		expect(defer(THRESHOLD + 2_000)).toBe(true);
		await maintenance.speculationCompletion();
		expect(endpointCalls()).toBe(2);
		expect(generateHandoffDocument).not.toHaveBeenCalled();
	});

	describe("handoff speculation", () => {
		let generateHandoffDocument: Mock<() => Promise<string>>;

		beforeEach(() => {
			let call = 0;
			generateHandoffDocument = vi.fn(async () => `handoff plan ${++call}`);
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });
		});

		it.each([
			{ late: "the journal lacks a result", journal: 2, live: 3 },
			{ late: "the live messages lack a result and the journal the batch", journal: 0, live: 2 },
		])("writes the handoff from what precedes a tool batch when $late", async ({ journal, live }) => {
			const before = sessionManager.buildSessionContext().messages;
			const batch = toolBatch();
			for (const message of batch.slice(0, journal)) sessionManager.appendMessage(message);
			agent.replaceMessages([...before, ...batch.slice(0, live)]);

			await arm();
			expect(generateHandoffDocument).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ messages: before }),
			);
			for (const message of batch.slice(journal)) sessionManager.appendMessage(message);
			await runThreshold();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(sessionManager.buildSessionContext().messages.slice(-3)).toEqual(batch);
		});

		it("discards an armed handoff summary when post-snapshot branch growth prevents recovery headroom", async () => {
			await arm();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));

			await runThreshold(THRESHOLD + 40_000);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toContain("handoff plan 2");
		});

		it("reuses an armed handoff across a lead band wider than the kept tail budget", async () => {
			const contextWindow = 392_000;
			model = { ...model, contextWindow };
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });
			cfgCompactionKeepRecentTokens.override(maintenanceSettings, 20_000);

			maintenance.maybeStartSpeculativeCompaction(172_388, contextWindow);
			await waitForState("armed");
			const addedUser = userMessage(`post-snapshot request ${"growth ".repeat(21_000)}`);
			sessionManager.appendMessage(addedUser);
			sessionManager.appendMessage(assistantMessage("post-snapshot reply", model));
			agent.replaceMessages(sessionManager.buildSessionContext().messages);
			maintenance.maybeStartSpeculativeCompaction(193_613, contextWindow);
			await maintenance.speculationCompletion();

			await runThreshold(196_000);
			// Claimed without paying for another LLM generation.
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toContain("handoff plan 1");
			expect(agent.state.messages).toContainEqual(addedUser);
			expect(lastCompaction()?.tokensAfter).toBe(
				agent.tokenizer.countMessages(convertToLlm(agent.state.messages), { excludeEncryptedReasoning: true }),
			);
		});

		it("re-summarizes a rewritten branch inside the lead band before reaching threshold", async () => {
			await arm();
			rewindLastReply();
			sessionManager.appendMessage(assistantMessage("rewritten reply", model));
			agent.replaceMessages(sessionManager.buildSessionContext().messages);
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);

			await runThreshold();
			expect(lastCompaction()?.summary).toContain("handoff plan 2");
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
		});

		it("awaits an in-flight speculative handoff at the grace cap instead of restarting it", async () => {
			const held = gate();
			let call = 0;
			generateHandoffDocument = vi.fn(async () => {
				const n = ++call;
				if (n === 1) await held.hold();
				return `handoff plan ${n}`;
			});
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const added = userMessage("post-snapshot follow-up");
			sessionManager.appendMessage(added);
			expect(defer(THRESHOLD + 8_192)).toBe(false);

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toContain("handoff plan 1");
			expect(agent.state.messages).toContainEqual(added);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
		});

		it.each([
			["an unusable document", async () => undefined],
			["a generation timeout", () => Promise.reject(new HandoffTimeoutError(60))],
		])("falls back without re-sending the handoff after %s", async (_label, generate) => {
			const failing = vi.fn<() => Promise<string | undefined>>(generate);
			maintenance = createMaintenance({
				methodOrder: ["handoff", "snapcompact"],
				generateHandoffDocument: failing,
			});
			stubSnapcompact();

			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(defer(THRESHOLD + 2_000)).toBe(false);
			await runThreshold(THRESHOLD + 2_000);
			expect(lastCompaction()?.method).toBe("snapcompact");
			expect(failing).toHaveBeenCalledTimes(1);

			// The committed compaction starts a new cycle with a fresh handoff attempt.
			appendSummarizableConversation();
			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(failing).toHaveBeenCalledTimes(2);
		});

		it.each([
			["an unusable document", undefined, 1, "snapcompact"],
			["a generation timeout", new HandoffTimeoutError(60), 1, "snapcompact"],
			["a failure a retry can clear", new AIError.ProviderHttpError("Overloaded", 529), 2, "handoff"],
		] as const)("settles an awaited handoff that ends in %s", async (_label, failure, requests, method) => {
			const held = gate();
			let call = 0;
			generateHandoffDocument = vi.fn(async () => {
				if (++call > 1) return `handoff plan ${call}`;
				await held.hold();
				if (failure) throw failure;
				return "";
			});
			maintenance = createMaintenance({ methodOrder: ["handoff", "snapcompact"], generateHandoffDocument });
			stubSnapcompact();

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);

			held.release();
			await pendingThreshold;
			expect(generateHandoffDocument).toHaveBeenCalledTimes(requests);
			expect(lastCompaction()?.method).toBe(method);
		});

		it("speculates the handoff again after a failure a retry can clear", async () => {
			generateHandoffDocument.mockRejectedValueOnce(new AIError.ProviderHttpError("Overloaded", 529));
			maintenance = createMaintenance({ methodOrder: ["handoff", "snapcompact"], generateHandoffDocument });

			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(defer(THRESHOLD + 2_000)).toBe(true);
			await waitForState("armed");
			await runThreshold(THRESHOLD + 2_000);
			expect(lastCompaction()?.method).toBe("handoff");
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
		});
	});

	describe("awaiting in-flight speculation at the threshold wall", () => {
		async function holdOrAbort(held: { hold: () => Promise<void> }, signal: AbortSignal | undefined): Promise<void> {
			const settled = Promise.withResolvers<void>();
			const onAbort = () => settled.resolve();
			signal?.addEventListener("abort", onAbort, { once: true });
			void held.hold().then(() => settled.resolve());
			try {
				await settled.promise;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
			if (signal?.aborted) throw new Error("aborted");
		}

		it("awaits an in-flight soft speculation at the grace cap and commits it without restarting", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await held.hold();
					return {
						summary: `summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const added = userMessage("post-snapshot request");
			sessionManager.appendMessage(added);
			expect(defer(THRESHOLD + 8_192)).toBe(false);

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);
			expect(signals[0]?.aborted).toBe(false);
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(events).toEqual(["auto_compaction_start"]);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toBe("summary 1");
			expect(agent.state.messages).toContainEqual(added);
			expect(maintenance.speculationState).toBe("idle");
			expect(maintenance.isCompacting).toBe(false);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
		});

		it("awaits an in-flight native Codex remote speculation at the grace cap and replays post-snapshot turns", async () => {
			useModel("openai-codex", "gpt-5.6-sol", ["remote"]);
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await held.hold();
					return {
						summary: `native summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
						preserveData: {
							openaiRemoteCompaction: {
								version: "v2",
								provider: model.provider,
								replacementHistory: [{ type: "compaction_summary", summary: `snapshot ${n}` }],
								usedTokens: 1_000,
							},
						},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const snapshotLeafId = sessionManager.getBranch().at(-1)?.id;
			const added = userMessage("post-snapshot codex turn");
			sessionManager.appendMessage(added);
			expect(defer(THRESHOLD + 8_192)).toBe(false);

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(signals[0]?.aborted).toBe(false);
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.method).toBe("remote");
			expect(lastCompaction()?.providerReplayThroughEntryId).toBe(snapshotLeafId);
			expect(agent.state.messages.map(message => message.role)).toEqual(["compactionSummary", "user"]);
			expect(agent.state.messages[1]).toEqual(added);
		});

		it("awaits an in-flight speculation at pre-prompt when the stored branch did not grow", async () => {
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) await held.hold();
				return {
					summary: `summary ${n}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			// Huge pending prompt jumps past grace cap while the branch itself is unchanged:
			// a fresh blocking pass would summarize the identical branch.
			const pendingThreshold = runThreshold(THRESHOLD + 45_000, 45_000);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toBe("summary 1");
		});

		it("aborts immediately instead of waiting when post-snapshot growth already exceeds recovery headroom", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await holdOrAbort(held, signal);
					return {
						summary: `summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			// Giant post-snapshot reply pushes even an empty-summary splice above the 40k recovery band.
			sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));

			// Completes without releasing `held`: the doomed speculation is aborted up front.
			await runThreshold(THRESHOLD + 40_000);
			expect(signals[0]?.aborted).toBe(true);
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("summary 2");
			held.release();
		});

		it.each([
			[
				"branch rewind",
				() => {
					rewindLastReply();
					sessionManager.appendMessage(assistantMessage("rewritten branch", model));
				},
			],
			[
				"reset boundary",
				() => {
					sessionManager.appendResetBoundary();
					appendSummarizableConversation();
				},
			],
		] as const)("aborts immediately instead of waiting after %s", async (_label, mutateBranch) => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await holdOrAbort(held, signal);
					return {
						summary: `summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			mutateBranch();

			await runThreshold(THRESHOLD + 8_192);
			expect(signals[0]?.aborted).toBe(true);
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("summary 2");
			held.release();
		});

		it("aborts immediately instead of waiting when method order switched to snapcompact", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					signals.push(signal);
					await holdOrAbort(held, signal);
					return {
						summary: "summary 1",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});
			const snapSpy = stubSnapcompact();

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			cfgCompactionMethodOrder.override(maintenanceSettings, ["snapcompact"]);

			await runThreshold(THRESHOLD + 8_192);
			expect(signals[0]?.aborted).toBe(true);
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(snapSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toBe("snapcompact archive");
			held.release();
		});

		it("advances directly to the next method when an awaited remote speculation fails permanently", async () => {
			useModel("anthropic", "claude-sonnet-4-6", ["remote", "soft"]);
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) {
					await held.hold();
					throw LENGTH_FAILURE();
				}
				return {
					summary: `soft fallback ${n}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			// Did not re-send the failed remote method; went straight to soft.
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()).toMatchObject({ method: "soft", summary: "soft fallback 2" });
		});

		it("falls back to blocking compaction when an awaited speculation fails transiently", async () => {
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) {
					await held.hold();
					throw new Error("transient network error");
				}
				return {
					summary: `summary ${n}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("summary 2");
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
		});

		it("falls back to blocking compaction when an awaited speculation arms with an oversized summary", async () => {
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) {
					await held.hold();
					return {
						summary: "oversized summary ".repeat(45_000),
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				}
				return {
					summary: "compact fallback summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			sessionManager.appendMessage(userMessage("small post-snapshot turn"));

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("compact fallback summary");
		});

		it("stops waiting cleanly on abortCompaction and aborts the background speculation", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, _m, _k, _c, signal) => {
				signals.push(signal);
				await holdOrAbort(held, signal);
				return {
					summary: "summary 1",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);

			maintenance.abortCompaction();
			await pendingThreshold;
			expect(signals[0]?.aborted).toBe(true);
			expect(maintenance.isCompacting).toBe(false);
			expect(maintenance.speculationState).toBe("idle");
			expect(compactions()).toHaveLength(0);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
			held.release();
		});

		it("stops waiting cleanly on abortAutomaticCompaction without killing the background speculation", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, _m, _k, _c, signal) => {
				signals.push(signal);
				await held.hold();
				return {
					summary: "summary 1",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);

			maintenance.abortAutomaticCompaction();
			await pendingThreshold;
			expect(signals[0]?.aborted).toBe(false);
			expect(maintenance.isCompacting).toBe(false);
			expect(maintenance.speculationState).toBe("running");
			expect(compactions()).toHaveLength(0);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);

			// Background speculation finishes arming on its own afterwards.
			held.release();
			await waitForState("armed");
		});
	});
});

describe("resolveSpeculationMethod", () => {
	it("prepares a handoff in the background by default when a vision model has no server compaction", () => {
		const settings = cfgCompaction.get(Settings.isolated({}));
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-6"), settings)).toBe("remote");
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-5"), settings)).toBe("handoff");
	});

	it("speculates past snapcompact when the model's wire strips image input", () => {
		const settings = cfgCompaction.get(Settings.isolated({ "compaction.methodOrder": ["snapcompact", "soft"] }));
		// Same declared input; only the second drops images on the wire.
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-5"), settings)).toBeUndefined();
		expect(resolveSpeculationMethod(getBundledModel("fireworks", "deepseek-v4-flash"), settings)).toBe("soft");
	});
});
