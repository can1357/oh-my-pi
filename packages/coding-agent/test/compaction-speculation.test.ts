import { asGlobalFetch } from "./helpers/fetch-mock";
import { archiveResult } from "./helpers/t-agent-session-6";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type CompactionMethod, resolveSpeculationMethod } from "@oh-my-pi/pi-coding-agent/session/compaction";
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
	cfgCompactionHandoffAboveTokens,
	cfgCompactionHandoffKeepRecentTokens,
	cfgCompactionHandoffRecentInstructions,
	cfgCompactionHandoffWeakReductionCount,
	cfgCompactionHandoffWeakReductionPercent,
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
		methodOrder?: CompactionMethod[];
		experimental?: boolean;
		recoveryTools?: boolean;
	} & Partial<
		Pick<
			SessionMaintenanceHost,
			| "obfuscatePreparationForProvider"
			| "convertToLlmForSideRequest"
			| "persistTurnMessagesForMidRunCompaction"
			| "generateHandoffDocument"
			| "shake"
			| "isSpotlightCompactionAvailable"
			| "extensionRunner"
		>
	>;

	function createMaintenance({
		asyncEnabled = true,
		methodOrder = ["soft"],
		experimental = false,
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

	it("keeps legacy speculation when experimental recovery tools are unavailable", async () => {
		maintenance = createMaintenance({ experimental: true, recoveryTools: false });
		const compactSpy = stubCompact();
		await arm();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).not.toContain("notes-reminder");
	});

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

	it("suppresses speculation at a dead-end cut point and re-arms when the cut point advances", async () => {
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
		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(compactions()).toHaveLength(0);

		const nextRequest = userMessage("new request opens a cut point");
		sessionManager.appendMessage(nextRequest);
		activeMessages.push(nextRequest);
		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(2);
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
		let billed = false;
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			generateHandoffDocument: async (_instructions, options) => {
				if (billed) options.onAttempt?.(assistantMessage("", model));
				return undefined;
			},
		});
		agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
		expect(await maintenance.startBridgeCompaction()).toBe("failed-unaccepted");
		billed = true;
		expect(await maintenance.startBridgeCompaction()).toBe("failed-accepted");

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

	it("speculates the next configured method after a native speculation failed for good", async () => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "soft"]);
		const compactSpy = stubCompact();
		compactSpy.mockRejectedValueOnce(LENGTH_FAILURE());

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

	describe("fresh automatic handoff", () => {
		function enableFreshHandoff(cutoff: number, keepRecentTokens = 1): void {
			cfgCompactionHandoffAboveTokens.override(maintenanceSettings, cutoff);
			cfgCompactionHandoffKeepRecentTokens.override(maintenanceSettings, keepRecentTokens);
		}

		it("rejects invalid handoff budgets, percentages and counts instead of silently changing the policy", () => {
			for (const [id, value] of [
				["compaction.handoffAboveTokens", -1],
				["compaction.handoffKeepRecentTokens", 0],
				["compaction.handoffKeepRecentTokens", Number.MAX_SAFE_INTEGER + 1],
				["compaction.handoffWeakReductionPercent", 101],
				["compaction.handoffWeakReductionCount", 1.5],
				["compaction.handoffRecentInstructions", -1],
			] as const) {
				expect(() => Settings.isolated({ [id]: value })).toThrow(id);
			}
		});

		it("keeps a grouped recent tail and relays only the lost instruction on the second weak trim", async () => {
			sessionManager = SessionManager.inMemory();
			const instruction = "Keep the config keys exactly as written.";
			sessionManager.appendMessage(userMessage(instruction));
			sessionManager.appendMessage(assistantMessage("background ".repeat(6_000), model));
			const recent = userMessage("Run only the focused checks.");
			const recentId = sessionManager.appendMessage(recent);
			sessionManager.appendMessage(assistantMessage("working", model));
			const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue.");
			let freed = 1_000;
			maintenance = createMaintenance({
				methodOrder: ["shake"],
				generateHandoffDocument,
				shake: async mode => ({
					mode,
					toolResultsDropped: freed > 0 ? 1 : 0,
					blocksDropped: 0,
					tokensFreed: freed,
				}),
			});
			enableFreshHandoff(140_000, 5_000);
			cfgCompactionHandoffRecentInstructions.override(maintenanceSettings, 1);

			const trim = async (tokens: number) => {
				freed = tokens;
				await maintenance.runAutoCompaction("idle", false, {
					methodsOverride: ["shake"],
					triggerContextTokens: 50_000,
				});
			};
			await trim(9_999);
			await trim(10_000); // Exactly 20% resets the streak.
			await trim(9_999);
			await trim(0); // No rewrite: neither a second reduction nor a reset.
			expect(generateHandoffDocument).not.toHaveBeenCalled();
			await trim(9_999);

			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()).toMatchObject({ method: "handoff", firstKeptEntryId: recentId });
			expect(lastCompaction()?.summary).toContain(instruction);
			expect(lastCompaction()?.summary).not.toContain("Run only the focused checks.");
			expect(agent.state.messages).toContainEqual(recent);
			await trim(9_999);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
		});

		it("counts a shake and its Spotlight fallback once and does not carry a weak streak across branches", async () => {
			sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(userMessage("data ".repeat(2_000)));
			sessionManager.appendMessage(assistantMessage("reply", model));
			const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue.");
			maintenance = createMaintenance({
				methodOrder: ["shake", "spotlight"],
				generateHandoffDocument,
				isSpotlightCompactionAvailable: () => true,
				shake: async (mode, options) => ({
					mode,
					toolResultsDropped: 1,
					blocksDropped: 0,
					usedSpotlight: options?.useSpotlight,
					tokensFreed: options?.useSpotlight ? 3_000 : 2_000,
				}),
			});
			enableFreshHandoff(140_000);
			await runThreshold(44_000); // 42K still needs Spotlight; 39K fits the recovery band.
			rewindLastReply();
			sessionManager.appendMessage(assistantMessage("different branch", model));
			await runThreshold(44_000);
			expect(generateHandoffDocument).not.toHaveBeenCalled();
			await runThreshold(40_000);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.method).toBe("handoff");
		});

		it("measures weak summaries against live history, not stale assistant usage, including an armed result", async () => {
			sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(userMessage("work ".repeat(6_000)));
			sessionManager.appendMessage(assistantMessage("working", model));
			const generateHandoffDocument = vi.fn(async () => "## Goal\nFinish.");
			maintenance = createMaintenance({ generateHandoffDocument });
			enableFreshHandoff(140_000);
			stubCompact(call => ({ summary: "work ".repeat(call === 1 ? 5_500 : 5_000) }));
			await runThreshold(6_000);
			expect(lastCompaction()?.method).toBe("soft");
			sessionManager.appendMessage(userMessage("Continue."));
			sessionManager.appendMessage(assistantMessage("working", model));
			await arm();
			await runThreshold(5_600);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions().map(entry => entry.method)).toEqual(["soft", "handoff"]);
		});

		it("respects both opt-outs and the configured strict percentage even after failed trims", async () => {
			sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(userMessage("data ".repeat(2_000)));
			sessionManager.appendMessage(assistantMessage("reply", model));
			const generateHandoffDocument = vi.fn(async () => undefined);
			let freed = 1_999;
			maintenance = createMaintenance({
				methodOrder: ["shake"],
				generateHandoffDocument,
				shake: async mode => {
					if (freed < 0) throw new Error("unavailable");
					return { mode, toolResultsDropped: 1, blocksDropped: 0, tokensFreed: freed };
				},
			});
			cfgCompactionHandoffWeakReductionCount.override(maintenanceSettings, 1);
			await runThreshold(40_000); // The cutoff is disabled.
			enableFreshHandoff(140_000);
			cfgCompactionHandoffWeakReductionCount.override(maintenanceSettings, 0);
			await runThreshold(40_000);
			cfgCompactionHandoffWeakReductionCount.override(maintenanceSettings, 1);
			cfgCompactionHandoffWeakReductionPercent.override(maintenanceSettings, 5);
			freed = -1;
			await runThreshold(40_000);
			freed = 2_000;
			await runThreshold(40_000);
			expect(generateHandoffDocument).not.toHaveBeenCalled();
			freed = 1_999;
			const result = await runThreshold(40_000);
			expect(result.historyRewritten).toBe(true);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions()).toHaveLength(0);
		});

		it("keeps a smaller candidate when quoting the recent request makes the handoff larger", async () => {
			sessionManager.appendMessage(userMessage("constraints ".repeat(500)));
			sessionManager.appendMessage(assistantMessage("noted", model));
			const generateHandoffDocument = vi.fn(async () => "## Goal\nFinish.");
			maintenance = createMaintenance({ generateHandoffDocument });
			enableFreshHandoff(100);
			cfgCompactionHandoffRecentInstructions.override(maintenanceSettings, 1);
			const summary = "useful ".repeat(250);
			stubCompact(() => ({ summary }));
			await runThreshold();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions()).toMatchObject([{ method: "soft", summary }]);
		});

		it("replaces an oversized idle archive in one commit without replaying its frames or splitting a tool group", async () => {
			sessionManager.appendMessage(userMessage("recent context ".repeat(1_000)));
			const callId = sessionManager.appendMessage({
				...assistantMessage("", model),
				content: [{ type: "toolCall", id: "read-1", name: "read", arguments: {} }],
				stopReason: "toolUse",
			});
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "read-1",
				toolName: "read",
				content: [{ type: "text", text: "current result" }],
				isError: false,
				timestamp: Date.now(),
			});
			const generateHandoffDocument = vi.fn(async () => "## Goal\nFinish the read.");
			maintenance = createMaintenance({ generateHandoffDocument });
			cfgCompactionKeepRecentTokens.override(maintenanceSettings, 5_000);
			enableFreshHandoff(1_000);
			const archive = vi
				.spyOn(snapcompactModule, "compact")
				.mockImplementation(async preparation => archiveResult(preparation.firstKeptEntryId, 1));
			const soft = stubCompact();

			await maintenance.runAutoCompaction("idle", false, {
				methodsOverride: ["snapcompact", "soft"],
				idleTrigger: "cold-resume",
				triggerContextTokens: THRESHOLD,
			});

			expect(archive).toHaveBeenCalledTimes(1);
			expect(soft).not.toHaveBeenCalled();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions()).toMatchObject([
				{
					method: "handoff",
					firstKeptEntryId: callId,
					idle: { trigger: "cold-resume", fallbackFrom: "snapcompact" },
				},
			]);
			expect(agent.state.messages.map(message => message.role)).toEqual([
				"compactionSummary",
				"assistant",
				"toolResult",
			]);
			expect(lastCompaction()?.preserveData).toBeUndefined();
			expect(lastCompaction()?.tokensAfter).toBeLessThan(1_000);
		});

		it("counts the pending prompt against an armed result, not just the stored summary", async () => {
			const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue.");
			maintenance = createMaintenance({ generateHandoffDocument });
			const soft = stubCompact(() => ({ summary: "medium ".repeat(800) }));
			await arm();
			enableFreshHandoff(2_000);
			await runThreshold(THRESHOLD, 1_800);

			expect(soft).toHaveBeenCalledTimes(1);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions()).toMatchObject([{ method: "handoff" }]);
		});

		it.each(["failed", "larger"])("keeps the reducing summary when the fresh handoff is %s", async outcome => {
			const generateHandoffDocument = vi.fn(async () => {
				if (outcome === "failed") throw new Error("provider unavailable");
				return `## Goal\n${"much longer ".repeat(2_000)}`;
			});
			maintenance = createMaintenance({ methodOrder: ["soft", "handoff"], generateHandoffDocument });
			enableFreshHandoff(500);
			const summary = "useful ".repeat(1_000);
			stubCompact(() => ({ summary }));

			await runThreshold();

			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions()).toMatchObject([{ method: "soft", summary }]);
		});

		it("uses handoff after the last configured method fails, without retrying an empty document", async () => {
			const generateHandoffDocument = vi.fn(async () => undefined);
			maintenance = createMaintenance({ methodOrder: ["snapcompact"], generateHandoffDocument });
			enableFreshHandoff(1_000);
			vi.spyOn(snapcompactModule, "compact").mockRejectedValue(new Error("render failed"));

			const result = await runThreshold();

			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions()).toHaveLength(0);
			expect(result.automaticContinuationBlocked).toBe(true);
		});

		it("does not try an earlier failed handoff again when its fallback is still large", async () => {
			const generateHandoffDocument = vi.fn(async () => undefined);
			maintenance = createMaintenance({ methodOrder: ["handoff", "soft"], generateHandoffDocument });
			enableFreshHandoff(500);
			stubCompact(() => ({ summary: "partial ".repeat(1_000) }));

			await runThreshold();

			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(compactions()).toMatchObject([{ method: "soft" }]);
		});

		it("debits both inline trims and accepts exactly the cutoff without paying for a summary", async () => {
			// The billed trigger includes opaque reasoning. The rebuilt transcript alone fits the cutoff.
			sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(userMessage("continue"));
			sessionManager.appendMessage(assistantMessage("working", model));
			const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue.");
			maintenance = createMaintenance({
				methodOrder: ["shake", "spotlight", "soft"],
				generateHandoffDocument,
				isSpotlightCompactionAvailable: () => true,
				shake: async (mode, options) => ({
					mode,
					toolResultsDropped: 1,
					blocksDropped: 0,
					usedSpotlight: options?.useSpotlight,
					tokensFreed: options?.useSpotlight ? 5_000 : 10_000,
				}),
			});
			cfgCompactionHandoffAboveTokens.override(maintenanceSettings, 45_000);
			const soft = stubCompact();

			const result = await runThreshold(55_000);

			expect(result.historyRewritten).toBe(true);
			expect(generateHandoffDocument).not.toHaveBeenCalled();
			expect(soft).not.toHaveBeenCalled();
		});

		it("goes straight from an insufficient idle shake to handoff and retains the trim on failure", async () => {
			const generateHandoffDocument = vi.fn(async () => undefined);
			maintenance = createMaintenance({
				generateHandoffDocument,
				shake: async mode => ({ mode, toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 5_000 }),
			});
			enableFreshHandoff(40_000);
			const soft = stubCompact();

			const result = await maintenance.runAutoCompaction("idle", false, {
				methodsOverride: ["shake", "soft"],
				triggerContextTokens: THRESHOLD,
			});

			expect(result.historyRewritten).toBe(true);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(soft).not.toHaveBeenCalled();
			expect(compactions()).toHaveLength(0);
		});

		it("runs the rest of the order after a failed handoff when the trim misses threshold recovery", async () => {
			const generateHandoffDocument = vi.fn(async () => undefined);
			maintenance = createMaintenance({
				methodOrder: ["shake", "soft"],
				generateHandoffDocument,
				shake: async mode => ({ mode, toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 1_000 }),
			});
			enableFreshHandoff(40_000);
			const soft = stubCompact();

			// 49K after the trim stays above both the cutoff and the 40K recovery band.
			const result = await runThreshold();

			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(soft).toHaveBeenCalledTimes(1);
			expect(compactions()).toMatchObject([{ method: "soft" }]);
			expect(result.automaticContinuationBlocked).not.toBe(true);
		});

		it("does not keep an archive short of threshold headroom when the handoff does not replace it", async () => {
			sessionManager.appendMessage(userMessage("Continue."));
			// Kept verbatim: ~45K tokens, above the 40K recovery band but inside the window.
			sessionManager.appendMessage(assistantMessage("conversation ".repeat(14_000), model));
			const generateHandoffDocument = vi.fn(async () => undefined);
			maintenance = createMaintenance({ methodOrder: ["snapcompact", "soft"], generateHandoffDocument });
			enableFreshHandoff(1_000);
			const archive = stubSnapcompact();
			const soft = stubCompact();

			await runThreshold(80_000);

			expect(archive).toHaveBeenCalledTimes(1);
			expect(soft).toHaveBeenCalledTimes(1);
			expect(compactions()).toMatchObject([{ method: "soft" }]);
		});

		it.each(["blocking", "armed"])(
			"keeps extension metadata when a fresh handoff replaces a %s summary",
			async path => {
				const extension = { note: "kept" };
				const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue.");
				maintenance = createMaintenance({
					generateHandoffDocument,
					extensionRunner: {
						hasHandlers: (event: string) => event === "session.compacting",
						emit: async (event: { type: string }) =>
							event.type === "session.compacting" ? { preserveData: { extension } } : undefined,
					} as never,
				});
				const soft = stubCompact(() => ({ summary: "medium ".repeat(800) }));
				if (path === "armed") await arm();
				enableFreshHandoff(500);

				await runThreshold();

				expect(soft).toHaveBeenCalledTimes(1);
				expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
				expect(compactions()).toMatchObject([{ method: "handoff", preserveData: { extension } }]);
			},
		);
	});

	describe("handoff speculation", () => {
		let generateHandoffDocument: Mock<() => Promise<string>>;

		beforeEach(() => {
			let call = 0;
			generateHandoffDocument = vi.fn(async () => `handoff plan ${++call}`);
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });
		});

		it.each(["blocking", "armed"])("relays only the requested number of instructions in a %s handoff", async path => {
			cfgCompactionHandoffRecentInstructions.override(maintenanceSettings, 1);
			sessionManager.appendMessage(userMessage("Earlier direction."));
			sessionManager.appendMessage(assistantMessage("noted", model));
			sessionManager.appendMessage(userMessage("Keep <files> examples exactly as written."));
			sessionManager.appendMessage(assistantMessage("working", model));
			if (path === "armed") await arm();
			await runThreshold();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toContain("Keep <files> examples exactly as written.");
			expect(lastCompaction()?.summary).not.toContain("Earlier direction.");
		});

		it("quotes no earlier prompts unless instruction relay is enabled", async () => {
			sessionManager.appendMessage(userMessage("Keep <files> examples exactly as written."));
			sessionManager.appendMessage(assistantMessage("working", model));
			await runThreshold();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).not.toContain("Keep <files> examples exactly as written.");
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
	});
});

describe("resolveSpeculationMethod", () => {
	it("speculates past snapcompact when the model's wire strips image input", () => {
		const settings = cfgCompaction.get(Settings.isolated({ "compaction.methodOrder": ["snapcompact", "soft"] }));
		// Same declared input; only the second drops images on the wire.
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-5"), settings)).toBeUndefined();
		expect(resolveSpeculationMethod(getBundledModel("fireworks", "deepseek-v4-flash"), settings)).toBe("soft");
	});
});
