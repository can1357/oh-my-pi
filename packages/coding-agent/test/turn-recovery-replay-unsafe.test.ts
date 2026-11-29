import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage, SyntheticToolResultDetails } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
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

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeMessage(content: AssistantMessage["content"], model: Model): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: "error",
		errorMessage: "timeout",
		timestamp: Date.now(),
	};
}

function stampIssuedProvider(message: AssistantMessage, provider: string): void {
	(message as AssistantMessage & { [kUsageLimitRequestProvider]?: string })[kUsageLimitRequestProvider] = provider;
}

function createHost(
	model: Model,
	modelRegistry: ModelRegistry,
	options: {
		fallbackChains?: Record<string, string[]>;
		textOutputCommitted?: boolean;
		messages?: readonly AgentMessage[];
		lastModelChangeRole?: string;
		modelRoles?: Record<string, string>;
		shakeSucceeds?: boolean;
		contextFits?: boolean;
	} = {},
): TurnRecoveryHost {
	const settings = Settings.isolated({
		"retry.baseDelayMs": 1,
		...(options.fallbackChains ? { "retry.fallbackChains": options.fallbackChains } : {}),
		...(options.modelRoles ? { modelRoles: options.modelRoles } : {}),
	});
	if (options.modelRoles) {
		for (const [role, selector] of Object.entries(options.modelRoles)) {
			settings.setModelRole(role, selector);
		}
	}
	const agentState = { messages: options.messages ?? [] };
	return {
		agent: {
			state: agentState,
			replaceMessages(messages: AgentMessage[]) {
				agentState.messages = messages;
			},
		} as never,
		sessionManager: {
			getLastModelChangeRole: () => options.lastModelChangeRole,
			getLeafId: () => null,
			discardEntryDurably: async () => {},
			getBranch: () => [],
			getBranchView: () => [],
			getSessionId: () => "test-session",
		} as never,
		persistedAssistantEntryId: () => undefined,
		settings,
		modelRegistry,
		configWarnings: [],
		model: () => model,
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

describe("TurnRecovery replay-unsafe output classification", () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model claude-sonnet-4-5");

	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-turn-recovery-replay-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		// Live-role resolution (#liveRetryRoleHint) filters by provider auth;
		// pin a runtime key so the test does not depend on host env credentials.
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistrySettings = Settings.isolated();
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: modelRegistrySettings });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	it("rolls back a usage fallback cancelled during model reconciliation", async () => {
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!fallback) throw new Error("Expected bundled fallback model");
		let activeModel = model;
		const fallbackApplied = Promise.withResolvers<void>();
		const releaseReconciliation = Promise.withResolvers<void>();
		const modelChanges: string[] = [];
		const emittedEvents: string[] = [];
		const host = createHost(model, modelRegistry);
		host.model = () => activeModel;
		host.sessionManager = {
			appendModelChange: (selector: string) => modelChanges.push(selector),
			getLeafId: () => null,
			discardEntryDurably: async () => {},
			getSessionId: () => "replay-unsafe-session",
		} as never;
		host.setModelWithProviderSessionReset = async nextModel => {
			activeModel = nextModel;
			if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
				fallbackApplied.resolve();
				await releaseReconciliation.promise;
			}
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
			{ pinFallback: true, apiKey: "test-key", signal: controller.signal, cause: { trigger: "request-error" } },
		);

		await fallbackApplied.promise;
		controller.abort();
		releaseReconciliation.resolve();
		const committed = await applying;

		expect(committed).toBe(false);
		expect(activeModel).toBe(model);
		expect(modelChanges).toEqual([]);
		expect(emittedEvents).toEqual([]);
	});

	it("does not commit a fallback superseded during model reconciliation", async () => {
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!fallback) throw new Error("Expected bundled fallback race model");
		const selectedModel = { ...fallback, baseUrl: "https://user-selected-route.example" };
		let activeModel = model;
		const fallbackApplied = Promise.withResolvers<void>();
		const releaseReconciliation = Promise.withResolvers<void>();
		const modelChanges: string[] = [];
		const emittedEvents: string[] = [];
		const thinkingChanges: unknown[] = [];
		const host = createHost(model, modelRegistry);
		host.model = () => activeModel;
		host.sessionManager = {
			appendModelChange: (selector: string) => modelChanges.push(selector),
			getLeafId: () => null,
			discardEntryDurably: async () => {},
			getSessionId: () => "replay-unsafe-session",
		} as never;
		host.setThinkingLevel = level => thinkingChanges.push(level);
		host.setModelWithProviderSessionReset = async nextModel => {
			activeModel = nextModel;
			if (nextModel.provider === fallback.provider && nextModel.id === fallback.id) {
				fallbackApplied.resolve();
				await releaseReconciliation.promise;
			}
		};
		host.emitSessionEvent = async event => {
			emittedEvents.push(event.type);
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
			{ pinFallback: true, apiKey: "test-key", cause: { trigger: "request-error" } },
		);

		await fallbackApplied.promise;
		activeModel = selectedModel;
		releaseReconciliation.resolve();
		const committed = await applying;

		expect(committed).toBe(false);
		expect(activeModel).toBe(selectedModel);
		expect(modelChanges).toEqual([]);
		expect(thinkingChanges).toEqual([]);
		expect(emittedEvents).toEqual([]);
	});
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
		const host = createHost(model, modelRegistry);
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
		const host = createHost(model, modelRegistry);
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
		const host = createHost(model, modelRegistry);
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
		const host = createHost(model, modelRegistry);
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
		const host = createHost(model, modelRegistry);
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

	it("keeps a committed fallback when cancellation arrives during applied-event delivery", async () => {
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!fallback) throw new Error("Expected bundled fallback model");
		let activeModel = model;
		const eventStarted = Promise.withResolvers<void>();
		const releaseEvent = Promise.withResolvers<void>();
		const modelChanges: string[] = [];
		const host = createHost(model, modelRegistry);
		host.model = () => activeModel;
		host.sessionManager = {
			appendModelChange: (selector: string) => modelChanges.push(selector),
			getLeafId: () => null,
			discardEntryDurably: async () => {},
			getSessionId: () => "replay-unsafe-session",
		} as never;
		host.setModelWithProviderSessionReset = async nextModel => {
			activeModel = nextModel;
		};
		host.emitSessionEvent = async event => {
			if (event.type !== "retry_fallback_applied") return;
			eventStarted.resolve();
			await releaseEvent.promise;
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
			{ pinFallback: true, apiKey: "test-key", signal: controller.signal, cause: { trigger: "request-error" } },
		);

		await eventStarted.promise;
		controller.abort();
		releaseEvent.resolve();
		const committed = await applying;

		expect(committed).toBe(true);
		expect(activeModel.provider).toBe(fallback.provider);
		expect(activeModel.id).toBe(fallback.id);
		expect(modelChanges).toEqual([`${fallback.provider}/${fallback.id}`]);
	});

	it("treats a failed turn with partial non-whitespace text as NOT retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "Here is the first part of my answer" }], model);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("keeps visible partial output when the full-replay timeout recovery is vetoed", async () => {
		const message = {
			...makeMessage([{ type: "text", text: "Visible partial answer" }], model),
			api: "openai-responses" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		};
		const host = createHost(model, modelRegistry, { messages: [message] });
		const recovery = new TurnRecovery(host);
		expect(await recovery.handleResponsesRequestBodyReadTimeout(message)).toBe("handled-terminal");
		expect(host.agent.state.messages).toContain(message);
	});

	it("keeps tool-call output when the full-replay timeout recovery is vetoed", async () => {
		const message = {
			...makeMessage([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }], model),
			api: "openai-responses" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		};
		const host = createHost(model, modelRegistry, { messages: [message] });
		const recovery = new TurnRecovery(host);
		expect(await recovery.handleResponsesRequestBodyReadTimeout(message)).toBe("handled-terminal");
		expect(host.agent.state.messages).toContain(message);
	});

	it("ignores a stale full-replay marker on an aborted turn", async () => {
		const message = {
			...makeMessage([], model),
			api: "openai-responses" as const,
			stopReason: "aborted" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		};
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { messages: [message] }));
		expect(await recovery.handleResponsesRequestBodyReadTimeout(message)).toBe("not-applicable");
	});

	describe("full-replay timeout one-shot lifecycle", () => {
		const timeoutTurn = (): AssistantMessage => ({
			...makeMessage([], model),
			api: "openai-responses" as const,
			errorStatus: 408,
			errorMessage: "Timed out reading request body.",
			requestBodyReadTimeoutFullReplay: true,
		});
		const settledTurn = (content: AssistantMessage["content"]): AssistantMessage => ({
			...makeMessage(content, model),
			stopReason: "stop" as const,
			errorMessage: undefined,
		});

		it("re-arms the recovery after an intervening turn that produced output", async () => {
			const recovery = new TurnRecovery(createHost(model, modelRegistry, { shakeSucceeds: true }));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			await recovery.onAssistantSettledSuccessfully(
				settledTurn([{ type: "toolCall", id: "call-progress", name: "bash", arguments: { command: "pwd" } }]),
			);
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
		});

		it("stays bound to one changed retry while the same prompt makes no progress", async () => {
			const recovery = new TurnRecovery(createHost(model, modelRegistry, { shakeSucceeds: true }));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-terminal");
		});

		it("does not re-arm on a settled turn that produced no output", async () => {
			const recovery = new TurnRecovery(createHost(model, modelRegistry, { shakeSucceeds: true }));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-retry");
			await recovery.onAssistantSettledSuccessfully(settledTurn([]));
			expect(await recovery.handleResponsesRequestBodyReadTimeout(timeoutTurn())).toBe("handled-terminal");
		});
	});

	it("does not replay a long OpenCode Go usage limit after committed text", () => {
		const openCodeModel = getBundledModel("opencode-go", "deepseek-v4-flash");
		if (!openCodeModel) throw new Error("Expected bundled OpenCode Go model");
		const recovery = new TurnRecovery(
			createHost(openCodeModel, modelRegistry, {
				fallbackChains: {
					[`${openCodeModel.provider}/${openCodeModel.id}`]: ["openai/gpt-4o-mini"],
				},
			}),
		);
		const message = {
			...makeMessage([{ type: "text", text: "Already shown to the user" }], openCodeModel),
			errorMessage: "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=3242000",
		} as AssistantMessage;
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("does not block or cool down the healthy provider for a delayed old-provider quota error", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(model, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		const recovery = new TurnRecovery(host);
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
		const cooldown = vi.spyOn(recovery, "noteRetryFallbackCooldown").mockImplementation(() => {});
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			await recovery.recordUsageLimitOutcome(failed);
			expect(mark).not.toHaveBeenCalled();
			const retried = await recovery.handleRetryableError(failed);
			expect(retried).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			const retryStart = events.find(event => event.type === "auto_retry_start");
			expect(retryStart).toBeDefined();
			expect(retryStart?.delayMs ?? Infinity).toBeLessThan(60_000);
		} finally {
			mark.mockRestore();
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("does not spend a stale quota hint on the fallback even when no block was recorded", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(model, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		const recovery = new TurnRecovery(host);
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
		const cooldown = vi.spyOn(recovery, "noteRetryFallbackCooldown").mockImplementation(() => {});
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			const retried = await recovery.handleRetryableError(failed);
			expect(retried).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			expect(events.find(event => event.type === "auto_retry_start")?.delayMs ?? Infinity).toBeLessThan(60_000);
		} finally {
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("still attributes a same-provider quota error to the current provider", async () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });
		try {
			const failed: AssistantMessage = {
				...makeMessage([], model),
				errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
			};
			expect(await recovery.recordUsageLimitOutcome(failed)).toBe(true);
			expect(mark).toHaveBeenCalledWith("anthropic", "test-session", {
				retryAfterMs: expect.any(Number),
				providerTimed: true,
				baseUrl: model.baseUrl,
				modelId: model.id,
				signal: expect.any(AbortSignal),
			});
		} finally {
			mark.mockRestore();
		}
	});

	it("ignores old-provider quota policy when the model changes during marking", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(codex, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		let active = codex;
		const current = vi.spyOn(host, "model").mockImplementation(() => active);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<{ switched: boolean }>();
		const mark = vi.spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
			entered.resolve();
			return release.promise;
		});
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockResolvedValue({ restored: false });
		const recovery = new TurnRecovery(host);
		const cooldown = vi.spyOn(recovery, "noteRetryFallbackCooldown").mockImplementation(() => {});
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			const recording = recovery.recordUsageLimitOutcome(failed);
			await entered.promise;
			active = model;
			release.resolve({ switched: false });
			await recording;
			expect(mark).toHaveBeenCalledWith("openai-codex", "test-session", expect.any(Object));
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			expect(redeem).not.toHaveBeenCalled();
			expect(cooldown).not.toHaveBeenCalled();
			expect(events.find(event => event.type === "auto_retry_start")?.delayMs ?? Infinity).toBeLessThan(60_000);
		} finally {
			current.mockRestore();
			mark.mockRestore();
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("does not treat an old reset as current credential recovery after an awaited switch", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const host = createHost(codex, modelRegistry, {
			fallbackChains: { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] },
		});
		let active = codex;
		const current = vi.spyOn(host, "model").mockImplementation(() => active);
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<{ restored: boolean }>();
		const redeem = vi.spyOn(host, "maybeAutoRedeemReset").mockImplementation(async () => {
			entered.resolve();
			return release.promise;
		});
		const recovery = new TurnRecovery(host);
		const cooldown = vi.spyOn(recovery, "noteRetryFallbackCooldown").mockImplementation(() => {});
		const events: { type: string; delayMs?: number }[] = [];
		host.emitSessionEvent = async event => {
			events.push(
				event.type === "auto_retry_start" ? { type: event.type, delayMs: event.delayMs } : { type: event.type },
			);
		};
		try {
			const failed: AssistantMessage = {
				...makeMessage([], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			await recovery.recordUsageLimitOutcome(failed);
			const retrying = recovery.handleRetryableError(failed);
			await entered.promise;
			active = model;
			release.resolve({ restored: true });
			expect(await retrying).toBe(true);
			expect(cooldown).not.toHaveBeenCalled();
			const delay = events.find(event => event.type === "auto_retry_start")?.delayMs;
			expect(delay).toBeGreaterThan(0);
			expect(delay ?? Infinity).toBeLessThan(60_000);
		} finally {
			current.mockRestore();
			mark.mockRestore();
			redeem.mockRestore();
			cooldown.mockRestore();
		}
	});

	it("does not replay visible output or block the healthy provider for an old quota error", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!codex) throw new Error("Expected bundled openai-codex model");
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		try {
			const failed: AssistantMessage = {
				...makeMessage([{ type: "text", text: "Already shown to the user" }], codex),
				errorMessage: "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.",
			};
			stampIssuedProvider(failed, codex.provider);
			expect(recovery.isRetryableError(failed)).toBe(false);
			await recovery.recordUsageLimitOutcome(failed);
			expect(mark).not.toHaveBeenCalled();
		} finally {
			mark.mockRestore();
		}
	});

	it("allows replay-safe hard fallback and excludes committed text with a configured chain", () => {
		const fallbackChains = {
			[`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"],
		};
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		// Thinking-only output is replay-safe: nothing visible reached the user.
		const message = makeMessage([{ type: "thinking", thinking: "safe reasoning before failing" }], model);
		const visible = makeMessage([{ type: "text", text: "Already shown" }], model);
		expect(recovery.isHardErrorFallbackEligible(visible)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(true);
	});

	it("retries partial text while its buffered output remains uncommitted", () => {
		const fallbackChains = {
			[`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"],
		};
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, { fallbackChains, textOutputCommitted: false }),
		);
		const message = makeMessage([{ type: "text", text: "Buffered partial answer" }], model);
		expect(recovery.isRetryableError(message)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(true);
	});

	it("excludes a Fireworks Fast failed turn with partial visible text from Fast→base fallback", () => {
		const fastModel = getBundledModel("fireworks", "kimi-k3-fast");
		if (!fastModel) throw new Error("Expected bundled model kimi-k3-fast");
		const recovery = new TurnRecovery(createHost(fastModel, modelRegistry));
		const message = makeMessage([{ type: "text", text: "partial visible output" }], fastModel);
		expect(recovery.isFireworksFastFallbackEligible(message)).toBe(false);
	});

	it("keeps a Fireworks Fast empty/whitespace failed turn eligible for Fast→base fallback", () => {
		const fastModel = getBundledModel("fireworks", "kimi-k3-fast");
		if (!fastModel) throw new Error("Expected bundled model kimi-k3-fast");
		const recovery = new TurnRecovery(createHost(fastModel, modelRegistry));
		expect(recovery.isFireworksFastFallbackEligible(makeMessage([], fastModel))).toBe(true);
		expect(recovery.isFireworksFastFallbackEligible(makeMessage([{ type: "text", text: "   \n" }], fastModel))).toBe(
			true,
		);
	});

	it("bars usage-backed payload-shaped overflows from the hard-error fallback chain", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		const message = {
			...makeMessage([], model),
			errorMessage: "request_too_large: image count exceeds the limit of 20",
			usage: { ...USAGE, input: (model.contextWindow ?? 0) + 1_000 },
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		expect(AIError.isPayloadRejection(message)).toBe(true);
		expect(AIError.isUsageBackedContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("keeps text-ambiguous media-budget 413s eligible for the configured chain", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		const message = {
			...makeMessage([], model),
			errorMessage: "request_too_large: image count exceeds the limit of 20",
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		expect(AIError.isContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(true);
	});

	it("keeps token-context overflows the live context exhibits barred from the configured chain", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains, contextFits: false }));
		const message = {
			...makeMessage([], model),
			errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		expect(AIError.isContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(AIError.isPayloadRejection(message)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("walks the configured chain when overflow wording contradicts a context that fits", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		// oMLX memory-guard rejection of a ~10k-token prompt: the wording matches overflow text.
		const message = {
			...makeMessage([], model),
			errorMessage:
				"oMLX prefill memory guard rejected this prompt: Prefill context too large for available memory (pre-chunk guard at 0 tokens, kv_len=10620): predicted peak would exceed prefill safety cap 105.1GB. Free system memory, or reduce context length.",
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		expect(AIError.isContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(true);
		const unknownWindow = { ...model, contextWindow: 0 };
		const unknownWindowRecovery = new TurnRecovery(createHost(unknownWindow, modelRegistry, { fallbackChains }));
		expect(unknownWindowRecovery.isHardErrorFallbackEligible({ ...message, model: unknownWindow.id })).toBe(false);
	});

	it("keeps a provider-flagged overflow without overflow wording on compaction", () => {
		const fallbackChains = { [`${model.provider}/${model.id}`]: ["openai/gpt-4o-mini"] };
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { fallbackChains }));
		// The provider attached the flag itself (Devin's large-history invalid_argument), so fit does not waive it.
		const message = {
			...makeMessage([], model),
			errorMessage: "invalid_argument: request rejected",
			errorId: AIError.create(AIError.Flag.ContextOverflow),
		} as AssistantMessage;
		expect(AIError.isContextOverflow(message, model.contextWindow ?? 0)).toBe(true);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("treats a thinking-only partial turn as still retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "thinking", thinking: "Let me reason about this step by step." }], model);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("treats a whitespace-only text partial as still retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "   \n\n  " }], model);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("keeps the tool-call case replay-unsafe (no regression)", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("keeps side-effecting output replay-unsafe while text is uncommitted", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry, { textOutputCommitted: false }));
		const message = makeMessage(
			[
				{ type: "text", text: "Buffered partial answer" },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
		expect(recovery.isHardErrorFallbackEligible(message)).toBe(false);
	});

	it("keeps an empty-content error retriable (baseline)", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([], model);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("treats a mix of thinking and text as replay-unsafe (text wins)", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[
				{ type: "thinking", thinking: "Reasoning before the visible answer." },
				{ type: "text", text: "The answer is 42." },
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("treats thinking plus whitespace-only text as replay-safe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[
				{ type: "thinking", thinking: "Long reasoning." },
				{ type: "text", text: "  " },
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("does not retry malformed calls after visible text", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "Already shown" }], model);
		message.errorId = AIError.create(AIError.Flag.MalformedFunctionCall);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("retries malformed calls with replay-safe output", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "thinking", thinking: "Unshown reasoning" }], model);
		message.errorId = AIError.create(AIError.Flag.MalformedFunctionCall);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("treats generated images as replay-unsafe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }], model);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("treats Anthropic server tools as replay-unsafe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage(
			[
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "status" } },
				},
			],
			model,
		);
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("keeps replay-safe classifier refusals retriable", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const thinking = makeMessage([{ type: "thinking", thinking: "reasoning before refusal" }], model);
		thinking.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(thinking)).toBe(true);

		const whitespace = makeMessage([{ type: "text", text: "   \n\n  " }], model);
		whitespace.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(whitespace)).toBe(true);

		const empty = makeMessage([], model);
		empty.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(empty)).toBe(true);
	});

	it("does not retry a classifier refusal after visible text", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = makeMessage([{ type: "text", text: "Visible refusal output" }], model);
		message.stopDetails = { type: "refusal" };
		expect(recovery.isRetryableError(message)).toBe(false);
	});

	it("keeps pre-stream provider diagnostics replay-safe", () => {
		const recovery = new TurnRecovery(createHost(model, modelRegistry));
		const message = createProviderErrorMessage(model, new Error("fetch failed"));
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	// Anthropic's request classifier can refuse AFTER the model streamed a tool
	// call. Production shape (omp.2026-08-07 log): `stopDetails.type === "refusal"`,
	// `errorId: 0` (no AIError flag, so `AIError.retriable` cannot rescue it), and
	// the agent loop appends a synthetic `executed: false` result AFTER the refused
	// assistant message, so state ends with `lastRole: "toolResult"`.
	describe("classifier refusal with emitted tool calls", () => {
		function makeRefusal(content: AssistantMessage["content"]): AssistantMessage {
			const message = makeMessage(content, model);
			message.errorMessage =
				"Refusal (cyber): This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.";
			message.stopDetails = { type: "refusal" };
			message.errorId = 0;
			return message;
		}

		function toolCall(id: string): AssistantMessage["content"][number] {
			return { type: "toolCall", id, name: "read", arguments: { path: "https://developer.android.com/reference" } };
		}

		function syntheticResult(toolCallId: string): ToolResultMessage<SyntheticToolResultDetails> {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: "Tool call was not executed." }],
				isError: true,
				details: { __synthetic: true, source: "assistant_stop_error", executed: false },
				timestamp: Date.now(),
			};
		}

		function realResult(toolCallId: string): ToolResultMessage {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: "# Android reference" }],
				isError: false,
				timestamp: Date.now(),
			};
		}

		function recoveryFor(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		it("retries a refusal whose only tool call provably never executed", () => {
			const message = makeRefusal([toolCall("call-1")]);
			expect(message.errorId).toBe(0);
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});

		it("does not retry a refusal whose tool call produced a real result", () => {
			const message = makeRefusal([toolCall("call-1")]);
			expect(recoveryFor(message, [realResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal when only some tool calls went unexecuted", () => {
			const message = makeRefusal([toolCall("call-1"), toolCall("call-2")]);
			const recovery = recoveryFor(message, [realResult("call-1"), syntheticResult("call-2")]);
			expect(recovery.isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal that also committed visible text", () => {
			const message = makeRefusal([{ type: "text", text: "Let me fetch that page." }, toolCall("call-1")]);
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal whose tool call has no result at all", () => {
			const message = makeRefusal([toolCall("call-1")]);
			expect(recoveryFor(message, []).isRetryableError(message)).toBe(false);
		});

		it("does not retry a refusal when one call is synthetic-paired and another has no result", () => {
			// Reachable in practice: the agent loop skips Cursor server-resolved calls
			// when pairing synthetic results, so a turn can carry one accounted-for
			// call beside one it never paired. Accounting for only some of them is
			// not proof that none ran.
			const message = makeRefusal([toolCall("call-1"), toolCall("call-2")]);
			const recovery = recoveryFor(message, [syntheticResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
		});

		it("keeps a refusal with no tool calls retriable (baseline)", () => {
			const message = makeRefusal([{ type: "thinking", thinking: "reasoning before refusal" }]);
			expect(recoveryFor(message, []).isRetryableError(message)).toBe(true);
		});

		it("retries a malformed function call whose tool call provably never executed", () => {
			const message = makeMessage([toolCall("call-1")], model);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});

		it("does not retry a malformed function call whose tool call produced a real result", () => {
			const message = makeMessage([toolCall("call-1")], model);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			expect(recoveryFor(message, [realResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry a malformed function call that also committed visible text", () => {
			const message = makeMessage([{ type: "text", text: "Let me fetch that page." }, toolCall("call-1")], model);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("retries a transport error with a provably unexecuted tool call", () => {
			const message = makeMessage([toolCall("call-1")], model);
			expect(recoveryFor(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});
	});

	// A provider transport error (e.g. `The socket connection was closed
	// unexpectedly` after the model emitted a complete tool call) ends the turn
	// with `stopReason: "error"`; the agent loop pairs every emitted-but-unrun
	// call with a synthetic `executed: false` result. With positive proof that
	// none of them ran, the turn is replay-safe the same way a post-call
	// classifier refusal is, so the configured retry/fallback policy gets its
	// chance instead of surfacing the socket error as terminal.
	describe.each([
		[
			"socket close",
			"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		],
		[
			"Codex body-read error",
			"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body",
		],
	])("%s with emitted tool calls", (_label, errorMessage) => {
		function transportError(content: AssistantMessage["content"]): AssistantMessage {
			const message = makeMessage(content, model);
			message.errorMessage = errorMessage;
			return message;
		}

		function toolCall(id: string): AssistantMessage["content"][number] {
			return { type: "toolCall", id, name: "bash", arguments: { command: "ssh host" } };
		}

		function syntheticResult(toolCallId: string): ToolResultMessage<SyntheticToolResultDetails> {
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

		function realResult(toolCallId: string): ToolResultMessage {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			};
		}

		function recoveryForTransport(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		it("retries when the only tool call provably never executed", () => {
			const message = transportError([toolCall("call-1")]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(true);
		});

		it("does not retry when the tool call produced a real result", () => {
			const message = transportError([toolCall("call-1")]);
			const recovery = recoveryForTransport(message, [realResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not retry when a synthetic result is followed by a real result for the same call", () => {
			const message = transportError([toolCall("call-1")]);
			const recovery = recoveryForTransport(message, [syntheticResult("call-1"), realResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not retry when only some tool calls went unexecuted", () => {
			const message = transportError([toolCall("call-1"), toolCall("call-2")]);
			const recovery = recoveryForTransport(message, [realResult("call-1"), syntheticResult("call-2")]);
			expect(recovery.isRetryableError(message)).toBe(false);
		});

		it("does not retry when the turn also committed visible text", () => {
			const message = transportError([{ type: "text", text: "Connecting..." }, toolCall("call-1")]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry when the tool call has no result at all", () => {
			const message = transportError([toolCall("call-1")]);
			expect(recoveryForTransport(message, []).isRetryableError(message)).toBe(false);
		});

		it("does not retry when one call is synthetic-paired and another has no result", () => {
			const message = transportError([toolCall("call-1"), toolCall("call-2")]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry generated images beside a provably unexecuted call", () => {
			const message = transportError([
				{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
				toolCall("call-1"),
			]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});

		it("does not retry Anthropic server tools beside a provably unexecuted call", () => {
			const message = transportError([
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "status" } },
				},
				toolCall("call-1"),
			]);
			expect(recoveryForTransport(message, [syntheticResult("call-1")]).isRetryableError(message)).toBe(false);
		});
	});

	describe("HTTP/2 stream reset after resolved tool calls", () => {
		const nghttp2Internal = "Stream closed with error code NGHTTP2_INTERNAL_ERROR";
		const nghttp2Refused = "Stream closed with error code NGHTTP2_REFUSED_STREAM";
		const stallMessage = "Provider stream stalled while waiting for the next event";

		function cursorMessage(content: AssistantMessage["content"], errorMessage: string): AssistantMessage {
			const message = makeMessage(content, model);
			message.provider = "cursor";
			message.errorMessage = errorMessage;
			return message;
		}

		function execToolCall(id: string, marked = false): AssistantMessage["content"][number] {
			const block: AssistantMessage["content"][number] = {
				type: "toolCall",
				id,
				name: "bash",
				arguments: { command: "pwd" },
			};
			if (marked) (block as { [kCursorExecResolved]?: true })[kCursorExecResolved] = true;
			return block;
		}

		function mcpToolCall(id: string): AssistantMessage["content"][number] {
			return {
				type: "toolCall",
				id,
				name: "mcp__databricks_production_execute_sql",
				arguments: { query: "SELECT 1" },
			};
		}

		function realResult(toolCallId: string, toolName = "bash"): ToolResultMessage {
			return {
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text: "/workspace" }],
				isError: false,
				timestamp: Date.now(),
			};
		}

		function recoveryForReset(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		function pythonResetMessage(content: AssistantMessage["content"], errorMessage: string): AssistantMessage {
			return {
				...makeMessage(content, model),
				api: "openai-codex-responses",
				provider: "openai-codex",
				errorId: 0,
				errorMessage,
			};
		}

		describe.each([
			[
				"Python HTTP/2 reset",
				"Codex error event: <StreamReset stream_id:1283, error_code:2, remote_reset:True> (code=api_error)",
			],
			[
				"Python HTTP/1.1 chunked body",
				"Codex error event: peer closed connection without sending complete message body (incomplete chunked read) (code=api_error)",
			],
		])("%s recovery", (_label, errorMessage) => {
			it("preserves the replay veto with committed text", () => {
				const message = pythonResetMessage([{ type: "text", text: "Partial answer." }], errorMessage);
				const recovery = recoveryForReset(message, []);
				expect(recovery.isRetryableError(message)).toBe(false);
				expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
			});

			it("continues completed tools through preserved-turn recovery", () => {
				const message = pythonResetMessage([execToolCall("call-1")], errorMessage);
				const recovery = recoveryForReset(message, [realResult("call-1")]);
				expect(recovery.isRetryableError(message)).toBe(false);
				expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
			});

			it("keeps an unresolved tool outside recovery", () => {
				const message = pythonResetMessage([execToolCall("call-1")], errorMessage);
				const recovery = recoveryForReset(message, []);
				expect(recovery.isRetryableError(message)).toBe(false);
				expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
			});
		});

		it("continues a Cursor NGHTTP2_INTERNAL_ERROR after a marked exec result", () => {
			const message = cursorMessage([execToolCall("call-1", true)], nghttp2Internal);
			const recovery = recoveryForReset(message, [realResult("call-1")]);
			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("continues a Cursor NGHTTP2_REFUSED_STREAM after a marked exec result", () => {
			const message = cursorMessage([execToolCall("call-1", true)], nghttp2Refused);
			expect(recoveryForReset(message, [realResult("call-1")]).classifyResolvedInterruptedToolTurn(message)).toBe(
				"stream-stall",
			);
		});

		it.each([
			"Request was aborted",
			"Request was aborted.",
			"The operation was aborted",
			"The operation was aborted.",
		])("resumes a generic %s abort after resolved tool calls", errorMessage => {
			const message = cursorMessage([execToolCall("call-1")], errorMessage);
			expect(recoveryForReset(message, [realResult("call-1")]).classifyResolvedInterruptedToolTurn(message)).toBe(
				"reasonless-abort",
			);
		});

		it("continues a Cursor HTTP/2 reset after an unmarked MCP result", () => {
			const message = cursorMessage([mcpToolCall("mcp-1")], nghttp2Internal);
			const recovery = recoveryForReset(message, [realResult("mcp-1", "mcp__databricks_production_execute_sql")]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("continues a Cursor idle stall after an unmarked MCP call", () => {
			const message = cursorMessage([mcpToolCall("mcp-1")], stallMessage);
			const recovery = recoveryForReset(message, [realResult("mcp-1", "mcp__databricks_production_execute_sql")]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("does not continue an HTTP/2 reset whose tool call has no result", () => {
			const message = cursorMessage([execToolCall("call-1", true)], nghttp2Internal);
			expect(recoveryForReset(message, []).classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not continue an HTTP/2 CANCEL reset", () => {
			const message = cursorMessage([execToolCall("call-1", true)], "Stream closed with error code NGHTTP2_CANCEL");
			expect(
				recoveryForReset(message, [realResult("call-1")]).classifyResolvedInterruptedToolTurn(message),
			).toBeUndefined();
		});

		it("matches a Connect-wrapped NGHTTP2 close", () => {
			const message = cursorMessage(
				[mcpToolCall("mcp-1")],
				"Connect error failed_precondition: Error: Stream closed with error code NGHTTP2_INTERNAL_ERROR",
			);
			expect(
				recoveryForReset(message, [
					realResult("mcp-1", "mcp__databricks_production_execute_sql"),
				]).classifyResolvedInterruptedToolTurn(message),
			).toBe("stream-stall");
		});
	});

	describe("premature stream close after resolved tool calls", () => {
		const completionsClose = "OpenAI completions stream closed before a finish_reason was received";
		const responsesClose = "OpenAI responses stream closed before a terminal response event was received";
		const codexClose = "Codex stream ended before terminal completion event";
		const cursorClose = "Cursor stream ended before turnEnded";

		function gatewayMessage(content: AssistantMessage["content"], errorMessage: string): AssistantMessage {
			const message = makeMessage(content, model);
			message.provider = "opencode-go";
			message.errorMessage = errorMessage;
			// Production persists the Transient flag that ProviderResponseError(kind:
			// "incomplete-stream") attaches; the bare message text classifies as 0.
			message.errorId = AIError.create(AIError.Flag.Transient);
			return message;
		}

		function recoveryForClose(message: AssistantMessage, tail: readonly AgentMessage[]): TurnRecovery {
			return new TurnRecovery(createHost(model, modelRegistry, { messages: [message as AgentMessage, ...tail] }));
		}

		it.each([
			["completions", completionsClose],
			["responses", responsesClose],
			["Codex responses", codexClose],
			["Cursor", cursorClose],
		])("continues a premature %s close after a resolved tool call", (_provider, errorMessage) => {
			const message = gatewayMessage(
				[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }],
				errorMessage,
			);
			const recovery = recoveryForClose(message, [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "Tool call was not executed." }],
					isError: true,
					details: { __synthetic: true, source: "assistant_stop_error", executed: false },
					timestamp: Date.now(),
				},
			]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBe("stream-stall");
		});

		it("does not continue a premature close whose tool call has no result", () => {
			const message = gatewayMessage(
				[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }],
				completionsClose,
			);
			expect(recoveryForClose(message, []).classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});

		it("does not continue an unrelated provider error", () => {
			const message = gatewayMessage(
				[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }],
				"Provider returned 500 boom",
			);
			const recovery = recoveryForClose(message, [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "/workspace" }],
					isError: false,
					timestamp: Date.now(),
				},
			]);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
		});
	});

	it("maps an ephemeral fallback hop to the default chain instead of a shared later-listed role", () => {
		const vision = getBundledModel("openai", "gpt-4o-mini");
		if (!vision) throw new Error("Expected bundled model gpt-4o-mini");
		const selector = `${model.provider}/${model.id}`;
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, {
				lastModelChangeRole: "fallback",
				modelRoles: {
					default: selector,
					vision: selector,
				},
				fallbackChains: {
					vision: [`${vision.provider}/${vision.id}`],
					default: [`${vision.provider}/${vision.id}`],
				},
			}),
		);
		expect(recovery.resolveRetryFallbackRole(selector, model)).toBe("default");
	});

	it("uses the live vision role when that role shares a model with default", () => {
		const visionFallback = getBundledModel("openai", "gpt-4o-mini");
		if (!visionFallback) throw new Error("Expected bundled model gpt-4o-mini");
		const selector = `${model.provider}/${model.id}`;
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, {
				lastModelChangeRole: "vision",
				modelRoles: {
					default: selector,
					vision: selector,
				},
				fallbackChains: {
					vision: [`${visionFallback.provider}/${visionFallback.id}`],
					default: [`${visionFallback.provider}/${visionFallback.id}`],
				},
			}),
		);
		expect(recovery.resolveRetryFallbackRole(selector, model)).toBe("vision");
	});

	it("ignores a recorded role whose assignment no longer matches the active model", () => {
		const vision = getBundledModel("openai", "gpt-4o-mini");
		if (!vision) throw new Error("Expected bundled model gpt-4o-mini");
		const selector = `${model.provider}/${model.id}`;
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, {
				lastModelChangeRole: "vision",
				modelRoles: {
					default: selector,
					vision: `${vision.provider}/${vision.id}`,
				},
				fallbackChains: {
					vision: [`${vision.provider}/${vision.id}`],
					default: [`${vision.provider}/${vision.id}`],
				},
			}),
		);
		expect(recovery.resolveRetryFallbackRole(selector, model)).toBe("default");
	});

	it("attaches the default chain to an ephemeral-hopped model that is not default's primary (#12421)", () => {
		const other = getBundledModel("openai", "gpt-4o-mini");
		if (!other) throw new Error("Expected bundled model gpt-4o-mini");
		const recovery = new TurnRecovery(
			createHost(other, modelRegistry, {
				lastModelChangeRole: "fallback",
				modelRoles: {
					default: `${model.provider}/${model.id}`,
				},
				fallbackChains: {
					default: [`${model.provider}/${model.id}`],
				},
			}),
		);
		// Resolving no chain let a wait past retry.maxDelayMs fail-fast with no
		// walk (#12421), for `/model`-chosen models and ephemeral hops alike. A
		// walk that produced the hop stays reachable first through
		// retryFallbackChainKeys' pinned `#activeRetryFallback.role`, so
		// attaching `default` here cannot displace the owning chain.
		expect(recovery.resolveRetryFallbackRole(`${other.provider}/${other.id}`, other)).toBe("default");
	});

	// Gemini reports MALFORMED_FUNCTION_CALL when the model transcribes the call
	// as text (`call:default_api:read{…}`). The text is committed, so the replay
	// retry refuses the turn; the session must still recover by keeping the turn
	// and continuing with a corrective reminder instead of pinning the error.
	describe("malformed function call without a structured tool call", () => {
		function malformedTextTurn(): AssistantMessage {
			const message = makeMessage(
				[
					{
						type: "text",
						text: "```call:default_api:read{i:Read call_frame.rs,path:src/call_frame.rs:215-320}```",
					},
				],
				model,
			);
			message.errorMessage = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
			return message;
		}

		function continuationHost(message: AssistantMessage) {
			const messages: AgentMessage[] = [message];
			const continues: string[] = [];
			const host = createHost(model, modelRegistry, { messages });
			host.agent = {
				state: { messages },
				appendMessage: (appended: AgentMessage) => messages.push(appended),
			} as never;
			host.scheduleAgentContinue = options => continues.push(options.source);
			return { host, messages, continues };
		}

		it("continues with a corrective developer message when replay is refused", () => {
			const message = malformedTextTurn();
			const { host, messages, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);

			expect(messages[0]).toBe(message);
			const reminder = messages[1];
			expect(reminder?.role).toBe("developer");
			if (reminder?.role !== "developer") throw new Error("expected developer reminder");
			const text =
				typeof reminder.content === "string"
					? reminder.content
					: reminder.content.map(part => (part.type === "text" ? part.text : "")).join("");
			expect(text).toContain("malformed");
			expect(text).toContain("Attempt #1/3");
			expect(continues).toEqual(["malformed-function-call-retry"]);
		});

		it("stops continuing past the per-prompt cap and resets on a new prompt", () => {
			const message = malformedTextTurn();
			const { host, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(false);
			expect(continues).toHaveLength(3);

			recovery.resetForNewPrompt();
			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(true);
		});

		it("ignores errors that are not malformed function calls", () => {
			const message = makeMessage([{ type: "text", text: "partial answer" }], model);
			message.errorMessage = "500 Internal Server Error";
			const { host, messages, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.handleMalformedFunctionCallStop(message)).toBe(false);
			expect(messages).toHaveLength(1);
			expect(continues).toEqual([]);
		});
	});

	// A stream that dies after text rendered cannot be replayed (duplicated
	// output) and has no tool calls for the preserved-turn continuation, so the
	// session used to stop on "Anthropic stream stalled while waiting for the
	// next event". It must keep the partial turn and continue after it.
	describe("mid-stream transport failure after committed text", () => {
		function stalledTextTurn(
			content: AssistantMessage["content"] = [{ type: "text", text: "Here is the first half of the answ" }],
			errorMessage = "Anthropic stream stalled while waiting for the next event",
		): AssistantMessage {
			const message = makeMessage(content, model);
			message.errorMessage = errorMessage;
			message.errorId = AIError.create(AIError.Flag.Transient);
			return message;
		}

		function continuationHost(message: AssistantMessage, textOutputCommitted = true) {
			const messages: AgentMessage[] = [message];
			const continues: string[] = [];
			const host = createHost(model, modelRegistry, { messages, textOutputCommitted });
			host.agent = {
				state: { messages },
				appendMessage: (appended: AgentMessage) => messages.push(appended),
			} as never;
			host.scheduleAgentContinue = options => continues.push(options.source);
			return { host, messages, continues };
		}

		it("keeps the partial turn and continues with a resume reminder", () => {
			const message = stalledTextTurn();
			const { host, messages, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.classifyResolvedInterruptedToolTurn(message)).toBeUndefined();
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);

			expect(messages[0]).toBe(message);
			const reminder = messages[1];
			if (reminder?.role !== "developer") throw new Error("expected developer reminder");
			const text =
				typeof reminder.content === "string"
					? reminder.content
					: reminder.content.map(part => (part.type === "text" ? part.text : "")).join("");
			expect(text).toContain("Continue exactly where it stopped");
			expect(text).toContain("Attempt #1/3");
			expect(continues).toEqual(["stream-stall-continue"]);
		});

		it("also resumes HTTP/2 resets, premature closes, and sockets closed mid-body", () => {
			for (const errorMessage of [
				"Stream closed with error code NGHTTP2_INTERNAL_ERROR",
				"OpenAI responses stream closed before a terminal response event was received",
				"The socket connection was closed unexpectedly before the response completed",
				// A gateway/proxy that cuts the upstream stream substitutes an in-band
				// `error` frame for the missing terminal event; the provider reports it
				// as the same envelope truncation a dropped connection produces.
				"Anthropic stream envelope error: error frame received before message_stop (type=server_error code=upstream_stream_truncated): [upstream stream truncated (no completion event; 0 text chars)]",
			]) {
				const message = stalledTextTurn(undefined, errorMessage);
				const { host, continues } = continuationHost(message);
				expect(new TurnRecovery(host).handleCommittedTextStreamStall(message)).toBe(true);
				expect(continues).toEqual(["stream-stall-continue"]);
			}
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
			const { host, continues } = continuationHost(message);
			expect(new TurnRecovery(host).handleCommittedTextStreamStall(message)).toBe(true);
			expect(continues).toEqual(["stream-stall-continue"]);
		});

		it("stops continuing past the per-prompt cap and resets on a new prompt", () => {
			const message = stalledTextTurn();
			const { host, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);

			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
			expect(continues).toHaveLength(3);

			recovery.resetForNewPrompt();
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
		});

		it("continues a Codex turn the native lane dropped over omp's steer after committed text", () => {
			// The steer rejection drops the response mid-stream like a transport
			// failure; committed text vetoes the replay retry, so without a
			// continuation the session stopped on a pinned "Request failed".
			const codex = getBundledModel("openai-codex", "gpt-6-astra");
			if (!codex) throw new Error("Expected bundled Codex model");
			const message = makeMessage(
				[{ type: "text", text: "RoboOMP's attribution is already in. I'll squash" }],
				codex,
			);
			message.errorMessage =
				"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)";
			const messages: AgentMessage[] = [message];
			const continues: string[] = [];
			const host = createHost(codex, modelRegistry, { messages, textOutputCommitted: true });
			host.agent = {
				state: { messages },
				appendMessage: (appended: AgentMessage) => messages.push(appended),
			} as never;
			host.scheduleAgentContinue = options => continues.push(options.source);
			const recovery = new TurnRecovery(host);

			expect(recovery.isRetryableError(message)).toBe(false);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(true);
			expect(messages[0]).toBe(message);
			expect(continues).toEqual(["stream-stall-continue"]);
		});

		it("leaves uncommitted text, tool turns, other errors, and disabled retry to the error path", () => {
			const cases: Array<[AssistantMessage, boolean]> = [
				[stalledTextTurn(), false],
				[
					stalledTextTurn([
						{ type: "text", text: "Reading it now" },
						{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
					]),
					true,
				],
				[stalledTextTurn([{ type: "thinking", thinking: "Unshown reasoning" }]), true],
				[stalledTextTurn(undefined, "500 Internal Server Error"), true],
			];
			for (const [message, committed] of cases) {
				const { host, messages, continues } = continuationHost(message, committed);
				expect(new TurnRecovery(host).handleCommittedTextStreamStall(message)).toBe(false);
				expect(messages).toHaveLength(1);
				expect(continues).toEqual([]);
			}

			const message = stalledTextTurn();
			const { host, continues } = continuationHost(message);
			const recovery = new TurnRecovery(host);
			recovery.setAutoRetryEnabled(false);
			expect(recovery.handleCommittedTextStreamStall(message)).toBe(false);
			expect(continues).toEqual([]);
		});
	});

	describe("suppression recovery session scoping", () => {
		it("threads a session override through to the registry recovery check", async () => {
			const host = createHost(model, modelRegistry);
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
	describe("reasonless abort carrying only a fallback boundary", () => {
		// A mid-turn server-side fallback persists a `fallback` boundary block
		// before the fallback model emits anything. An abort right there leaves
		// `[fallback]`: bookkeeping, no output, so the turn is as replay-safe to
		// retry as an empty one.
		function abortedTurn(content: AssistantMessage["content"]): AssistantMessage {
			const message = makeMessage(content, model);
			message.stopReason = "aborted";
			message.errorMessage = "Request was aborted";
			return message;
		}

		it("retries a boundary-only abort and still settles one carrying output", () => {
			const boundary = abortedTurn([
				{ type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } },
			]);
			expect(new TurnRecovery(createHost(model, modelRegistry)).isRetryableReasonlessAbort(boundary)).toBe(true);

			const withOutput = abortedTurn([
				{ type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } },
				{ type: "text", text: "Partial answer" },
			]);
			expect(new TurnRecovery(createHost(model, modelRegistry)).isRetryableReasonlessAbort(withOutput)).toBe(false);
		});
	});

	it("does not inherit the main session's active fallback role for an explicitly unpinned owner (#15101)", () => {
		const selector = `${model.provider}/${model.id}`;
		const recovery = new TurnRecovery(
			createHost(model, modelRegistry, {
				fallbackChains: { default: ["openai/gpt-4o"], advisor: ["openai/gpt-4o-mini"] },
				modelRoles: { advisor: selector },
			}),
			{ initialRetryFallback: { role: "default", originalSelector: selector, originalThinkingLevel: undefined } },
		);
		expect(recovery.retryFallbackChainKeys(selector, model, { pinnedRole: undefined, roleHint: "advisor" })).toEqual([
			"advisor",
		]);
		expect(recovery.retryFallbackChainKeys(selector, model, { roleHint: "advisor" })).toEqual(["default", "advisor"]);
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
		const host = createHost(model, modelRegistry);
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

	it("forwards an ownership predicate to the stale prompt rebuild during cancellation rollback", async () => {
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!fallback) throw new Error("Expected bundled fallback model");
		let activeModel = model;
		const fallbackApplied = Promise.withResolvers<void>();
		const releaseSync = Promise.withResolvers<void>();
		const commitIfReceived = { value: false };
		const host = createHost(model, modelRegistry);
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
});
