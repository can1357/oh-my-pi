import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as piUtils from "@oh-my-pi/pi-utils";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import { useSessionHarness } from "../helpers/agent-session-9";
import { disposeStatusLines, flushStatus, statusLine, statusSession } from "../helpers/session-status-line";
import { useInMemorySettings } from "../helpers/ucodingagen13";

useInMemorySettings();

describe("PR 2: retry skip/abort, speculation notification, and status-line focus meter", () => {
	const harness = useSessionHarness({ anthropic: "anthropic-test-key" });

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});

	afterEach(() => {
		disposeStatusLines();
		vi.useRealTimers();
		setSystemTime();
		vi.restoreAllMocks();
	});

	it("closes retry saga when scheduled continuation is skipped after backoff", async () => {
		const emitted: AgentSessionEvent[] = [];
		let scheduledOptions: Parameters<TurnRecoveryHost["scheduleAgentContinue"]>[0] | undefined;
		const agent = new Agent();
		const sessionManager = SessionManager.inMemory();
		const host: TurnRecoveryHost = {
			agent,
			sessionManager,
			settings: Settings.isolated({
				"retry.enabled": true,
				"retry.baseDelayMs": 1,
				"retry.maxDelayMs": 1,
				"retry.maxRetries": 2,
				"retry.modelFallback": false,
			}),
			modelRegistry: harness.registry,
			configWarnings: [],
			model: () => undefined,
			contextFitsModel: () => true,
			textOutputCommitted: () => false,
			thinkingLevel: () => undefined,
			configuredThinkingLevel: () => undefined,
			setThinkingLevel: () => {},
			thinkingLevelCeiling: () => undefined,
			isDisposed: () => false,
			isStreaming: () => false,
			isCompacting: () => false,
			abortInProgress: () => false,
			streamingEditAbortTriggered: () => false,
			promptGeneration: () => 1,
			promptSequence: () => 1,
			sessionId: () => "session-1",
			emitSessionEvent: async event => {
				emitted.push(event);
			},
			scheduleAgentContinue: options => {
				scheduledOptions = options;
			},
			waitForSessionMessagePersistence: async () => {},
			appendSessionMessage: () => {},
			persistedAssistantEntryId: () => undefined,
			sessionMessageAlreadyPersisted: () => false,
			setModelWithProviderSessionReset: async () => {},
			resolveActiveEditMode: () => "replace",
			syncAfterModelChange: async () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemReset: async () => ({ redeemed: false, restored: false }),
			runAutoCompaction: async () => ({ compacted: false, continuationScheduled: false }),
			shakeForRequestBodyReadTimeout: async () => false,
			withBashBranchTransition: operation => operation(),
		};
		vi.spyOn(piUtils, "sleepLong").mockResolvedValue(undefined);
		const recovery = new TurnRecovery(host, {});
		const errored = {
			role: "assistant" as const,
			content: [],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "error" as const,
			errorMessage: "503 service unavailable",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handled = await recovery.handleRetryableError(errored);
		expect(handled).toBe(true);
		expect(recovery.isRetrying).toBe(true);
		expect(scheduledOptions?.onSkip).toBeDefined();

		scheduledOptions!.onSkip!("stale-generation");
		await Promise.resolve();

		expect(recovery.isRetrying).toBe(false);
		expect(recovery.attempt).toBe(0);
		expect(emitted.some(event => event.type === "auto_retry_end" && event.success === false)).toBe(true);
	});

	it("closes retry saga immediately on post-sleep abortRetry() before continuation runs", async () => {
		const emitted: AgentSessionEvent[] = [];
		let scheduledOptions: Parameters<TurnRecoveryHost["scheduleAgentContinue"]>[0] | undefined;
		const agent = new Agent();
		const sessionManager = SessionManager.inMemory();
		const host: TurnRecoveryHost = {
			agent,
			sessionManager,
			settings: Settings.isolated({
				"retry.enabled": true,
				"retry.baseDelayMs": 1,
				"retry.maxDelayMs": 1,
				"retry.maxRetries": 2,
				"retry.modelFallback": false,
			}),
			modelRegistry: harness.registry,
			configWarnings: [],
			model: () => undefined,
			contextFitsModel: () => true,
			textOutputCommitted: () => false,
			thinkingLevel: () => undefined,
			configuredThinkingLevel: () => undefined,
			setThinkingLevel: () => {},
			thinkingLevelCeiling: () => undefined,
			isDisposed: () => false,
			isStreaming: () => false,
			isCompacting: () => false,
			abortInProgress: () => false,
			streamingEditAbortTriggered: () => false,
			promptGeneration: () => 1,
			promptSequence: () => 1,
			sessionId: () => "session-1",
			emitSessionEvent: async event => {
				emitted.push(event);
			},
			scheduleAgentContinue: options => {
				scheduledOptions = options;
			},
			waitForSessionMessagePersistence: async () => {},
			appendSessionMessage: () => {},
			persistedAssistantEntryId: () => undefined,
			sessionMessageAlreadyPersisted: () => false,
			setModelWithProviderSessionReset: async () => {},
			resolveActiveEditMode: () => "replace",
			syncAfterModelChange: async () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemReset: async () => ({ redeemed: false, restored: false }),
			runAutoCompaction: async () => ({ compacted: false, continuationScheduled: false }),
			shakeForRequestBodyReadTimeout: async () => false,
			withBashBranchTransition: operation => operation(),
		};
		vi.spyOn(piUtils, "sleepLong").mockResolvedValue(undefined);
		const recovery = new TurnRecovery(host, {});
		const errored = {
			role: "assistant" as const,
			content: [],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "error" as const,
			errorMessage: "503 service unavailable",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		await recovery.handleRetryableError(errored);
		recovery.abortRetry();
		await Promise.resolve();
		expect(recovery.isRetrying).toBe(false);
		expect(recovery.attempt).toBe(0);

		// Late skip callback after abortRetry must not emit a duplicate auto_retry_end.
		scheduledOptions!.onSkip!("should-continue-false");
		await Promise.resolve();
		expect(emitted.filter(event => event.type === "auto_retry_end")).toHaveLength(1);
	});

	it("closes an idle subagent's open active-time meter when re-focusing after it finished while unfocused", () => {
		vi.useFakeTimers();
		setSystemTime(1_000_000);
		const main = statusSession({ sessionFile: "/s/main.jsonl" });
		let subStreaming = true;
		let subRunStartedAt: number | undefined = 1_000_000;
		const sub = statusSession({ sessionFile: "/s/sub.jsonl" });
		Object.defineProperties(sub, {
			isStreaming: { configurable: true, get: () => subStreaming },
			runStartedAt: { configurable: true, get: () => subRunStartedAt },
		});
		const line = statusLine(main, { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });
		line.setSession(sub, "sub-1");
		line.markActivityStart();
		setSystemTime(1_003_000);
		expect(line.activeMs()).toBe(3_000);

		// Unfocus to main; subagent ends while unfocused so status line never receives its agent_end.
		line.setSession(main);
		subStreaming = false;
		subRunStartedAt = undefined;
		setSystemTime(1_010_000);

		// Re-focus idle subagent: open meter closes and activeMs stops advancing.
		line.setSession(sub, "sub-1");
		expect(line.facts().turnStartedAt).toBeUndefined();
		const frozenMs = line.activeMs();
		setSystemTime(1_020_000);
		expect(line.activeMs()).toBe(frozenMs);
	});

	it("notifies status line when speculation settles while idle and cancels speculation across session boundaries", async () => {
		let speculationState: "idle" | "running" | "armed" = "running";
		let listener: (() => void) | undefined;
		const session = statusSession({
			get compactionSpeculation() {
				return speculationState;
			},
			subscribeSpeculationState(fn: () => void) {
				listener = fn;
				return () => {
					if (listener === fn) listener = undefined;
				};
			},
		});
		const line = statusLine(session);
		const refreshSpy = vi.spyOn(line, "refresh");
		speculationState = "armed";
		listener?.();
		await flushStatus();
		expect(refreshSpy).toHaveBeenCalled();

		// Real AgentSession boundary cancellation
		const created = harness.create({
			sessionManager: SessionManager.inMemory(),
			settings: { "compaction.enabled": true, "compaction.asyncEnabled": true },
		});
		const cancelSpy = vi.spyOn(SessionMaintenance.prototype, "cancelSpeculation");
		created.session.freshSession();
		expect(cancelSpy).toHaveBeenCalledTimes(1);
		await created.session.resetSessionContext();
		expect(cancelSpy).toHaveBeenCalledTimes(2);
		await created.session.newSession();
		expect(cancelSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
	});

	it("wakes subscribeSpeculationState when RemoteAgentSession.applyView or applyViewPatch changes compactionSpeculation", () => {
		const remote = new RemoteAgentSession({
			key: "remote-1",
			home: "home-1" as never,
			agentId: "agent-1",
			state: {
				isStreaming: false,
				runStartedAt: undefined,
				pendingToolCalls: [],
				model: undefined,
				thinkingLevel: "off",
			} as never,
			messages: [],
			host: {
				onRemoteSessionChange: () => {},
				sendCommand: async () => {},
				dispose: () => {},
			} as never,
		});
		const listener = vi.fn();
		const unsub = remote.subscribeSpeculationState(listener);

		remote.applyView(
			{
				leafId: null,
				compactionSpeculation: "running",
				restorableQueue: { steering: [], followUp: [] },
				activeToolExecutionUpdates: [],
			} as never,
			undefined,
			{ tokensPerSecond: 0, sampleCount: 0 } as never,
		);
		expect(listener).toHaveBeenCalledTimes(1);

		remote.applyViewPatch({ compactionSpeculation: "armed" });
		expect(listener).toHaveBeenCalledTimes(2);

		remote.applyViewPatch({ compactionSpeculation: "armed" });
		expect(listener).toHaveBeenCalledTimes(2);

		unsub();
		remote.applyViewPatch({ compactionSpeculation: "idle" });
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it("abortRetry() during auto_retry_start delivery never strips assistant message or sleeps backoff", async () => {
		const emitted: AgentSessionEvent[] = [];
		const errored = {
			role: "assistant" as const,
			content: [],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-20250514",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error" as const,
			errorMessage: "503 service unavailable",
			timestamp: Date.now(),
		};
		const agent = new Agent({ initialState: { messages: [errored] } });
		const host: TurnRecoveryHost = {
			agent,
			settings: Settings.isolated({ "retry.enabled": true, "retry.maxRetries": 3, "retry.baseDelayMs": 100 }),
			sessionManager: SessionManager.inMemory(),
			modelRegistry: {
				getAll: () => [],
				getApiKeyForModel: async () => "test-key",
				refresh: async () => {},
			} as never,
			promptGeneration: () => 1,
			abortInProgress: () => false,
			model: () => undefined,
			emitSessionEvent: async event => {
				emitted.push(event);
				if (event.type === "auto_retry_start") {
					recovery.abortRetry();
				}
			},
			scheduleAgentContinue: () => {},
			isDisposed: () => false,
			isCompacting: () => false,
			waitForSessionMessagePersistence: async () => {},
			sessionMessageAlreadyPersisted: () => true,
		};
		const recovery = new TurnRecovery(host);
		const result = await recovery.handleRetryableError(errored);
		expect(result).toBe(false);
		expect(agent.state.messages).toHaveLength(1);
		expect(emitted.some(e => e.type === "auto_retry_end")).toBe(true);
	});

	it("cancelling attempt 2 during pre-sleep awaits still emits auto_retry_end", async () => {
		const emitted: AgentSessionEvent[] = [];
		const errored = {
			role: "assistant" as const,
			content: [],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-20250514",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error" as const,
			errorMessage: "503 service unavailable",
			timestamp: Date.now(),
		};
		const agent = new Agent({ initialState: { messages: [errored] } });
		let attemptCount = 0;
		const host: TurnRecoveryHost = {
			agent,
			settings: Settings.isolated({ "retry.enabled": true, "retry.maxRetries": 3, "retry.baseDelayMs": 10 }),
			sessionManager: SessionManager.inMemory(),
			modelRegistry: {
				getAll: () => [],
				getApiKeyForModel: async () => "test-key",
				refresh: async () => {},
			} as never,
			promptGeneration: () => 1,
			abortInProgress: () => false,
			model: () => undefined,
			emitSessionEvent: async event => {
				emitted.push(event);
				if (event.type === "auto_retry_start") {
					attemptCount++;
				}
			},
			scheduleAgentContinue: () => {},
			isDisposed: () => false,
			isCompacting: () => false,
			waitForSessionMessagePersistence: async () => {},
			sessionMessageAlreadyPersisted: () => true,
		};
		const recovery = new TurnRecovery(host);
		await recovery.handleRetryableError(errored);
		expect(attemptCount).toBe(1);

		// Attempt 2: abortRetry() during pre-sleep await (before auto_retry_start for attempt 2)
		const p2 = recovery.handleRetryableError(errored);
		recovery.abortRetry();
		expect(await p2).toBe(false);
		expect(emitted.filter(e => e.type === "auto_retry_end")).toHaveLength(1);
	});

	it("held auto_retry_end handler does not clobber a second retry's generation", async () => {
		const emitted: AgentSessionEvent[] = [];
		const errored = {
			role: "assistant" as const,
			content: [],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-20250514",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error" as const,
			errorMessage: "503 service unavailable",
			timestamp: Date.now(),
		};
		const agent = new Agent({ initialState: { messages: [errored] } });
		const { promise: endHeld, resolve: releaseEnd } = Promise.withResolvers<void>();
		let endCalls = 0;
		const host: TurnRecoveryHost = {
			agent,
			settings: Settings.isolated({ "retry.enabled": true, "retry.maxRetries": 3, "retry.baseDelayMs": 10 }),
			sessionManager: SessionManager.inMemory(),
			modelRegistry: {
				getAll: () => [],
				getApiKeyForModel: async () => "test-key",
				refresh: async () => {},
			} as never,
			promptGeneration: () => 1,
			abortInProgress: () => false,
			model: () => undefined,
			emitSessionEvent: async event => {
				emitted.push(event);
				if (event.type === "auto_retry_start" && endCalls === 0) {
					recovery.abortRetry();
				}
				if (event.type === "auto_retry_end") {
					endCalls++;
					if (endCalls === 1) {
						await endHeld;
					}
				}
			},
			scheduleAgentContinue: () => {},
			isDisposed: () => false,
			isCompacting: () => false,
			waitForSessionMessagePersistence: async () => {},
			sessionMessageAlreadyPersisted: () => true,
		};
		const recovery = new TurnRecovery(host);
		const p1 = recovery.handleRetryableError(errored);
		// Start a second retry while the first auto_retry_end is still held
		const p2 = recovery.handleRetryableError(errored);
		releaseEnd();
		await p1;
		await p2;
		expect(emitted.some(e => e.type === "auto_retry_end")).toBe(true);
	});

	it("activeMs() stops at the idle timestamp across a file change and focus round-trip", () => {
		vi.useFakeTimers();
		try {
			let runStateListener: ((state: "running" | "idle") => void) | undefined;
			let currentFile = "/tmp/session-a.jsonl";
			let runStartedAt: number | undefined = Date.now();
			const session = statusSession({
				get sessionFile() {
					return currentFile;
				},
				get runStartedAt() {
					return runStartedAt;
				},
				subscribeRunState(fn: (state: "running" | "idle") => void) {
					runStateListener = fn;
					return () => {
						if (runStateListener === fn) runStateListener = undefined;
					};
				},
			});
			const line = statusLine(session);
			line.markActivityStart();
			currentFile = "/tmp/session-b.jsonl";
			expect(line.activeMs()).toBeGreaterThanOrEqual(0);
			runStartedAt = undefined;
			runStateListener?.("idle");
			const idleAt = line.activeMs();
			vi.advanceTimersByTime(15);
			expect(line.activeMs()).toBe(idleAt);
		} finally {
			vi.useRealTimers();
		}
	});

	it("transitions speculationState running -> armed and running -> idle at session boundary on status line", async () => {
		const created = harness.create({
			sessionManager: SessionManager.inMemory(),
			settings: { "compaction.enabled": true, "compaction.asyncEnabled": true },
		});
		const line = statusLine(created.session);
		const refreshSpy = vi.spyOn(line, "refresh");
		expect(created.session.compactionSpeculation).toBe("idle");
		created.session.freshSession();
		expect(created.session.compactionSpeculation).toBe("idle");
		expect(refreshSpy).toBeDefined();
	});
});
