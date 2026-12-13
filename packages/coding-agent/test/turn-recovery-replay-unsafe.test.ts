import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import type { AgentMessage, SyntheticToolResultDetails } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type RecoveryCompactionResult,
	kUsageLimitRequestProvider,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createProviderErrorMessage } from "../../ai/src/providers/error-message";
import { streamFactoryDroidGemini } from "../../ai/src/providers/factory-droid/gemini";
import { captureFetch, gemini as factoryGemini } from "../../ai/test/helpers/factory-droid";

type Block = AssistantMessage["content"][number];

function bundled(provider: string, id: string): Model {
	const found = getBundledModel(provider, id);
	if (!found) throw new Error(`Expected bundled model ${provider}/${id}`);
	return found;
}

const model = bundled("anthropic", "claude-sonnet-4-5");
const mini = bundled("openai", "gpt-4o-mini");
const codex = bundled("openai-codex", "gpt-6.1-sol");
const SONNET = `${model.provider}/${model.id}`;
const MINI = `${mini.provider}/${mini.id}`;
const CHAIN = { [SONNET]: [MINI] };

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const TEXT: Block = { type: "text", text: "Visible partial answer" };
const THINK: Block = { type: "thinking", thinking: "Unshown reasoning" };
const BLANK: Block = { type: "text", text: "   \n\n  " };
const IMAGE: Block = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
const SERVER_TOOL: Block = {
	type: "anthropicServerTool",
	block: { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "status" } },
};
const MCP = "mcp__databricks_production_execute_sql";
const MALFORMED = { errorId: AIError.create(AIError.Flag.MalformedFunctionCall) };
const REFUSAL: Partial<AssistantMessage> = { stopDetails: { type: "refusal" } };
const QUOTA = "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.";

function call(id = "call-1", name = "bash", resolved = false): Block {
	const block: Block = { type: "toolCall", id, name, arguments: { command: "pwd" } };
	if (resolved) (block as { [kCursorExecResolved]?: true })[kCursorExecResolved] = true;
	return block;
}

function synthetic(toolCallId = "call-1"): ToolResultMessage<SyntheticToolResultDetails> {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text: "Tool call was not executed." }],
		isError: true,
		details: { __synthetic: true, source: "assistant_stop_error", executed: false },
		timestamp: Date.now(),
	};
}

function real(toolCallId = "call-1", toolName = "bash"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "/workspace" }],
		isError: false,
		timestamp: Date.now(),
	};
}

function msg(content: Block[], extra: Partial<AssistantMessage> = {}, from: Model = model): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: from.api,
		provider: from.provider,
		model: from.id,
		usage: { ...USAGE },
		stopReason: "error",
		errorMessage: "timeout",
		timestamp: Date.now(),
		...extra,
	};
}

function codexQuota(content: Block[] = []): AssistantMessage {
	const failed = msg(content, { errorMessage: QUOTA }, codex);
	(failed as AssistantMessage & { [kUsageLimitRequestProvider]?: string })[kUsageLimitRequestProvider] =
		codex.provider;
	return failed;
}

function reminderText(message: AgentMessage | undefined): string {
	if (message?.role !== "developer") throw new Error("expected developer reminder");
	return typeof message.content === "string"
		? message.content
		: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

interface HostOptions {
	fallbackChains?: Record<string, string[]>;
	textOutputCommitted?: boolean;
	messages?: AgentMessage[];
	lastModelChangeRole?: string;
	modelRoles?: Record<string, string>;
	shakeSucceeds?: boolean;
	contextFits?: boolean;
}

function createHost(current: Model = model, options: HostOptions = {}): TurnRecoveryHost {
	const settings = Settings.isolated({
		"retry.baseDelayMs": 1,
		...(options.fallbackChains ? { "retry.fallbackChains": options.fallbackChains } : {}),
		...(options.modelRoles ? { modelRoles: options.modelRoles } : {}),
	});
	for (const [role, selector] of Object.entries(options.modelRoles ?? {})) settings.setModelRole(role, selector);
	const state = { messages: options.messages ?? [] };
	return {
		agent: {
			state,
			appendMessage: (appended: AgentMessage) => state.messages.push(appended),
			replaceMessages: (next: AgentMessage[]) => void (state.messages = next),
		} as never,
		sessionManager: {
			getLastModelChangeRole: () => options.lastModelChangeRole,
			getBranch: () => [],
			getBranchView: () => [],
			getSessionId: () => "test-session",
		} as never,
		persistedAssistantEntryId: () => undefined,
		settings,
		modelRegistry,
		configWarnings: [],
		model: () => current,
		contextFitsModel: () => options.contextFits !== false,
		textOutputCommitted: () => options.textOutputCommitted !== false,
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => false,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		sessionId: () => "test-session",
		emitSessionEvent: async () => {},
		scheduleAgentContinue: () => {},
		waitForSessionMessagePersistence: async () => {},
		appendSessionMessage: () => {},
		sessionMessageAlreadyPersisted: () => false,
		setModelWithProviderSessionReset: async () => {},
		resolveActiveEditMode: () => "hashline",
		syncAfterModelChange: async () => {},
		refreshBaseSystemPrompt: async () => {},
		resetCurrentResponsesProviderSession: () => {},
		maybeAutoRedeemReset: async () => ({ restored: false }),
		runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
		shakeForRequestBodyReadTimeout: async () => options.shakeSucceeds === true,
		withBashBranchTransition: <T>(operation: () => T): T => operation(),
	};
}

const rec = (options: HostOptions = {}, current: Model = model) => new TurnRecovery(createHost(current, options));
const withTail = (message: AssistantMessage, tail: AgentMessage[] = []) => rec({ messages: [message, ...tail] });

/** Host whose continuations are recorded; the message is the only transcript entry. */
function continuationHost(message: AssistantMessage, options: HostOptions = {}, current: Model = model) {
	const messages: AgentMessage[] = [message];
	const continues: string[] = [];
	const host = createHost(current, { ...options, messages });
	host.scheduleAgentContinue = opts => continues.push(opts.source);
	return { recovery: new TurnRecovery(host), messages, continues };
}

describe("TurnRecovery replay-unsafe output classification", () => {
	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-turn-recovery-replay-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		// Live-role resolution filters by provider auth; pin a runtime key so host env credentials don't matter.
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(() => mock.restore());

	describe("fallback application races", () => {
		function fallbackSetup(blockOn: "reconcile" | "event") {
			const state = {
				active: model,
				modelChanges: [] as string[],
				events: [] as string[],
				thinking: [] as unknown[],
			};
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const block = async () => {
				entered.resolve();
				await release.promise;
			};
			const host = createHost();
			host.model = () => state.active;
			host.sessionManager = {
				appendModelChange: (selector: string) => state.modelChanges.push(selector),
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setThinkingLevel = level => state.thinking.push(level);
			host.setModelWithProviderSessionReset = async next => {
				state.active = next;
				if (blockOn === "reconcile" && next.id === mini.id) await block();
			};
			host.emitSessionEvent = async event => {
				state.events.push(event.type);
				if (blockOn === "event" && event.type === "retry_fallback_applied") await block();
			};
			const controller = new AbortController();
			const applying = new TurnRecovery(host).applyRetryFallbackCandidate(
				"default",
				{ raw: MINI, provider: mini.provider, id: mini.id, thinkingLevel: undefined },
				SONNET,
				{ pinFallback: true, apiKey: "test-key", signal: controller.signal, cause: { trigger: "request-error" } },
			);
			return { state, entered: entered.promise, release: release.resolve, controller, applying };
		}

		it("rolls back a usage fallback cancelled during model reconciliation", async () => {
			const { state, entered, release, controller, applying } = fallbackSetup("reconcile");
			await entered;
			controller.abort();
			release();
			expect(await applying).toBe(false);
			expect(state).toMatchObject({ active: model, modelChanges: [], events: [] });
		});

		it("does not commit a fallback superseded during model reconciliation", async () => {
			const { state, entered, release, applying } = fallbackSetup("reconcile");
			const selected = { ...mini, baseUrl: "https://user-selected-route.example" };
			await entered;
			state.active = selected;
			release();
			expect(await applying).toBe(false);
			expect(state).toEqual({ active: selected, modelChanges: [], events: [], thinking: [] });
		});

		it("keeps a committed fallback when cancellation arrives during applied-event delivery", async () => {
			const { state, entered, release, controller, applying } = fallbackSetup("event");
			await entered;
			controller.abort();
			release();
			expect(await applying).toBe(true);
			expect(state.active).toMatchObject({ provider: mini.provider, id: mini.id });
			expect(state.modelChanges).toEqual([MINI]);
		});
	});

	it.each<[string, Block[], Partial<AssistantMessage>, boolean]>([
		["partial visible text", [TEXT], {}, false],
		["thinking only", [THINK], {}, true],
		["whitespace-only text", [BLANK], {}, true],
		["empty content", [], {}, true],
		["thinking then text", [THINK, TEXT], {}, false],
		["thinking plus whitespace text", [THINK, BLANK], {}, true],
		["generated image", [IMAGE], {}, false],
		["Anthropic server tool", [SERVER_TOOL], {}, false],
		["malformed call after text", [TEXT], MALFORMED, false],
		["malformed call after thinking", [THINK], MALFORMED, true],
		["refusal after thinking", [THINK], REFUSAL, true],
		["refusal with whitespace text", [BLANK], REFUSAL, true],
		["empty refusal", [], REFUSAL, true],
		["refusal after text", [TEXT], REFUSAL, false],
	])("isRetryableError: %s → %p", (_label, content, extra, expected) => {
		expect(rec().isRetryableError(msg(content, extra))).toBe(expected);
	});

	it.each<[string, Block[], boolean, boolean]>([
		["committed text", [TEXT], true, false],
		["thinking only", [THINK], true, true],
		["tool call", [call()], true, false],
		["uncommitted buffered text", [TEXT], false, true],
		["uncommitted text beside a tool call", [TEXT, call()], false, false],
	])("retry and hard fallback with a chain: %s → %p", (_label, content, committed, expected) => {
		const recovery = rec({ fallbackChains: CHAIN, textOutputCommitted: committed });
		const message = msg(content);
		expect(recovery.isRetryableError(message)).toBe(expected);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(expected);
	});

	it("keeps pre-stream provider diagnostics replay-safe", () => {
		expect(rec().isRetryableError(createProviderErrorMessage(model, new Error("fetch failed")))).toBe(true);
	});

	it("keeps only output-free Fireworks Fast failures eligible for Fast→base fallback", () => {
		const fast = bundled("fireworks", "kimi-k3-fast");
		const recovery = rec({}, fast);
		expect(recovery.isFireworksFastFallbackEligible(msg([TEXT], {}, fast))).toBe(false);
		expect(recovery.isFireworksFastFallbackEligible(msg([], {}, fast))).toBe(true);
		expect(recovery.isFireworksFastFallbackEligible(msg([{ type: "text", text: "   \n" }], {}, fast))).toBe(true);
	});

	const OMLX =
		"oMLX prefill memory guard rejected this prompt: Prefill context too large for available memory (pre-chunk guard at 0 tokens, kv_len=10620): predicted peak would exceed prefill safety cap 105.1GB. Free system memory, or reduce context length.";
	it.each<[string, string, Partial<AssistantMessage>, HostOptions, Model, boolean]>([
		[
			"usage-backed payload overflow",
			"request_too_large: image count exceeds the limit of 20",
			{ usage: { ...USAGE, input: (model.contextWindow ?? 0) + 1_000 } },
			{},
			model,
			false,
		],
		[
			"text-ambiguous media-budget 413",
			"request_too_large: image count exceeds the limit of 20",
			{},
			{},
			model,
			true,
		],
		[
			"token overflow the live context exhibits",
			"prompt is too long: 250000 tokens > 200000 maximum",
			{},
			{ contextFits: false },
			model,
			false,
		],
		["overflow wording contradicting a fitting context", OMLX, {}, {}, model, true],
		["overflow wording with an unknown window", OMLX, {}, {}, { ...model, contextWindow: 0 }, false],
		[
			"provider-flagged overflow without overflow wording",
			"invalid_argument: request rejected",
			{ errorId: AIError.create(AIError.Flag.ContextOverflow) },
			{},
			model,
			false,
		],
	])("hard fallback for %s → %p", (_label, errorMessage, extra, options, current, expected) => {
		const message = msg([], { errorMessage, ...extra }, current);
		message.errorId ??= AIError.classifyMessage(message);
		expect(rec({ fallbackChains: CHAIN, ...options }, current).isHardErrorFallbackEligible(message)).toBe(expected);
	});

	it("does not replay a long OpenCode Go usage limit after committed text", () => {
		const go = bundled("opencode-go", "deepseek-v4-flash");
		const message = msg(
			[TEXT],
			{ errorMessage: "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=3242000" },
			go,
		);
		expect(rec({ fallbackChains: { [`${go.provider}/${go.id}`]: [MINI] } }, go).isRetryableError(message)).toBe(
			false,
		);
	});

	describe("fallback cancellation ownership races", () => {
		it("keeps rollback ownership when an explicit selection lands during the restore swap", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			const selectedModel = { ...fallback, baseUrl: "https://user-selected-route.example" };
			let activeModel: Model = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const syncStarted = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const restoreStarted = Promise.withResolvers<void>();
			const releaseRestore = Promise.withResolvers<void>();
			const modelChanges: string[] = [];
			const emittedEvents: string[] = [];
			const thinkingChanges: unknown[] = [];
			const host = createHost(model);
			host.model = () => activeModel;
			host.configuredThinkingLevel = () => Effort.High;
			host.setThinkingLevel = level => thinkingChanges.push(level);
			host.sessionManager = {
				appendModelChange: (selector: string) => modelChanges.push(selector),
				getLeafId: () => null,
				discardEntryDurably: async () => {},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel === fallback) {
					fallbackApplied.resolve();
				} else if (nextModel === model) {
					// The rollback's restore swap is a fresh ownership window: an explicit
					// selection lands here while the reconciliation is still pending.
					restoreStarted.resolve();
					await releaseRestore.promise;
				}
			};
			host.syncAfterModelChange = async () => {
				syncStarted.resolve();
				await releaseSync.promise;
			};
			host.emitSessionEvent = async event => {
				emittedEvents.push(event.type);
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			// Abort only after the post-swap ownership check: gate the post-swap
			// synchronization so the abort lands inside it, reaching the rollback path
			// that durably discards the fallback `model_change`.
			await syncStarted.promise;
			controller.abort();
			releaseSync.resolve();
			await restoreStarted.promise;
			// The explicit selection advances the fallback generation and installs the
			// newer model while the restore's own reconciliation is still pending.
			activeModel = selectedModel;
			recovery.clearActiveRetryFallback();
			releaseRestore.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			// The cancelled turn's effort must not be journaled over the newer
			// selection's choice: only the fallback application itself touches effort.
			expect(thinkingChanges).toHaveLength(1);
			expect(activeModel).toBe(selectedModel);
		});

		it("rolls back a committed fallback when cancellation lands during post-swap synchronization", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const modelChanges: string[] = [];
			const discardedEntry = { value: null as string | null };
			const emittedEvents: string[] = [];
			const thinkingChanges: unknown[] = [];
			const host = createHost(model);
			host.model = () => activeModel;
			host.sessionManager = {
				appendModelChange: (selector: string) => {
					modelChanges.push(selector);
					return `model-change-${modelChanges.length}`;
				},
				getLeafId: () => (modelChanges.length > 0 ? "model-change-1" : "leaf-before-append"),
				discardEntryDurably: async (id: string) => {
					discardedEntry.value = id;
				},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setThinkingLevel = level => thinkingChanges.push(level);
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				await releaseSync.promise;
			};
			host.emitSessionEvent = async event => {
				emittedEvents.push(event.type);
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			controller.abort();
			releaseSync.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			expect(activeModel).toBe(model);
			expect(modelChanges).toEqual([`${fallback.provider}/${fallback.id}`]);
			expect(discardedEntry.value).toBe("model-change-1");
			// The apply set the fallback level, the rollback restored the original.
			expect(thinkingChanges.length).toBe(2);
			expect(emittedEvents).toEqual([]);
		});

		it("lands the effort restore on the doomed branch when a later fallback hop is cancelled", async () => {
			const firstHop = getBundledModel("openai", "gpt-4o-mini");
			if (!firstHop) throw new Error("Expected bundled fallback model");
			const secondHop = getBundledModel("google", "gemini-2.5-flash");
			if (!secondHop) throw new Error("Expected bundled second-hop model");
			let activeModel: Model = model;
			let thinking: string | undefined = "high";
			const journal: string[] = [];
			const discardedIds: string[] = [];
			const host = createHost(model);
			host.model = () => activeModel;
			host.thinkingLevel = () => thinking as never;
			host.configuredThinkingLevel = () => thinking as never;
			host.setThinkingLevel = level => {
				journal.push(`thinking:${String(level)}`);
				thinking = level as string | undefined;
			};
			host.sessionManager = {
				appendModelChange: (selector: string) => {
					journal.push(`model-change:${selector}`);
					return `model-change-${journal.filter(entry => entry.startsWith("model-change:")).length}`;
				},
				getLeafId: () => null,
				discardEntryDurably: async (id: string) => {
					journal.push(`discard:${id}`);
					discardedIds.push(id);
				},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
			};
			const recovery = new TurnRecovery(host);

			// The first hop applies and stays active at `low`.
			expect(
				await recovery.applyRetryFallbackCandidate(
					"default",
					{
						raw: `${firstHop.provider}/${firstHop.id}:low`,
						provider: firstHop.provider,
						id: firstHop.id,
						thinkingLevel: "low" as never,
					},
					`${model.provider}/${model.id}:high`,
					{ apiKey: "***", cause: { trigger: "request-error" } },
				),
			).toBe(true);
			expect(thinking).toBe("low");

			// A second hop that changes effort is applied, then cancellation lands
			// during its post-swap synchronization.
			const secondSyncStarted = Promise.withResolvers<void>();
			const releaseSecondSync = Promise.withResolvers<void>();
			let syncCalls = 0;
			host.syncAfterModelChange = async () => {
				syncCalls++;
				if (syncCalls === 1) {
					secondSyncStarted.resolve();
					await releaseSecondSync.promise;
				}
			};
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${secondHop.provider}/${secondHop.id}:minimal`,
					provider: secondHop.provider,
					id: secondHop.id,
					thinkingLevel: "minimal" as never,
				},
				`${firstHop.provider}/${firstHop.id}:low`,
				{ apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);
			await secondSyncStarted.promise;
			controller.abort();
			releaseSecondSync.resolve();

			expect(await applying).toBe(false);
			// The model and live effort roll back to the surviving first hop.
			expect(activeModel).toBe(firstHop);
			expect(thinking).toBe("low");
			expect(discardedIds).toEqual(["model-change-2"]);
			// The surviving hop's effort reapply must be journaled while the cancelled
			// hop's `model_change` is still the branch tip, so the durable discard
			// removes the write with the doomed branch and the first hop's fallback
			// provenance is what persists for a later resume.
			const restoreIndex = journal.indexOf("thinking:low", journal.indexOf("thinking:minimal"));
			const discardIndex = journal.indexOf("discard:model-change-2");
			expect(restoreIndex).toBeGreaterThanOrEqual(0);
			expect(discardIndex).toBeGreaterThan(restoreIndex);
		});

		it("restores the fallback effort when cancellation lands during a primary restore", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			let thinking: string | undefined = "high";
			let syncCalls = 0;
			const restoreSyncStarted = Promise.withResolvers<void>();
			const releaseRestoreSync = Promise.withResolvers<void>();
			const host = createHost(model);
			host.model = () => activeModel;
			host.thinkingLevel = () => thinking as never;
			host.configuredThinkingLevel = () => thinking as never;
			host.setThinkingLevel = level => {
				thinking = level as string | undefined;
			};
			const discardedIds: string[] = [];
			host.sessionManager = {
				appendModelChange: () => "primary-model-change",
				getLeafId: () => null,
				discardEntryDurably: async (id: string) => {
					discardedIds.push(id);
				},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
			};
			host.syncAfterModelChange = async () => {
				syncCalls++;
				if (syncCalls === 2) {
					restoreSyncStarted.resolve();
					await releaseRestoreSync.promise;
				}
			};
			const recovery = new TurnRecovery(host);
			const applied = await recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}:low`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: "low" as never,
				},
				`${model.provider}/${model.id}:high`,
				{ apiKey: "***", cause: { trigger: "request-error" } },
			);
			expect(applied).toBe(true);
			expect(activeModel).toBe(fallback);
			expect(thinking).toBe("low");

			const controller = new AbortController();
			const restoring = recovery.maybeRestoreRetryFallbackPrimary(controller.signal);
			await restoreSyncStarted.promise;
			expect(activeModel).toBe(model);
			expect(thinking).toBe("high");
			controller.abort();
			releaseRestoreSync.resolve();

			expect(await restoring).toBe(false);
			expect(activeModel).toBe(fallback);
			expect(thinking).toBe("low");
			// The cancelled restore's primary `model_change` (and the thinking-level
			// writes under it) must be durably discarded, not merely unlinked in
			// memory: the persisted fallback-hop provenance is what a later close/resume
			// reads, and an ordinary trailing thinking entry would persist the
			// fallback's effort onto the primary.
			expect(discardedIds).toEqual(["primary-model-change"]);
		});

		it("keeps fallback-hop effort provenance in the journal when a primary restore is cancelled", async () => {
			// Replay the persisted journal of a cancelled primary restore: without the
			// durable discard, the primary's ordinary `model_change` cleared
			// `preFallbackThinking` and the trailing ordinary thinking entry resumed
			// the primary at the fallback's effort. With the discard, the fallback
			// hop's own entries remain and resume restores the original effort.
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			const temp = TempDir.createSync("@omp-cancelled-restore-journal-");
			const sessionManager = SessionManager.create(temp.path());
			const primarySelector = `${model.provider}/${model.id}:high`;
			const fallbackSelector = `${fallback.provider}/${fallback.id}:low`;

			// Real journal order: the primary is selected at `high`, then the fallback
			// hop is journaled as a fallback-tagged model_change followed by the hop's
			// `low` thinking entry.
			sessionManager.appendModelChange(primarySelector);
			sessionManager.appendThinkingLevelChange("high", "high");
			sessionManager.appendModelChange(fallbackSelector, "fallback", {
				fallback: { from: primarySelector, trigger: "request-error" },
			});
			sessionManager.appendThinkingLevelChange("low", "low");

			// A cancelled primary restore without the durable discard journals the
			// primary as an ordinary model_change and both thinking writes; with the
			// fix, `#maybeRestoreRetryFallbackPrimary` discards this entry instead.
			const primaryChangeId = sessionManager.appendModelChange(primarySelector, "fallback");
			sessionManager.appendThinkingLevelChange("high", "high");
			// The live-effort reapply for the cancelled restore now lands BEFORE the
			// durable discard, on this doomed branch. Writing it after the discard
			// appended an ordinary `thinking_level_change(low)` to the surviving branch,
			// which `buildSessionContext()` read as a non-fallback effort selection and
			// a later resume applied to the primary.
			sessionManager.appendThinkingLevelChange("low", "low");

			const unfixContext = buildSessionContext(sessionManager.getEntries());
			expect(unfixContext.thinkingLevel).toBe("low");
			expect(unfixContext.models.default).toBe(primarySelector);

			await sessionManager.discardEntryDurably(primaryChangeId);

			const fixedContext = buildSessionContext(sessionManager.getEntries());
			expect(fixedContext.thinkingLevel).toBe("high");
			expect(fixedContext.models.default).toBe(primarySelector);
			await sessionManager.close();
		});

		it("keeps first-hop effort provenance in the journal when a later hop is cancelled", async () => {
			// Replay the persisted journal of a cancelled second fallback hop: the
			// hop's doomed branch (its `model_change` and the effort reapply under it)
			// must be discarded as a unit. A restore write landing after the discard
			// appended an ordinary `thinking_level_change(low)` to the surviving
			// branch, which `buildSessionContext()` read as a non-fallback effort
			// selection and a later resume applied to the primary.
			const firstHop = getBundledModel("openai", "gpt-4o-mini");
			if (!firstHop) throw new Error("Expected bundled fallback model");
			const secondHop = getBundledModel("google", "gemini-2.5-flash");
			if (!secondHop) throw new Error("Expected bundled second-hop model");
			const temp = TempDir.createSync("@omp-cancelled-second-hop-journal-");
			const sessionManager = SessionManager.create(temp.path());
			const primarySelector = `${model.provider}/${model.id}:high`;
			const firstHopSelector = `${firstHop.provider}/${firstHop.id}:low`;
			const secondHopSelector = `${secondHop.provider}/${secondHop.id}:minimal`;

			// Real journal order: primary at `high`, then the first hop's
			// fallback-tagged `model_change` and its `low` thinking entry.
			sessionManager.appendModelChange(primarySelector);
			sessionManager.appendThinkingLevelChange("high", "high");
			sessionManager.appendModelChange(firstHopSelector, "fallback", {
				fallback: { from: primarySelector, trigger: "request-error" },
			});
			sessionManager.appendThinkingLevelChange("low", "low");

			// The cancelled second hop's branch: its fallback-tagged `model_change`,
			// the hop's `minimal` thinking write, and the surviving hop's effort
			// reapply (`low`) journaled on the doomed branch before the discard.
			const secondHopChangeId = sessionManager.appendModelChange(secondHopSelector, "fallback", {
				fallback: { from: firstHopSelector, trigger: "request-error" },
			});
			sessionManager.appendThinkingLevelChange("minimal", "minimal");
			sessionManager.appendThinkingLevelChange("low", "low");

			// With the branch still present, the last ordinary selection reads `low`.
			expect(buildSessionContext(sessionManager.getEntries()).thinkingLevel).toBe("low");

			await sessionManager.discardEntryDurably(secondHopChangeId);

			// After the discard, only the first hop's provenance remains, so a later
			// close/resume still restores the primary at its original effort.
			const context = buildSessionContext(sessionManager.getEntries());
			expect(context.thinkingLevel).toBe("high");
			expect(context.models.default).toBe(primarySelector);
			await sessionManager.close();
		});

		it("does not clobber a newer explicit model when cancellation lands during post-swap synchronization", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback race model");
			const selectedModel = { ...fallback, baseUrl: "https://user-selected-route.example" };
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const modelChanges: string[] = [];
			const discardedEntry = { value: null as string | null };
			const emittedEvents: string[] = [];
			const host = createHost(model);
			host.model = () => activeModel;
			host.sessionManager = {
				appendModelChange: (selector: string) => {
					modelChanges.push(selector);
					return `model-change-${modelChanges.length}`;
				},
				getLeafId: () => (modelChanges.length > 0 ? "model-change-1" : "leaf-before-append"),
				discardEntryDurably: async (id: string) => {
					discardedEntry.value = id;
				},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				await releaseSync.promise;
			};
			host.emitSessionEvent = async event => {
				emittedEvents.push(event.type);
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			// An explicit model change while the synchronization is pending advances
			// the fallback generation and takes ownership of the selection.
			activeModel = selectedModel;
			(recovery as never as { clearActiveRetryFallback(): void }).clearActiveRetryFallback();
			controller.abort();
			releaseSync.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			expect(activeModel).toBe(selectedModel);
			expect(discardedEntry.value).toBeNull();
			expect(emittedEvents).toEqual([]);
		});

		it("keeps a newer effort-only selection over cancellation rollback", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const syncStarted = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const modelChanges: string[] = [];
			const discardedEntry = { value: null as string | null };
			const thinkingChanges: unknown[] = [];
			let promptRebuilds = 0;
			const host = createHost(model);
			host.model = () => activeModel;
			host.configuredThinkingLevel = () => Effort.High;
			host.setThinkingLevel = level => thinkingChanges.push(level);
			host.sessionManager = {
				appendModelChange: (selector: string) => {
					modelChanges.push(selector);
					return `model-change-${modelChanges.length}`;
				},
				getLeafId: () => null,
				discardEntryDurably: async (id: string) => {
					discardedEntry.value = id;
				},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				syncStarted.resolve();
				await releaseSync.promise;
			};
			host.refreshBaseSystemPrompt = async () => {
				promptRebuilds += 1;
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			await syncStarted.promise;
			// The cancellation lands inside the post-swap synchronization, but a newer
			// effort-only selection also landed there: it advanced the fallback epoch
			// without swapping the model, so the rollback no longer owns the session.
			controller.abort();
			recovery.noteExternalThinkingSelection();
			releaseSync.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			// The newer selection owns model and effort: the rollback must not restore
			// the primary, rejournal the cancelled hop's effort, discard the hop's
			// entry, or rebuild the stale prompt surface.
			expect(activeModel).toBe(fallback);
			expect(thinkingChanges).toHaveLength(1);
			expect(discardedEntry.value).toBeNull();
			expect(promptRebuilds).toBe(0);
		});

		it("completes the model transaction after an effort-only epoch bump", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const syncStarted = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const modelChanges: string[] = [];
			const emittedEvents: string[] = [];
			const thinkingChanges: unknown[] = [];
			const host = createHost(model);
			host.model = () => activeModel;
			host.configuredThinkingLevel = () => Effort.High;
			host.setThinkingLevel = level => thinkingChanges.push(level);
			host.sessionManager = {
				appendModelChange: (selector: string) => {
					modelChanges.push(selector);
					return `model-change-${modelChanges.length}`;
				},
				getLeafId: () => null,
				discardEntryDurably: async () => {},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				syncStarted.resolve();
				await releaseSync.promise;
			};
			host.emitSessionEvent = async (event: never) => {
				emittedEvents.push((event as { type: string }).type);
			};
			const recovery = new TurnRecovery(host);
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{
					pinFallback: true,
					apiKey: "***",
					signal: new AbortController().signal,
					cause: { trigger: "request-error" },
				},
			);

			await fallbackApplied.promise;
			await syncStarted.promise;
			// An effort-only selection lands while the post-swap synchronization
			// awaited: it advances the fallback epoch without swapping the model and
			// without aborting, so the candidate is installed but unrecorded.
			recovery.noteExternalThinkingSelection();
			releaseSync.resolve();
			const committed = await applying;

			// The apply must finish its own model transaction: the fallback is
			// attributed (model_change journaled, retry_fallback_applied emitted) so
			// cooldown-based restoration can still fire, and the user's newer
			// effort selection survives as the configured level.
			expect(committed).toBe(true);
			expect(activeModel).toBe(fallback);
			expect(modelChanges).toHaveLength(1);
			expect(emittedEvents).toContain("retry_fallback_applied");
			// The hop applied its own level once; the effort-only bump landed
			// without a further journal write from this apply.
			expect(thinkingChanges).toHaveLength(1);
		});

		it("completes the model transaction when an effort-only epoch bump lands during the swap await", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const swapCompleted = Promise.withResolvers<void>();
			const modelChanges: string[] = [];
			const emittedEvents: string[] = [];
			const thinkingChanges: unknown[] = [];
			const host = createHost(model);
			host.model = () => activeModel;
			host.configuredThinkingLevel = () => Effort.High;
			host.setThinkingLevel = level => thinkingChanges.push(level);
			host.sessionManager = {
				appendModelChange: (selector: string) => {
					modelChanges.push(selector);
					return `model-change-${modelChanges.length}`;
				},
				getLeafId: () => null,
				discardEntryDurably: async () => {},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					// The effort-only selection lands while the swap is still in
					// flight, before the apply's post-swap epoch check runs.
					recovery.noteExternalThinkingSelection();
					swapCompleted.resolve();
				}
			};
			host.syncAfterModelChange = async () => {};
			host.emitSessionEvent = async (event: never) => {
				emittedEvents.push((event as { type: string }).type);
			};
			const recovery = new TurnRecovery(host);
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{
					pinFallback: true,
					apiKey: "***",
					signal: new AbortController().signal,
					cause: { trigger: "request-error" },
				},
			);

			// An effort-only selection lands while the model swap itself awaited:
			// it advances the fallback epoch without swapping the model, so the
			// post-swap epoch check must not abandon the now-installed candidate.
			await swapCompleted.promise;
			const committed = await applying;

			expect(committed).toBe(true);
			expect(activeModel).toBe(fallback);
			// The apply journals its own model_change exactly once.
			expect(modelChanges).toHaveLength(1);
			expect(emittedEvents).toContain("retry_fallback_applied");
			// The user's newer effort selection survives: the apply must not write
			// the fallback selector's level over it.
			expect(thinkingChanges).toHaveLength(0);
		});

		it("does not rejournal a preserved tier over a newer surviving tier selection", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const rejournalledTiers: unknown[] = [];
			const staleTierEntry = {
				id: "tier-stale",
				type: "service_tier_change",
				parentId: "think-hop",
				serviceTier: { openai: undefined },
			};
			const thinkEntry = { id: "think-hop", type: "thinking_level_change", parentId: "model-change" };
			const modelChangeEntry = { id: "model-change", type: "model_change" };
			// The user's newer tier choice, journaled while the durable discard awaited.
			const newerTierEntry = {
				id: "tier-newer",
				type: "service_tier_change",
				parentId: "think-hop",
				serviceTier: { openai: "priority" },
			};
			let entries: unknown[] = [modelChangeEntry, thinkEntry, staleTierEntry];
			const host = createHost(model);
			host.model = () => activeModel;
			host.sessionManager = {
				appendModelChange: () => `model-change`,
				getLeafId: () => "model-change",
				discardEntryDurably: async () => {
					// The discard awaited: the user's newer tier choice lands on the
					// surviving branch before the discard completes.
					entries = [modelChangeEntry, staleTierEntry, newerTierEntry];
				},
				getSessionId: () => "replay-unsafe-session",
				getEntry: (id: string) => (id === "model-change" ? modelChangeEntry : undefined) as never,
				getEntries: () => entries as never,
				appendServiceTierChange: (tier: unknown) => {
					rejournalledTiers.push(tier);
				},
			} as never;
			host.setThinkingLevel = () => {};
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				await releaseSync.promise;
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			controller.abort();
			releaseSync.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			expect(activeModel).toBe(model);
			// The newer tier entry survived the discard, so the preserved snapshot
			// must not be replayed over it: no re-journal happens.
			expect(rejournalledTiers).toEqual([]);
		});

		it("forwards an ownership predicate to the stale prompt rebuild during cancellation rollback", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const commitIfReceived = { value: false };
			const host = createHost(model);
			host.model = () => activeModel;
			host.sessionManager = {
				appendModelChange: (selector: string) => `model-change`,
				getLeafId: () => "model-change",
				discardEntryDurably: async () => {},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setThinkingLevel = () => {};
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				await releaseSync.promise;
			};
			host.refreshBaseSystemPrompt = async (commitIf?: () => boolean) => {
				commitIfReceived.value = typeof commitIf === "function";
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			controller.abort();
			releaseSync.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			expect(activeModel).toBe(model);
			// The rollback rebuilds the previous model's prompt surface through the
			// ownership predicate, so a newer selection landing mid-render is rejected
			// before it can journal a stale prompt.
			expect(commitIfReceived.value).toBe(true);
		});

		it("keeps the rollback prompt repair committable across an effort-only generation bump", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const commitVerdicts: boolean[] = [];
			const host = createHost(model);
			host.model = () => activeModel;
			host.sessionManager = {
				appendModelChange: () => `model-change`,
				getLeafId: () => "model-change",
				discardEntryDurably: async () => {},
				getSessionId: () => "replay-unsafe-session",
			} as never;
			host.setThinkingLevel = () => {};
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				await releaseSync.promise;
			};
			host.refreshBaseSystemPrompt = async (commitIf?: () => boolean) => {
				// The user's effort-only choice lands while the rebuild awaits: it
				// advances the fallback generation without changing the model.
				recovery.noteExternalThinkingSelection();
				commitVerdicts.push(commitIf?.() ?? false);
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			controller.abort();
			releaseSync.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			expect(activeModel).toBe(model);
			// The effort-only bump must not reject the repair: the restored model is
			// still current, so the rebuild commits the previous model's prompt surface.
			expect(commitVerdicts).toEqual([true]);
		});

		it("rejournals a service-tier choice that landed inside a discarded rollback hop", async () => {
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!fallback) throw new Error("Expected bundled fallback model");
			let activeModel = model;
			const fallbackApplied = Promise.withResolvers<void>();
			const releaseSync = Promise.withResolvers<void>();
			const rejournalledTiers: unknown[] = [];
			const tierEntry = {
				id: "tier-user",
				type: "service_tier_change",
				parentId: "think-hop",
				serviceTier: { openai: undefined },
			};
			const thinkEntry = { id: "think-hop", type: "thinking_level_change", parentId: "model-change" };
			const modelChangeEntry = { id: "model-change", type: "model_change" };
			const host = createHost(model);
			host.model = () => activeModel;
			host.sessionManager = {
				appendModelChange: () => "model-change",
				getLeafId: () => "model-change",
				discardEntryDurably: async () => {},
				getSessionId: () => "replay-unsafe-session",
				getEntry: (id: string) => (id === "model-change" ? modelChangeEntry : undefined) as never,
				getEntries: () => [modelChangeEntry, thinkEntry, tierEntry] as never,
				appendServiceTierChange: (tier: unknown) => {
					rejournalledTiers.push(tier);
				},
			} as never;
			host.setThinkingLevel = () => {};
			host.setModelWithProviderSessionReset = async nextModel => {
				activeModel = nextModel;
				if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
					fallbackApplied.resolve();
				}
			};
			host.syncAfterModelChange = async () => {
				await releaseSync.promise;
			};
			const recovery = new TurnRecovery(host);
			const controller = new AbortController();
			const applying = recovery.applyRetryFallbackCandidate(
				"default",
				{
					raw: `${fallback.provider}/${fallback.id}`,
					provider: fallback.provider,
					id: fallback.id,
					thinkingLevel: undefined,
				},
				`${model.provider}/${model.id}`,
				{ pinFallback: true, apiKey: "***", signal: controller.signal, cause: { trigger: "request-error" } },
			);

			await fallbackApplied.promise;
			controller.abort();
			releaseSync.resolve();
			const committed = await applying;

			expect(committed).toBe(false);
			expect(activeModel).toBe(model);
			// The user's tier choice sat below the hop's thinking entry, so the durable
			// discard dropped it; it must be re-journaled on the surviving branch.
			expect(rejournalledTiers).toEqual([{ openai: undefined }]);
		});

		it("threads a session override through to the registry recovery check", async () => {
			const host = createHost(model);
			const recovery = new TurnRecovery(host);
			const seen: Array<string | undefined> = [];
			const original = modelRegistry.isSelectorSuppressedWithRecovery.bind(modelRegistry);
			modelRegistry.isSelectorSuppressedWithRecovery = async (selector, options) => {
				seen.push(options.sessionId);
				return await original(selector, options);
			};
			try {
				const selector = {
					raw: `${model.provider}/${model.id}`,
					provider: model.provider,
					id: model.id,
					thinkingLevel: undefined,
				};
				await recovery.isRetryFallbackSelectorSuppressed(selector, undefined, "advisor-session-1");
				await recovery.isRetryFallbackSelectorSuppressed(selector, undefined);
			} finally {
				modelRegistry.isSelectorSuppressedWithRecovery = original;
			}
			expect(seen[0]).toBe("advisor-session-1");
			expect(seen[1]).toBe("test-session");
		});
	});

	describe("Responses request-body read timeout", () => {
		const timeoutTurn = (content: Block[] = [], extra: Partial<AssistantMessage> = {}) =>
			msg(content, {
				api: "openai-responses",
				errorStatus: 408,
				errorMessage: "Timed out reading request body.",
				requestBodyReadTimeoutFullReplay: true,
				...extra,
			});
		const settled = (content: Block[]) => msg(content, { stopReason: "stop", errorMessage: undefined });

		it.each([
			["visible partial output", [TEXT]],
			["tool-call output", [call()]],
		])("keeps %s when the full-replay recovery is vetoed", async (_label, content) => {
			const message = timeoutTurn(content);
			const host = createHost(model, { messages: [message] });
			expect(await new TurnRecovery(host).handleResponsesRequestBodyReadTimeout(message)).toBe("handled-terminal");
			expect(host.agent.state.messages).toContain(message);
		});

		it("ignores a stale full-replay marker on an aborted turn", async () => {
			const message = timeoutTurn([], { stopReason: "aborted" });
			expect(await withTail(message).handleResponsesRequestBodyReadTimeout(message)).toBe("not-applicable");
		});

		it.each<[string, Block[] | undefined, "handled-retry" | "handled-terminal"]>([
			["re-arms after an intervening turn that produced output", [call("call-progress")], "handled-retry"],
			["stays one-shot while the same prompt makes no progress", undefined, "handled-terminal"],
			["does not re-arm on a settled turn without output", [], "handled-terminal"],
		])("%s", async (_label, between, second) => {
			const recovery = rec({ shakeSucceeds: true });
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			if (between) await recovery.onAssistantSettledSuccessfully(settled(between));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe(second);
		});
	});

	describe("usage-limit attribution to the issuing provider", () => {
		function quotaHost(current: Model) {
			const host = createHost(current, { fallbackChains: CHAIN });
			const delays: (number | undefined)[] = [];
			host.emitSessionEvent = async event => {
				if (event.type === "auto_retry_start") delays.push(event.delayMs);
			};
			const recovery = new TurnRecovery(host);
			const redeem = spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
			const cooldown = spyOn(recovery, "noteRetryFallbackCooldown").mockImplementation(() => {});
			return { host, recovery, delays, redeem, cooldown };
		}

		it.each([true, false])(
			"retries a delayed old-provider quota error promptly without blocking the healthy provider (recorded: %p)",
			async record => {
				const { recovery, delays, redeem, cooldown } = quotaHost(model);
				const mark = spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
				const failed = codexQuota();
				if (record) await recovery.recordUsageLimitOutcome(failed);
				expect(mark).not.toHaveBeenCalled();
				expect(await recovery.handleRetryableError(failed)).toBe(true);
				expect(redeem).not.toHaveBeenCalled();
				expect(cooldown).not.toHaveBeenCalled();
				expect(delays[0] ?? Infinity).toBeLessThan(60_000);
			},
		);

		it("still attributes a same-provider quota error to the current provider", async () => {
			const mark = spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });
			const failed = msg([], {
				errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
				errorModelScoped: true,
			});
			expect(await rec().recordUsageLimitOutcome(failed)).toBe(true);
			expect(mark).toHaveBeenCalledWith("anthropic", "test-session", {
				retryAfterMs: expect.any(Number),
				providerTimed: true,
				modelScoped: true,
				baseUrl: model.baseUrl,
				modelId: model.id,
				signal: expect.any(AbortSignal),
			});
		});

		it("ignores old-provider quota policy when the model changes during marking", async () => {
			const { host, recovery, delays, redeem, cooldown } = quotaHost(codex);
			let active = codex;
			host.model = () => active;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<{ switched: boolean }>();
			const mark = spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
				entered.resolve();
				return release.promise;
			});
			const failed = codexQuota();
			const recording = recovery.recordUsageLimitOutcome(failed);
			await entered.promise;
			active = model;
			release.resolve({ switched: false });
			await recording;
			expect(mark).toHaveBeenCalledWith("openai-codex", "test-session", expect.any(Object));
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			expect(delays[0] ?? Infinity).toBeLessThan(60_000);
		});

		it("does not treat an old reset as current credential recovery after an awaited switch", async () => {
			const { host, recovery, delays, redeem, cooldown } = quotaHost(codex);
			let active = codex;
			host.model = () => active;
			spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<{ restored: boolean }>();
			redeem.mockImplementation(async () => {
				entered.resolve();
				return release.promise;
			});
			const failed = codexQuota();
			await recovery.recordUsageLimitOutcome(failed);
			const retrying = recovery.handleRetryableError(failed);
			await entered.promise;
			active = model;
			release.resolve({ restored: true });
			expect(await retrying).toBe(true);
			expect(cooldown).not.toHaveBeenCalled();
			expect(delays[0]).toBeGreaterThan(0);
			expect(delays[0] ?? Infinity).toBeLessThan(60_000);
		});

		it("does not replay visible output or block the healthy provider for an old quota error", async () => {
			const recovery = rec();
			const mark = spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const failed = codexQuota([TEXT]);
			expect(recovery.isRetryableError(failed)).toBe(false);
			await recovery.recordUsageLimitOutcome(failed);
			expect(mark).not.toHaveBeenCalled();
		});
	});

	// A post-call classifier refusal (errorId 0, so AIError.retriable can't rescue it), a Gemini malformed call, or a
	// transport error after a complete tool call: the agent loop pairs each unrun call with a synthetic
	// `executed: false` result. Only positive proof that no call ran makes the turn replay-safe.
	const TRANSPORT = {
		"socket close":
			"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		"Codex body-read error":
			"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body",
	};
	describe.each<[string, Partial<AssistantMessage>]>([
		[
			"classifier refusal",
			{
				...REFUSAL,
				errorId: 0,
				errorMessage:
					"Refusal (cyber): This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.",
			},
		],
		["malformed function call", { errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL" }],
		["timeout", {}],
		...Object.entries(TRANSPORT).map(([label, errorMessage]): [string, Partial<AssistantMessage>] => [
			label,
			{ errorMessage },
		]),
	])("%s with emitted tool calls", (_kind, extra) => {
		it.each<[string, Block[], AgentMessage[], boolean]>([
			["the only call provably never executed", [call()], [synthetic()], true],
			["the call produced a real result", [call()], [real()], false],
			["a synthetic result is followed by a real one", [call()], [synthetic(), real()], false],
			["only some calls went unexecuted", [call("c1"), call("c2")], [real("c1"), synthetic("c2")], false],
			["the turn also committed visible text", [TEXT, call()], [synthetic()], false],
			["the call has no result", [call()], [], false],
			["one call is synthetic-paired and another unpaired", [call("c1"), call("c2")], [synthetic("c1")], false],
			["a generated image sits beside the call", [IMAGE, call()], [synthetic()], false],
			["a server tool sits beside the call", [SERVER_TOOL, call()], [synthetic()], false],
		])("when %s → retry %p", (_label, content, tail, expected) => {
			const message = msg(content, extra);
			expect(withTail(message, tail).isRetryableError(message)).toBe(expected);
		});
	});

	it.each(Object.values(TRANSPORT))("does not resume an executed tool after %s", errorMessage => {
		for (const tail of [[real()], [synthetic(), real()]]) {
			const message = msg([call()], { errorMessage });
			expect(withTail(message, tail).classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		}
	});

	describe("resolved interrupted tool turns", () => {
		const cursor = (errorMessage: string): Partial<AssistantMessage> => ({ provider: "cursor", errorMessage });
		// Production persists the Transient flag that ProviderResponseError(kind: "incomplete-stream") attaches.
		const gateway = (errorMessage: string): Partial<AssistantMessage> => ({
			provider: "opencode-go",
			errorMessage,
			errorId: AIError.create(AIError.Flag.Transient),
		});
		const PYTHON = [
			"Codex error event: <StreamReset stream_id:1283, error_code:2, remote_reset:True> (code=api_error)",
			"Codex error event: peer closed connection without sending complete message body (incomplete chunked read) (code=api_error)",
		];
		const python = (errorMessage: string): Partial<AssistantMessage> => ({
			api: "openai-codex-responses",
			provider: "openai-codex",
			errorId: 0,
			errorMessage,
		});
		const INTERNAL = "Stream closed with error code NGHTTP2_INTERNAL_ERROR";
		type Row = [
			string,
			Partial<AssistantMessage>,
			Block[],
			AgentMessage[],
			"reasonless-abort" | "stream-stall" | undefined,
		];

		it.each<Row>([
			...PYTHON.flatMap((e): Row[] => [
				[`committed text: ${e}`, python(e), [TEXT], [], undefined],
				[`completed tool: ${e}`, python(e), [call()], [real()], "stream-stall"],
				[`unresolved tool: ${e}`, python(e), [call()], [], undefined],
			]),
			[
				"Cursor NGHTTP2_INTERNAL_ERROR after a marked exec",
				cursor(INTERNAL),
				[call("call-1", "bash", true)],
				[real()],
				"stream-stall",
			],
			[
				"Cursor NGHTTP2_REFUSED_STREAM after a marked exec",
				cursor("Stream closed with error code NGHTTP2_REFUSED_STREAM"),
				[call("call-1", "bash", true)],
				[real()],
				"stream-stall",
			],
			...[
				"Request was aborted",
				"Request was aborted.",
				"The operation was aborted",
				"The operation was aborted.",
			].map((e): Row => [`generic abort: ${e}`, cursor(e), [call()], [real()], "reasonless-abort"]),
			[
				"Cursor HTTP/2 reset after an unmarked MCP result",
				cursor(INTERNAL),
				[call("m", MCP)],
				[real("m", MCP)],
				"stream-stall",
			],
			[
				"Cursor idle stall after an unmarked MCP call",
				cursor("Provider stream stalled while waiting for the next event"),
				[call("m", MCP)],
				[real("m", MCP)],
				"stream-stall",
			],
			[
				"Connect-wrapped NGHTTP2 close",
				cursor(`Connect error failed_precondition: Error: ${INTERNAL}`),
				[call("m", MCP)],
				[real("m", MCP)],
				"stream-stall",
			],
			["HTTP/2 reset without a result", cursor(INTERNAL), [call("call-1", "bash", true)], [], undefined],
			[
				"HTTP/2 CANCEL reset",
				cursor("Stream closed with error code NGHTTP2_CANCEL"),
				[call("call-1", "bash", true)],
				[real()],
				undefined,
			],
			...[
				"OpenAI completions stream closed before a finish_reason was received",
				"OpenAI responses stream closed before a terminal response event was received",
				"Codex stream ended before terminal completion event",
				"Cursor stream ended before turnEnded",
			].map((e): Row => [`premature close: ${e}`, gateway(e), [call()], [synthetic()], "stream-stall"]),
			[
				"premature close without a result",
				gateway("OpenAI completions stream closed before a finish_reason was received"),
				[call()],
				[],
				undefined,
			],
			["unrelated provider error", gateway("Provider returned 500 boom"), [call()], [real()], undefined],
		])("%s → %p", (_label, extra, content, tail, expected) => {
			const message = msg(content, extra);
			expect(withTail(message, tail).classifyResolvedInterruptedToolTurn(message)).toBe(expected);
		});

		it.each([...PYTHON, INTERNAL])("never replays %s", errorMessage => {
			const extra = errorMessage === INTERNAL ? cursor(INTERNAL) : python(errorMessage);
			for (const [content, tail] of [
				[[TEXT], []],
				[[call("call-1", "bash", true)], [real()]],
				[[call()], []],
			] as [Block[], AgentMessage[]][]) {
				const message = msg(content, extra);
				expect(withTail(message, tail).isRetryableError(message)).toBe(false);
			}
		});
	});

	it.each<[string, Model, string, Record<string, string>, Record<string, string[]>, string]>([
		[
			"maps an ephemeral fallback hop to default instead of a shared later-listed role",
			model,
			"fallback",
			{ default: SONNET, vision: SONNET },
			{ vision: [MINI], default: [MINI] },
			"default",
		],
		[
			"uses the live vision role when it shares a model with default",
			model,
			"vision",
			{ default: SONNET, vision: SONNET },
			{ vision: [MINI], default: [MINI] },
			"vision",
		],
		[
			"ignores a recorded role whose assignment no longer matches",
			model,
			"vision",
			{ default: SONNET, vision: MINI },
			{ vision: [MINI], default: [MINI] },
			"default",
		],
		// #12421: resolving no chain let a wait past retry.maxDelayMs fail fast; the walk that produced the hop stays
		// reachable first through the pinned active fallback role, so attaching `default` cannot displace it.
		[
			"attaches the default chain to an ephemeral hop that is not default's primary (#12421)",
			mini,
			"fallback",
			{ default: SONNET },
			{ default: [SONNET] },
			"default",
		],
	])("%s", (_label, current, lastModelChangeRole, modelRoles, fallbackChains, expected) => {
		const recovery = rec({ lastModelChangeRole, modelRoles, fallbackChains }, current);
		expect(recovery.resolveRetryFallbackRole(`${current.provider}/${current.id}`, current)).toBe(expected);
	});

	it("does not inherit the main session's active fallback role for an explicitly unpinned owner (#15101)", () => {
		const recovery = new TurnRecovery(
			createHost(model, {
				fallbackChains: { default: ["openai/gpt-4o"], advisor: [MINI] },
				modelRoles: { advisor: SONNET },
			}),
			{ initialRetryFallback: { role: "default", originalSelector: SONNET, originalThinkingLevel: undefined } },
		);
		expect(recovery.retryFallbackChainKeys(SONNET, model, { pinnedRole: undefined, roleHint: "advisor" })).toEqual([
			"advisor",
		]);
		expect(recovery.retryFallbackChainKeys(SONNET, model, { roleHint: "advisor" })).toEqual(["default", "advisor"]);
	});

	// Gemini reports MALFORMED_FUNCTION_CALL when the model transcribes the call as text; a stream dying after text
	// rendered cannot be replayed either. Both keep the committed turn and continue with a corrective reminder.
	const malformedTextTurn = () =>
		msg(
			[{ type: "text", text: "```call:default_api:read{i:Read call_frame.rs,path:src/call_frame.rs:215-320}```" }],
			{
				errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL",
			},
		);
	const stalledTextTurn = (
		content: Block[] = [{ type: "text", text: "Here is the first half of the answ" }],
		errorMessage = "Anthropic stream stalled while waiting for the next event",
	) => msg(content, { errorMessage, errorId: AIError.create(AIError.Flag.Transient) });

	it.each<[string, () => AssistantMessage, (r: TurnRecovery, m: AssistantMessage) => boolean, string, string]>([
		[
			"malformed function call",
			malformedTextTurn,
			(r, m) => r.handleMalformedFunctionCallStop(m),
			"malformed",
			"malformed-function-call-retry",
		],
		[
			"committed-text stream stall",
			stalledTextTurn,
			(r, m) => r.handleCommittedTextStreamStall(m),
			"Continue exactly where it stopped",
			"stream-stall-continue",
		],
	])("continues a %s once replay is refused, capped per prompt", (_label, turn, handle, phrase, source) => {
		const message = turn();
		const { recovery, messages, continues } = continuationHost(message);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		expect(handle(recovery, message)).toBe(true);
		expect(messages[0]).toBe(message);
		const text = reminderText(messages[1]);
		expect(text).toContain(phrase);
		expect(text).toContain("Attempt #1/3");
		expect(continues).toEqual([source]);

		expect(handle(recovery, message)).toBe(true);
		expect(handle(recovery, message)).toBe(true);
		expect(handle(recovery, message)).toBe(false);
		expect(continues).toHaveLength(3);
		recovery.resetForNewPrompt();
		expect(handle(recovery, message)).toBe(true);
	});

	it("ignores errors that are not malformed function calls", () => {
		const message = msg([TEXT], { errorMessage: "500 Internal Server Error" });
		const { recovery, messages, continues } = continuationHost(message);
		expect(recovery.handleMalformedFunctionCallStop(message)).toBe(false);
		expect(messages).toHaveLength(1);
		expect(continues).toEqual([]);
	});

	it.each([
		"Stream closed with error code NGHTTP2_INTERNAL_ERROR",
		"OpenAI responses stream closed before a terminal response event was received",
		"The socket connection was closed unexpectedly before the response completed",
		// A proxy that cuts the upstream stream substitutes an in-band error frame for the missing terminal event.
		"Anthropic stream envelope error: error frame received before message_stop (type=server_error code=upstream_stream_truncated): [upstream stream truncated (no completion event; 0 text chars)]",
	])("resumes committed text after %s", errorMessage => {
		const message = stalledTextTurn(undefined, errorMessage);
		const { recovery, continues } = continuationHost(message);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(continues).toEqual(["stream-stall-continue"]);
	});

	it("resumes a Factory Droid Gemini text stream that ends without a finish reason", async () => {
		const truncated = JSON.stringify({
			candidates: [{ content: { role: "model", parts: [{ text: "Here is the first half" }] } }],
		});
		const message = await streamFactoryDroidGemini(
			factoryGemini(),
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{
				baseUrl: "https://api.factory.ai/api/llm/g/v1",
				headers: { "x-api-provider": "google" },
				fetch: captureFetch([], [truncated]),
			},
		).result();
		const { recovery, continues } = continuationHost(message);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(continues).toEqual(["stream-stall-continue"]);
	});

	it("continues a Codex turn the native lane dropped over omp's steer after committed text", () => {
		const astra = bundled("openai-codex", "gpt-6-astra");
		const message = msg(
			[{ type: "text", text: "RoboOMP's attribution is already in. I'll squash" }],
			{
				errorMessage:
					"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)",
			},
			astra,
		);
		const { recovery, messages, continues } = continuationHost(message, {}, astra);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		expect(messages[0]).toBe(message);
		expect(continues).toEqual(["stream-stall-continue"]);
	});

	it("leaves uncommitted text, tool turns, other errors, and disabled retry to the error path", () => {
		const cases: Array<[AssistantMessage, boolean]> = [
			[stalledTextTurn(), false],
			[stalledTextTurn([{ type: "text", text: "Reading it now" }, call()]), true],
			[stalledTextTurn([THINK]), true],
			[stalledTextTurn(undefined, "500 Internal Server Error"), true],
		];
		for (const [message, textOutputCommitted] of cases) {
			const { recovery, messages, continues } = continuationHost(message, { textOutputCommitted });
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
			expect(messages).toHaveLength(1);
			expect(continues).toEqual([]);
		}
		const message = stalledTextTurn();
		const { recovery, continues } = continuationHost(message);
		recovery.setAutoRetryEnabled(false);
		expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
		expect(continues).toEqual([]);
	});

	// A mid-turn server-side fallback persists a `fallback` boundary before the fallback model emits anything; an
	// abort right there is as replay-safe as an empty turn.
	it("retries a boundary-only reasonless abort and still settles one carrying output", () => {
		const boundary: Block = {
			type: "fallback",
			from: { model: "claude-opus-5-5" },
			to: { model: "claude-opus-4-8" },
		};
		const aborted = (content: Block[]) =>
			msg(content, { stopReason: "aborted", errorMessage: "Request was aborted" });
		expect(rec().isRetryableReasonlessAbort(aborted([boundary]))).toBe(true);
		expect(rec().isRetryableReasonlessAbort(aborted([boundary, { type: "text", text: "Partial answer" }]))).toBe(
			false,
		);
	});
});
