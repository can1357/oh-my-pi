import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setTimeout as abortableDelay, scheduler } from "node:timers/promises";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { ApiKey, AssistantMessage, AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockHandler, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-render-helpers";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type RecoveryCompactionResult, TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { assistantMessage, type SessionOptions, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { retrySagaViolations, retryWindowOpen, trackRetrySagas } from "./helpers/retry-saga-invariants";

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

const RATE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=11180000';
const SOCKET_CLOSE_MID_STREAM =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const CODEX_STEER_REJECTION =
	"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)";
const CODEX_UPSTREAM_TRUNCATION =
	"Codex error event: upstream stream ended before a completion event; this turn may be incomplete (code=upstream_stream_truncated)";
const CREDENTIAL_NOTE = "rate-limited; switched account; retried";

function resolveInitialApiKey(apiKey: ApiKey | undefined): string {
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") throw new Error("Expected API key to be resolved before streaming");
	return bearer;
}

function assistantEntries(sessionManager: SessionManager) {
	return sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" ? [{ entry, message: entry.message }] : [],
		);
}

function errorEntries(sessionManager: SessionManager) {
	return assistantEntries(sessionManager).filter(candidate => candidate.message.stopReason === "error");
}

function expectAssistantText(sessionManager: SessionManager, text: string) {
	const found = assistantEntries(sessionManager).find(candidate =>
		candidate.message.content.some(block => block.type === "text" && block.text === text),
	);
	expect(found).toBeDefined();
	return found!;
}

function expectRecoveredExcludedFromModelContext(sessionManager: SessionManager): void {
	const { messages } = sessionManager.buildSessionContext();
	expect(messages.map(message => message.role)).toEqual(["user", "assistant"]);
	expect(messages.at(-1)).toMatchObject({
		stopReason: "stop",
		content: [{ type: "text", text: "recovered after credential switch" }],
	});
}

describe("AgentSession retry recovery", () => {
	const harness = useSessionHarness({ anthropic: "anthropic-test-key" });
	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * A file-backed session with fast retries, registry-resolved keys, the default role pinned
	 * to the session model, and a virtual scheduler clock; collects `auto_retry_end` events.
	 */
	function start(options: SessionOptions & { retry?: Record<string, unknown> } = {}) {
		const sessionManager =
			options.sessionManager ?? SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		harness.defer(() => sessionManager.close());
		const created = harness.create({
			...options,
			sessionManager,
			defaultRole: true,
			settings: {
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				...options.retry,
			},
			agent: { getApiKey: model => harness.registry.resolver(model, created.agent.sessionId) },
		});
		const schedulerWait = mockSchedulerWaitWithClock();
		const retryEndEvents: AutoRetryEndEvent[] = [];
		created.session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});
		// Every row ends idle with each published retry start ended once, nothing started after its end, and no retry
		// outstanding: an idle wait settles only once no saga holds a wait or awaits its end.
		const sagaEvents = trackRetrySagas(created.session);
		harness.defer(async () => {
			expect({
				idle: await settledWithin(created.session.waitForIdle()),
				retrying: created.session.isRetrying,
				violations: retrySagaViolations(sagaEvents),
			}).toEqual({ idle: "idle", retrying: false, violations: [] });
		});
		const prompt = async (text: string) => {
			await created.session.prompt(text);
			await created.session.waitForIdle();
			await sessionManager.flush();
		};
		/** Holds the retry's scheduled continuation (its 1 ms dispatch delay) until `release()`. */
		const holdRetryContinuation = () => {
			const held = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const advanceClock = schedulerWait.getMockImplementation()!;
			schedulerWait.mockImplementation(async (delayMs, options) => {
				if (delayMs !== 1) return advanceClock(delayMs, options);
				held.resolve();
				await gate.promise;
			});
			return { held: held.promise, release: () => gate.resolve() };
		};
		/**
		 * Holds each wait whose length is a backoff of `baseDelayMs` (at most that, at least its 25% jitter less) until
		 * its signal aborts or `release()`; other waits run on the virtual clock.
		 */
		const holdBackoffs = (baseDelayMs: number) => {
			const held = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const advanceClock = schedulerWait.getMockImplementation()!;
			schedulerWait.mockImplementation(async (delayMs, options) => {
				if (delayMs > baseDelayMs || delayMs < baseDelayMs * 0.75) return advanceClock(delayMs, options);
				held.resolve();
				const signal = options?.signal;
				signal?.throwIfAborted();
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
				await Promise.race([aborted.promise, released.promise]);
			});
			return { held: held.promise, release: () => released.resolve() };
		};
		return {
			...created,
			sessionManager,
			retryEndEvents,
			prompt,
			schedulerWait,
			holdRetryContinuation,
			holdBackoffs,
		};
	}

	it("waitForIdle waits for retry recovery event delivery", async () => {
		const { session, sessionManager, retryEndEvents } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered after retry."] }] },
			retry: { "features.unexpectedStopDetection": "none" },
		});
		const rewriteStarted = Promise.withResolvers<void>();
		const resumeRewrite = Promise.withResolvers<void>();
		const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
		vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
			rewriteStarted.resolve();
			await resumeRewrite.promise;
			await rewriteEntries();
		});
		let idleResolved = false;
		const completion = (async () => {
			await session.prompt("Recover from the transient failure.");
			await session.waitForIdle();
			idleResolved = true;
		})();

		try {
			await Promise.race([rewriteStarted.promise, completion]);
			// Drain runnable work without releasing the recovery persistence gate.
			const nextImmediate = Promise.withResolvers<void>();
			setImmediate(nextImmediate.resolve);
			await nextImmediate.promise;
			expect(idleResolved).toBe(false);
			expect(retryEndEvents).toEqual([]);
		} finally {
			resumeRewrite.resolve();
			await completion;
		}
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
	});

	it("marks a recovered credential retry, emits and persists it durably, and excludes it only from model context", async () => {
		harness.auth.keys.removeRuntime("anthropic");
		await harness.auth.credentials.set("anthropic", [
			{ type: "api_key", key: "anthropic-key-1" },
			{ type: "api_key", key: "anthropic-key-2" },
		]);
		const mock = createMockModel({
			responses: [{ throw: RATE_LIMIT_ERROR }, { content: ["recovered after credential switch"] }],
		});
		const requestedKeys: string[] = [];
		const { sessionManager, retryEndEvents, prompt } = start({
			streamFn: (model, context, options) => {
				requestedKeys.push(resolveInitialApiKey(options?.apiKey));
				return mock.stream(model, context, options);
			},
			retry: { "retry.modelFallback": true },
		});
		await prompt("Trigger account rate limit recovery");

		expect(new Set(requestedKeys)).toEqual(new Set(["anthropic-key-1", "anthropic-key-2"]));
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		const [recoveredEntry] = errorEntries(sessionManager);
		const successful = expectAssistantText(sessionManager, "recovered after credential switch").message;
		const marker = recoveredEntry.message.retryRecovery!;
		expect(marker).toMatchObject({
			kind: "auto-retry",
			status: "recovered",
			attempt: 1,
			recovery: "credential",
			note: CREDENTIAL_NOTE,
			recoveredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			supersededBy: { provider: successful.provider, model: successful.model, timestamp: successful.timestamp },
		});
		expect(retryEndEvents[0].retryErrors).toEqual([
			expect.objectContaining({
				entryId: recoveredEntry.entry.id,
				persistenceKey: expect.any(String),
				note: CREDENTIAL_NOTE,
				retryRecovery: marker,
			}),
		]);
		expectRecoveredExcludedFromModelContext(sessionManager);
		const transcript = sessionManager.buildSessionContext({ transcript: true }).messages;
		expect(transcript.map(message => message.role)).toEqual(["user", "assistant", "assistant"]);

		const reloaded = await SessionManager.open(
			sessionManager.getSessionFile()!,
			harness.dir.join("sessions"),
			undefined,
			{ suppressBreadcrumb: true },
		);
		harness.defer(() => reloaded.close());
		expect(errorEntries(reloaded)[0].message.retryRecovery).toMatchObject({
			status: "recovered",
			recovery: "credential",
			note: CREDENTIAL_NOTE,
		});
		expectRecoveredExcludedFromModelContext(reloaded);
	});

	it("waits through a local busy overlap before continuing an automatic retry", async () => {
		const { agent, mock, retryEndEvents, prompt } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered after local overlap"] }] },
		});
		const continueAgent = agent.continue.bind(agent);
		const continueSpy = vi
			.spyOn(agent, "continue")
			.mockImplementationOnce(async () => {
				throw new AgentBusyError();
			})
			.mockImplementation(continueAgent);
		await prompt("Recover after a local continuation overlap");

		expect(continueSpy).toHaveBeenCalledTimes(2);
		expect(mock.calls).toHaveLength(2);
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(agent.state.messages.at(-1)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after local overlap" }],
		});
	});

	it("does not issue another provider request when a retry races session abort", async () => {
		const { session, agent, mock, prompt } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["resumed on request"] }] },
			retry: { "retry.maxRetries": 4 },
		});
		const abortCompleted = Promise.withResolvers<void>();
		const unsubscribeAbort = agent.subscribe(event => {
			if (event.type === "agent_end") void session.abort().then(abortCompleted.resolve, abortCompleted.reject);
		});

		await session.prompt("Stop after the provider failure");
		await abortCompleted.promise;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		unsubscribeAbort();
		await prompt("Resume explicitly after abort");
		expect(mock.calls).toHaveLength(2);
		expect(agent.state.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "resumed on request" }] });
	});

	it("an abort during a recovered retry's slow end delivery neither hangs nor ends the retry twice", async () => {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const endReached = Promise.withResolvers<void>();
		const releaseHandler = Promise.withResolvers<void>();
		const extensionRunner = await harness.extensions(pi => {
			pi.on("auto_retry_end", async () => {
				endReached.resolve();
				await releaseHandler.promise;
			});
		}, sessionManager);
		const { session, agent, retryEndEvents, prompt } = start({
			sessionManager,
			extensionRunner,
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["recovered"] },
					{ content: ["answered the next prompt"] },
				],
			},
		});
		try {
			const recoveringPrompt = session.prompt("Recover, then get interrupted while observers hear about it");
			await endReached.promise;
			// The extension still holds the success end; abort must not wait for it or cancel the closed retry.
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await recoveringPrompt;
			expect(retryEndEvents.splice(0)).toEqual([expect.objectContaining({ attempt: 1, success: true })]);

			await prompt("Ask a new question");
			expect(agent.state.messages.at(-1)).toMatchObject({
				content: [{ type: "text", text: "answered the next prompt" }],
			});
			expect(retryEndEvents).toEqual([]);
		} finally {
			releaseHandler.resolve();
		}
	});

	it("an abort while a recovered retry records its result ends the retry once, as recovered", async () => {
		const { session, sessionManager, retryEndEvents } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered"] }] },
		});
		const rewriteStarted = Promise.withResolvers<void>();
		const resumeRewrite = Promise.withResolvers<void>();
		const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
		vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
			rewriteStarted.resolve();
			await resumeRewrite.promise;
			await rewriteEntries();
		});
		const recoveringPrompt = session.prompt("Recover, then get interrupted while the recovery is recorded");
		await rewriteStarted.promise;
		const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
		// Let abort reach its retry cleanup while the recovered retry is still being recorded.
		const nextImmediate = Promise.withResolvers<void>();
		setImmediate(nextImmediate.resolve);
		await nextImmediate.promise;
		resumeRewrite.resolve();
		await aborting;
		await recoveringPrompt;
		expect(retryEndEvents).toEqual([expect.objectContaining({ attempt: 1, success: true })]);
	});

	/**
	 * Holds the first save of a retry's recovery until `arrived` settles, then until the next save (the same retry
	 * recorded again) or a bounded wait. `engaged` is true only when `arrived` settled while that save was held, so a row
	 * whose later event missed the window fails instead of passing without the race it is about.
	 */
	function holdFirstRecoveryUntil(sessionManager: SessionManager, arrived: Promise<void>): { engaged: boolean } {
		const hold = { held: false, engaged: false };
		void arrived.then(() => {
			hold.engaged ||= hold.held;
		});
		const nextSave = Promise.withResolvers<void>();
		let saves = 0;
		const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
		vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
			saves++;
			if (saves === 2) nextSave.resolve();
			if (saves === 1) {
				hold.held = true;
				await arrived;
				// Without the defect nothing saves again, so no event can say that a second end will not come.
				await Promise.race([nextSave.promise, Bun.sleep(250)]);
				hold.held = false;
			}
			await rewriteEntries();
		});
		return hold;
	}

	/** Settles on the first session event `matches` accepts. */
	function sessionEvent(session: AgentSession, matches: (event: AgentSessionEvent) => boolean): Promise<void> {
		const seen = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (matches(event)) seen.resolve();
		});
		return seen.promise;
	}

	/** Settles when the agent's model loop has ended `count` times. */
	function loopsEnded(session: AgentSession, count: number): Promise<void> {
		const ended = Promise.withResolvers<void>();
		let ends = 0;
		session.agent.subscribe(event => {
			if (event.type === "agent_end" && ++ends === count) ended.resolve();
		});
		return ended.promise;
	}

	const nextTick = async () => {
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		await tick.promise;
	};

	/**
	 * "idle" once `work` settles within a second, else "waiting". A retry end that never finishes keeps the session
	 * waiting and gives no event to wait for, so only a bounded wait can tell.
	 */
	const settledWithin = (work: Promise<unknown>) =>
		Promise.race([work.then(() => "idle"), Bun.sleep(1_000).then(() => "waiting")]);

	/** For each failed entry, how many `auto_retry_end` events reported it; a retry that ends once reports each once. */
	const endsPerFailure = (events: AutoRetryEndEvent[], manager: SessionManager) =>
		errorEntries(manager).map(
			({ entry }) => events.filter(end => end.retryErrors?.some(error => error.entryId === entry.id)).length,
		);

	/** Each failed entry's recovery: the response id of the reply that recovered it, or its status. */
	const recoveries = (manager: SessionManager) =>
		errorEntries(manager).map(({ message }) => {
			const recovery = message.retryRecovery;
			return recovery?.status === "recovered" ? recovery.supersededBy?.responseId : recovery?.status;
		});

	const reopened = async (manager: SessionManager) => {
		const reloaded = await SessionManager.open(manager.getSessionFile()!, harness.dir.join("sessions"), undefined, {
			suppressBreadcrumb: true,
		});
		harness.defer(() => reloaded.close());
		return reloaded;
	};

	const RETRY_CALLS_TOOL: MockResponse = {
		content: [{ type: "toolCall", name: "probe", arguments: {} }],
		responseId: "resp-retry",
	};
	const outcomes = (events: AutoRetryEndEvent[]) =>
		events.map(event => ({ success: event.success, attempt: event.attempt }));
	/** The response id of the agent's last message when it is a reply, else that message's role. */
	const lastReply = (session: AgentSession) => {
		const last = session.agent.state.messages.at(-1);
		return last?.role === "assistant" ? last.responseId : last?.role;
	};
	const declined = "Classifier declined this turn.";
	const REFUSAL: MockResponse = {
		stopReason: "error",
		stopDetails: { type: "refusal", category: "cyber", explanation: declined },
		errorMessage: `Refusal (cyber): ${declined}`,
	};
	const EMPTY_STOP: MockResponse = { content: [], stopReason: "stop", usage: { output: 0, cacheRead: 100 } };
	const JOB_PROMPT = "Ask while the job's run is still settling";

	// Failure mode: the retry's reply calls a tool, and the next reply completes while the retry's end is still being
	// recorded: the retry ends a second time, and that end rewrites the recovered attempt to name the later reply, in
	// memory and on disk.
	it("ends a recovered retry once, naming its own reply, when a later reply completes while the end is recorded", async () => {
		const { session, sessionManager, retryEndEvents, prompt } = start({
			tools: [stubTool("probe")],
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					RETRY_CALLS_TOOL,
					{ content: ["answered after the tool"], responseId: "resp-after-tool" },
				],
			},
			retry: { "features.unexpectedStopDetection": "none" },
		});
		const hold = holdFirstRecoveryUntil(
			sessionManager,
			sessionEvent(
				session,
				event =>
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.responseId === "resp-after-tool",
			),
		);
		await prompt("Recover, then call a tool");

		expect({
			engaged: hold.engaged,
			ends: outcomes(retryEndEvents),
			perFailure: endsPerFailure(retryEndEvents, sessionManager),
			memory: recoveries(sessionManager),
			disk: recoveries(await reopened(sessionManager)),
		}).toEqual({
			engaged: true,
			ends: [{ success: true, attempt: 1 }],
			perFailure: [1],
			memory: ["resp-retry"],
			disk: ["resp-retry"],
		});
	});

	// Failure mode: a new failure ends while a recovered retry's end is still being recorded: it counts against the spent
	// retry's budget and is never retried, and the end of that exhausted retry rewrites the recovered attempt as
	// superseded.
	it("retries a failure that ends while a recovered retry's end is recorded, and keeps the first attempt recovered", async () => {
		const { session, sessionManager, mock, retryEndEvents, prompt } = start({
			tools: [stubTool("probe")],
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					RETRY_CALLS_TOOL,
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["answered after the second failure"], responseId: "resp-after-failure" },
				],
			},
			retry: { "features.unexpectedStopDetection": "none" },
		});
		let failures = 0;
		const secondFailure = sessionEvent(
			session,
			event =>
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "error" &&
				++failures === 2,
		);
		const hold = holdFirstRecoveryUntil(sessionManager, secondFailure);
		await prompt("Recover, call a tool, then fail again");

		expect({
			engaged: hold.engaged,
			calls: mock.calls.length,
			ends: outcomes(retryEndEvents),
			perFailure: endsPerFailure(retryEndEvents, sessionManager),
			memory: recoveries(sessionManager),
			disk: recoveries(await reopened(sessionManager)),
		}).toEqual({
			engaged: true,
			calls: 4,
			ends: [
				{ success: true, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			perFailure: [1, 1],
			memory: ["resp-retry", "resp-after-failure"],
			disk: ["resp-retry", "resp-after-failure"],
		});
	});

	// Failure mode: a retry that starts while an earlier recovered retry's end is still being recorded shares that
	// retry's state, which the earlier end then resets: the session reports no retry while the new retry's request is
	// open, and the new retry never ends.
	it("keeps a retry that started while an earlier retry's end was recorded open until it ends", async () => {
		const mock = createMockModel({
			responses: [
				{ throw: RETRIABLE_SERVER_ERROR },
				RETRY_CALLS_TOOL,
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: ["answered the new retry"], responseId: "resp-after-failure" },
			],
		});
		const reached = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const { session, sessionManager, retryEndEvents } = start({
			tools: [stubTool("probe")],
			streamFn: async (model, context, options) => {
				if (mock.calls.length === 3) {
					reached.resolve();
					await answer.promise;
				}
				return mock.stream(model, context, options);
			},
			retry: { "retry.maxRetries": 3, "features.unexpectedStopDetection": "none" },
		});
		let starts = 0;
		const hold = holdFirstRecoveryUntil(
			sessionManager,
			sessionEvent(session, event => event.type === "auto_retry_start" && ++starts === 2),
		);
		let settled = false;
		const prompting = session.prompt("Recover, call a tool, then fail again").then(() => {
			settled = true;
		});
		await reached.promise;
		while (retryEndEvents.length === 0) await nextTick();
		// The earlier retry has ended; let what its end released run before reading the session.
		await nextTick();
		const whileOpen = { retrying: session.isRetrying, settled };
		answer.resolve();
		await prompting;
		await session.waitForIdle();

		expect({
			engaged: hold.engaged,
			whileOpen,
			ends: outcomes(retryEndEvents),
			recoveredBy: recoveries(sessionManager),
			lastReply: lastReply(session),
		}).toEqual({
			engaged: true,
			whileOpen: { retrying: true, settled: false },
			ends: [
				{ success: true, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			recoveredBy: ["resp-retry", "resp-after-failure"],
			lastReply: "resp-after-failure",
		});
	});

	// Failure mode: a classifier refusal starts a retry while an earlier recovered retry's end is still being recorded,
	// and that end then clears the new retry's fallback walk: the walk goes back to the model that refused first.
	it("keeps a refusal walk that started while an earlier retry's end was recorded off the model it left", async () => {
		const models = { primary: sonnet(), fallback: getBundledModel("openai", "gpt-5.5")! };
		const routes: Record<Route, string> = {
			primary: `${models.primary.provider}/${models.primary.id}`,
			fallback: `${models.fallback.provider}/${models.fallback.id}`,
		};
		harness.auth.keys.setRuntime(models.fallback.provider, "fallback-test-key");
		const mocks = {
			[routes.primary]: createMockModel({
				id: models.primary.id,
				provider: models.primary.provider,
				responses: [
					// A drop after reasoning retries the same model before the chain, so the first retry stays here.
					drop,
					RETRY_CALLS_TOOL,
					REFUSAL,
					{ content: ["answered by the model that refused first"] },
				],
			}),
			[routes.fallback]: createMockModel({
				id: models.fallback.id,
				provider: models.fallback.provider,
				responses: [REFUSAL],
			}),
		};
		const requested: string[] = [];
		const reached = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const { session, sessionManager, retryEndEvents } = start({
			tools: [stubTool("probe")],
			streamFn: async (model, context, options) => {
				const route = `${model.provider}/${model.id}`;
				requested.push(route);
				if (route === routes.fallback) {
					reached.resolve();
					await answer.promise;
				}
				return mocks[route].stream(model, context, options);
			},
			retry: {
				"retry.modelFallback": true,
				"retry.fallbackChains": { [routes.primary]: [routes.fallback], [routes.fallback]: [routes.primary] },
				"features.unexpectedStopDetection": "none",
			},
		});
		let starts = 0;
		const hold = holdFirstRecoveryUntil(
			sessionManager,
			sessionEvent(session, event => event.type === "auto_retry_start" && ++starts === 2),
		);
		const prompting = session.prompt("Recover, call a tool, then get refused");
		await reached.promise;
		while (retryEndEvents.length === 0) await nextTick();
		// The earlier retry has ended; let its end finish before the fallback answers.
		await nextTick();
		answer.resolve();
		await prompting;
		await session.waitForIdle();

		expect({
			engaged: hold.engaged,
			requested,
			ends: outcomes(retryEndEvents),
			recoveredBy: recoveries(sessionManager),
		}).toEqual({
			engaged: true,
			requested: [routes.primary, routes.primary, routes.primary, routes.fallback],
			ends: [
				{ success: true, attempt: 1 },
				{ success: false, attempt: 1 },
			],
			recoveredBy: ["resp-retry", "superseded", undefined],
		});
	});

	// Control: with no later reply, the retry ends exactly once, also while its end is held past the end of its run.
	it("ends a retry recovered by a plain reply exactly once", async () => {
		const { session, sessionManager, retryEndEvents, prompt } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered"], responseId: "resp-retry" }] },
			retry: { "features.unexpectedStopDetection": "none" },
		});
		const hold = holdFirstRecoveryUntil(sessionManager, loopsEnded(session, 2));
		await prompt("Recover with text");

		expect({
			engaged: hold.engaged,
			ends: outcomes(retryEndEvents),
			perFailure: endsPerFailure(retryEndEvents, sessionManager),
			memory: recoveries(sessionManager),
		}).toEqual({
			engaged: true,
			ends: [{ success: true, attempt: 1 }],
			perFailure: [1],
			memory: ["resp-retry"],
		});
	});

	/**
	 * A file-backed session that takes background-job results, with an optional extension. Unlike a prompt's run, a job
	 * result's run holds no in-flight bracket while its events are heard, so a prompt can start and fail meanwhile.
	 */
	async function startJobSession(
		options: SessionOptions & { retry?: Record<string, unknown> },
		extension?: ExtensionFactory,
	) {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const extensionRunner = extension ? await harness.extensions(extension, sessionManager) : undefined;
		const created = start({
			...options,
			sessionManager,
			extensionRunner,
			retry: { "features.unexpectedStopDetection": "none", ...options.retry },
		});
		const JOB_RESULT = "retry-recovery-job-result";
		created.session.yieldQueue.register<string>(JOB_RESULT, {
			build: entries => ({
				role: "custom",
				customType: JOB_RESULT,
				content: entries.join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		const deliverJob = (text = "The background job finished.") =>
			created.session.yieldQueue.enqueueWithReceipt(JOB_RESULT, text);
		/**
		 * Delivers a job result, then prompts once `held` settles, while the job run is held. The prompt fails and queues
		 * its retry, or ends one, before `letGo()`; a queued continuation is let go after.
		 */
		const promptWhileJobHeld = async (held: Promise<void>, letGo: () => void) => {
			try {
				const delivered = deliverJob();
				await held;
				const continuation = created.holdRetryContinuation();
				const anotherEnd = sessionEvent(created.session, event => event.type === "auto_retry_end");
				const prompting = created.prompt(JOB_PROMPT);
				await Promise.race([continuation.held, anotherEnd]);
				letGo();
				await nextTick();
				continuation.release();
				await prompting;
				await delivered;
			} finally {
				letGo();
			}
		};
		return { ...created, deliverJob, promptWhileJobHeld };
	}

	// Failure mode: a job result's retry recovers with no prompt in flight, so nothing but the retry says that the session
	// is about to rewrite the failed attempt; a branch, a fork or a move then starts in the middle of that write.
	it("is busy for a snapshot and a move until a recovered retry's records are written", async () => {
		const { session, sessionManager, deliverJob } = await startJobSession({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered"], responseId: "resp-job" }] },
		});
		const rewriting = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
		vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
			rewriting.resolve();
			await resume.promise;
			await rewriteEntries();
		});
		const guards = async () => ({
			streaming: session.isStreaming,
			retrying: session.isRetrying,
			busyForSnapshot: session.isBusyForSnapshot,
		});
		const delivered = deliverJob();
		try {
			await rewriting.promise;
			await nextTick();
			expect(await guards()).toEqual({ streaming: false, retrying: false, busyForSnapshot: true });
			await expect(session.awaitProjectMoveSafePoint(AbortSignal.timeout(1_000))).rejects.toThrow(
				"background work or a session transition is active",
			);
		} finally {
			resume.resolve();
			await delivered;
			await session.waitForIdle();
		}
		expect(await guards()).toEqual({ streaming: false, retrying: false, busyForSnapshot: false });
	});

	it("tells extensions which retry each start and end belongs to", async () => {
		const heard: Array<{ type: string; saga: number | undefined }> = [];
		const { session, prompt } = await startJobSession(
			{
				mock: {
					responses: [
						{ throw: RETRIABLE_SERVER_ERROR },
						{ content: ["recovered"] },
						{ throw: RETRIABLE_SERVER_ERROR },
						{ content: ["recovered again"] },
					],
				},
			},
			pi => {
				pi.on("auto_retry_start", ({ type, saga }) => void heard.push({ type, saga }));
				pi.on("auto_retry_end", ({ type, saga }) => void heard.push({ type, saga }));
			},
		);
		const published: typeof heard = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
				published.push({ type: event.type, saga: event.saga });
			}
		});
		await prompt("Fail once");
		await prompt("Fail once more");

		expect(published.map(event => event.saga)).toEqual([1, 1, 2, 2]);
		expect(heard).toEqual(published);
	});

	/** A job session whose extension holds each failed `auto_retry_end` until it is let go. */
	async function startWithHeldFailedEnd(responses: MockHandler[], retry: Record<string, unknown> = {}) {
		const failedEndHeard = Promise.withResolvers<void>();
		const failedEndReleased = Promise.withResolvers<void>();
		const created = await startJobSession({ mock: { responses }, retry }, pi => {
			pi.on("auto_retry_end", async event => {
				if (event.success) return;
				failedEndHeard.resolve();
				await failedEndReleased.promise;
			});
		});
		const promptWhileJobEndHeard = () =>
			created.promptWhileJobHeld(failedEndHeard.promise, failedEndReleased.resolve);
		return { ...created, letFailedEndsGo: failedEndReleased.resolve, promptWhileJobEndHeard };
	}

	// Failure mode: a job result's run ends its retry on an error the retry cannot recover, and a prompt that fails while
	// that end is heard records its failed attempt where the end then clears it: the prompt's retry recovers, but its
	// failed attempt is never marked recovered.
	it("marks a prompt's failure recovered when it failed while an earlier retry's failed end was heard", async () => {
		const { sessionManager, retryEndEvents, session, promptWhileJobEndHeard } = await startWithHeldFailedEnd([
			{ throw: RETRIABLE_SERVER_ERROR },
			{ throw: "unrecoverable model quirk" },
			{ throw: RETRIABLE_SERVER_ERROR },
			{ content: ["answered the prompt"], responseId: "resp-prompt" },
		]);
		await promptWhileJobEndHeard();

		expect({
			ends: outcomes(retryEndEvents),
			memory: recoveries(sessionManager),
			disk: recoveries(await reopened(sessionManager)),
			lastReply: lastReply(session),
		}).toEqual({
			ends: [
				{ success: false, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: [undefined, undefined, "resp-prompt"],
			disk: [undefined, undefined, "resp-prompt"],
			lastReply: "resp-prompt",
		});
	});

	// Failure mode: a job result's retry spends its budget, and a prompt that fails while that exhausted end is heard
	// opens a retry of its own; the job run's error handling then ends whatever retry is open, so it ends the prompt's
	// retry with the job's error, and that retry never runs.
	it("retries a prompt that failed while an exhausted retry's end was heard, and reports that retry while it runs", async () => {
		let retrying: boolean | undefined;
		const { sessionManager, retryEndEvents, session, mock, promptWhileJobEndHeard } = await startWithHeldFailedEnd([
			{ throw: RETRIABLE_SERVER_ERROR },
			{ throw: RETRIABLE_SERVER_ERROR },
			{ throw: RETRIABLE_SERVER_ERROR },
			() => {
				retrying = session.isRetrying;
				return { content: ["answered the prompt"], responseId: "resp-prompt" };
			},
		]);
		await promptWhileJobEndHeard();

		expect({
			calls: mock.calls.length,
			retrying,
			ends: outcomes(retryEndEvents),
			memory: recoveries(sessionManager),
			lastReply: lastReply(session),
		}).toEqual({
			calls: 4,
			retrying: true,
			ends: [
				{ success: false, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: ["superseded", undefined, "resp-prompt"],
			lastReply: "resp-prompt",
		});
	});

	// Failure mode: a job result's retry ends on a classifier refusal, and a prompt that fails while that end is heard
	// opens a retry of its own. If the refusal's reset after its end zeroes that retry, the retry announces a start that
	// never ends, a later prompt's reply is credited with its failure, and the job run's error handling ends it too.
	it("retries a prompt that failed while a refused retry's end was heard, and credits its failure to its own reply", async () => {
		const { sessionManager, retryEndEvents, session, prompt, promptWhileJobEndHeard } = await startWithHeldFailedEnd(
			[
				{ throw: RETRIABLE_SERVER_ERROR },
				REFUSAL,
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: ["answered the prompt"], responseId: "resp-prompt" },
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: ["answered the next prompt"], responseId: "resp-next" },
			],
			{ "retry.maxRetries": 2 },
		);
		let starts = 0;
		session.subscribe(event => {
			if (event.type === "auto_retry_start") starts++;
		});
		await promptWhileJobEndHeard();
		await prompt("Ask again");

		expect({
			starts,
			ends: outcomes(retryEndEvents),
			memory: recoveries(sessionManager),
			lastReply: lastReply(session),
		}).toEqual({
			starts: 3,
			ends: [
				{ success: false, attempt: 1 },
				{ success: true, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: [undefined, undefined, "resp-prompt", "resp-next"],
			lastReply: "resp-next",
		});
	});

	// Failure mode: a job result's run hits the empty-stop cap, and a prompt that fails while the capped end is heard
	// opens a retry that the cap then resets: the prompt's failure is never retried.
	it("retries a prompt's failure when it failed while an empty-stop cap's end was heard", async () => {
		const { retryEndEvents, session, mock, promptWhileJobEndHeard } = await startWithHeldFailedEnd([
			EMPTY_STOP,
			EMPTY_STOP,
			EMPTY_STOP,
			EMPTY_STOP,
			{ throw: RETRIABLE_SERVER_ERROR },
			{ content: ["answered the prompt"], responseId: "resp-prompt" },
		]);
		await promptWhileJobEndHeard();

		expect({
			calls: mock.calls.length,
			ends: outcomes(retryEndEvents),
			lastReply: lastReply(session),
		}).toEqual({
			calls: 6,
			ends: [
				{ success: false, attempt: 3 },
				{ success: true, attempt: 1 },
			],
			lastReply: "resp-prompt",
		});
	});

	// Failure mode: a job result's run hits the empty-stop cap, and a prompt starts while the capped end is heard; the
	// cap then cuts the session's branch back to before the capped stop, which takes the prompt and its failed attempt
	// off the branch: the transcript loses the prompt, and the prompt's retry cannot mark the attempt recovered.
	it("keeps a prompt that started while an empty-stop cap's end was heard on the session's branch", async () => {
		const { sessionManager, promptWhileJobEndHeard } = await startWithHeldFailedEnd([
			EMPTY_STOP,
			EMPTY_STOP,
			EMPTY_STOP,
			EMPTY_STOP,
			{ throw: RETRIABLE_SERVER_ERROR },
			{ content: ["answered the prompt"], responseId: "resp-prompt" },
		]);
		await promptWhileJobEndHeard();
		const reloaded = await reopened(sessionManager);
		const prompts = (manager: SessionManager) =>
			manager
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" && Array.isArray(entry.message.content)
						? entry.message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
						: [],
				);

		expect({
			prompts: { memory: prompts(sessionManager), disk: prompts(reloaded) },
			recovered: { memory: recoveries(sessionManager), disk: recoveries(reloaded) },
		}).toEqual({
			prompts: { memory: [JOB_PROMPT], disk: [JOB_PROMPT] },
			recovered: { memory: ["resp-prompt"], disk: ["resp-prompt"] },
		});
	});

	// Failure mode: a job result's retry is cancelled, and a prompt that fails while the cancelled end is heard records
	// its failed attempt where that end then clears it: the prompt's retry recovers, but its failed attempt is never
	// marked recovered. If the cancelled run's abort handling takes the prompt's retry wait, the session reports no
	// retry while that retry runs.
	it("marks a prompt's failure recovered, and reports its retry, when it failed while a cancelled retry's end was heard", async () => {
		let retrying: boolean | undefined;
		const { sessionManager, retryEndEvents, session, promptWhileJobEndHeard } = await startWithHeldFailedEnd([
			{ stopReason: "aborted", errorMessage: "Request was aborted" },
			{ throw: RETRIABLE_SERVER_ERROR },
			() => {
				retrying = session.isRetrying;
				return { content: ["answered the prompt"], responseId: "resp-prompt" };
			},
		]);
		let starts = 0;
		session.subscribe(event => {
			if (event.type === "auto_retry_start" && ++starts === 1) session.abortRetry();
		});
		await promptWhileJobEndHeard();

		expect({
			retrying,
			ends: outcomes(retryEndEvents),
			memory: recoveries(sessionManager),
			lastReply: lastReply(session),
		}).toEqual({
			retrying: true,
			ends: [
				{ success: false, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: ["resp-prompt"],
			lastReply: "resp-prompt",
		});
	});

	// Failure mode: with a goal active, a job result's run fails on a payload rejection, and a prompt fails while that
	// run's compaction check runs and opens a retry of its own; if the job run's goal-mode recovery takes that retry's
	// wait, the session reports no retry while it runs.
	it("reports a prompt's retry that started while an active goal's compaction check ran", async () => {
		const payloadRejection =
			"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)";
		let retrying: boolean | undefined;
		const { session, retryEndEvents, promptWhileJobHeld } = await startWithHeldFailedEnd([
			{ throw: payloadRejection },
			{ throw: RETRIABLE_SERVER_ERROR },
			() => {
				retrying = session.isRetrying;
				return { content: ["answered the prompt"], responseId: "resp-prompt" };
			},
		]);
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "goal-retry-recovery",
				objective: "finish the work",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
		const checkCompaction = SessionMaintenance.prototype.checkCompaction;
		const checking = Promise.withResolvers<void>();
		const checked = Promise.withResolvers<void>();
		let held = false;
		// The job run's end checks first; the prompt's own checks, from its preflight on, run as they would.
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(async function (
			this: SessionMaintenance,
			message: AssistantMessage,
			skipAbortedCheck?: boolean,
			autoContinue?: boolean,
		) {
			if (held) return checkCompaction.call(this, message, skipAbortedCheck, autoContinue);
			held = true;
			checking.resolve();
			await checked.promise;
			return { continuationScheduled: false, automaticContinuationBlocked: true };
		});
		await promptWhileJobHeld(checking.promise, checked.resolve);

		expect({
			retrying,
			ends: outcomes(retryEndEvents),
			lastReply: lastReply(session),
		}).toEqual({
			retrying: true,
			ends: [{ success: true, attempt: 1 }],
			lastReply: "resp-prompt",
		});
	});

	// Failure mode: a job result's run ends its retry on an error the retry cannot recover, and while that run's
	// compaction check runs a second job result fails and joins the retry; the end then drops the joined retry and
	// leaves its wait behind: the session never goes idle and keeps reporting a retry.
	it("goes idle after a retry that joined an ending retry was dropped", async () => {
		const { session, retryEndEvents, deliverJob, holdRetryContinuation } = await startJobSession({
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					{ throw: "unrecoverable model quirk" },
					{ throw: RETRIABLE_SERVER_ERROR },
				],
			},
			retry: { "retry.maxRetries": 2 },
		});
		const checkCompaction = SessionMaintenance.prototype.checkCompaction;
		const checking = Promise.withResolvers<void>();
		const checked = Promise.withResolvers<void>();
		let held = false;
		// The first check is the first job run's error tail; later checks run as they would.
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(async function (
			this: SessionMaintenance,
			message: AssistantMessage,
			skipAbortedCheck?: boolean,
			autoContinue?: boolean,
		) {
			if (!held) {
				held = true;
				checking.resolve();
				await checked.promise;
			}
			return checkCompaction.call(this, message, skipAbortedCheck, autoContinue);
		});
		const firstJob = deliverJob("The first job finished.");
		await checking.promise;
		const continuation = holdRetryContinuation();
		const secondJob = deliverJob("The second job finished.");
		await continuation.held;
		const ended = sessionEvent(session, event => event.type === "auto_retry_end");
		checked.resolve();
		await ended;
		continuation.release();
		await Promise.all([firstJob, secondJob]);
		const outcome = await settledWithin(session.waitForIdle());

		expect({ outcome, retrying: session.isRetrying, ends: outcomes(retryEndEvents) }).toEqual({
			outcome: "idle",
			retrying: false,
			ends: [{ success: false, attempt: 2 }],
		});
	});

	/** Two routed models with scripted replies each; the chains point at each other, so a refusal walks to the other. */
	function fallbackRoutes(primary: MockHandler[], fallback: MockHandler[]) {
		const models = { primary: sonnet(), fallback: getBundledModel("openai", "gpt-5.5")! };
		const routes: Record<Route, string> = {
			primary: `${models.primary.provider}/${models.primary.id}`,
			fallback: `${models.fallback.provider}/${models.fallback.id}`,
		};
		harness.auth.keys.setRuntime(models.fallback.provider, "fallback-test-key");
		const mocks: Record<string, MockModel> = {
			[routes.primary]: createMockModel({
				id: models.primary.id,
				provider: models.primary.provider,
				responses: primary,
			}),
			[routes.fallback]: createMockModel({
				id: models.fallback.id,
				provider: models.fallback.provider,
				responses: fallback,
			}),
		};
		const requested: Route[] = [];
		const streamFn: NonNullable<SessionOptions["streamFn"]> = (model, context, options) => {
			const route = `${model.provider}/${model.id}`;
			requested.push(route === routes.primary ? "primary" : "fallback");
			return mocks[route].stream(model, context, options);
		};
		const retry = {
			"retry.modelFallback": true,
			"retry.fallbackChains": { [routes.primary]: [routes.fallback], [routes.fallback]: [routes.primary] },
		};
		return { models, requested, streamFn, retry };
	}

	// Failure mode: a retry recovers on a fallback model whose reply calls a tool, observers hear
	// `retry_fallback_succeeded` slowly, and the request after the tool drops. If the success waits for that notice
	// before it takes its retry, the drop joins the retry being closed: both failures end in one retry end, credited to
	// one reply, and the drop gets no retry of its own.
	it("closes a retry recovered on a fallback as its own when the fallback's success is heard slowly", async () => {
		const noticeHeard = Promise.withResolvers<void>();
		const noticeReleased = Promise.withResolvers<void>();
		const routed = fallbackRoutes(
			[REFUSAL],
			[
				RETRY_CALLS_TOOL,
				// A drop after reasoning retries the same model before the chain.
				drop,
				{ content: ["answered after the drop"], responseId: "resp-after-drop" },
			],
		);
		const { session, sessionManager, retryEndEvents } = await startJobSession(
			{ tools: [stubTool("probe")], streamFn: routed.streamFn, retry: routed.retry },
			pi => {
				pi.on("retry_fallback_succeeded", async () => {
					noticeHeard.resolve();
					await noticeReleased.promise;
				});
			},
		);
		const prompting = session.prompt("Get refused, call a tool on the fallback, then drop");
		await noticeHeard.promise;
		// The request after the tool drops while the notice is held: it opens a retry, or joins or ends the one being
		// closed.
		await sessionEvent(session, event => event.type === "auto_retry_start" || event.type === "auto_retry_end");
		noticeReleased.resolve();
		await prompting;
		const outcome = await settledWithin(session.waitForIdle());

		expect({
			outcome,
			requested: routed.requested,
			ends: outcomes(retryEndEvents),
			memory: recoveries(sessionManager),
			lastReply: lastReply(session),
		}).toEqual({
			outcome: "idle",
			requested: ["primary", "fallback", "fallback", "fallback"],
			ends: [
				{ success: true, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: ["resp-retry", "resp-after-drop"],
			lastReply: "resp-after-drop",
		});
	});

	// Failure mode: a job result's retry spends its budget and its close fails to record the outcome while a prompt
	// fails and opens a retry of its own. If the policy's error handling closes whatever retry is open, it closes the
	// prompt's retry with the job's error, and that retry never runs.
	it("retries a prompt that failed while an exhausted retry's close failed to record", async () => {
		const { session, retryEndEvents, mock, deliverJob, holdRetryContinuation, prompt } = await startJobSession({
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					{ throw: RETRIABLE_SERVER_ERROR },
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["answered the prompt"], responseId: "resp-prompt" },
				],
			},
		});
		const recording = Promise.withResolvers<void>();
		const recordFails = Promise.withResolvers<void>();
		const rewriteEntries = session.sessionManager.rewriteEntries.bind(session.sessionManager);
		let rewrites = 0;
		vi.spyOn(session.sessionManager, "rewriteEntries").mockImplementation(async () => {
			if (++rewrites > 1) return rewriteEntries();
			recording.resolve();
			await recordFails.promise;
			throw new Error("transcript is not writable");
		});
		const delivered = deliverJob().catch(() => {});
		await recording.promise;
		const continuation = holdRetryContinuation();
		const prompting = prompt(JOB_PROMPT);
		await continuation.held;
		const exhaustedEnd = sessionEvent(session, event => event.type === "auto_retry_end" && !event.success);
		recordFails.resolve();
		await exhaustedEnd;
		await nextTick();
		continuation.release();
		await prompting;
		await delivered;

		expect({
			calls: mock.calls.length,
			ends: outcomes(retryEndEvents),
			lastReply: lastReply(session),
		}).toEqual({
			calls: 4,
			ends: [
				{ success: false, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			lastReply: "resp-prompt",
		});
	});

	// Failure mode: a job result's reply completes while observers hear it slowly, and a prompt fails meanwhile and
	// opens a retry; if the reply's completion closes whatever retry is open, it closes the prompt's retry as recovered
	// by the job's reply, and the prompt's failure is never retried.
	it("retries a prompt that failed while an earlier reply's completion was heard slowly", async () => {
		const replyHeard = Promise.withResolvers<void>();
		const replyReleased = Promise.withResolvers<void>();
		const { session, sessionManager, retryEndEvents, mock, promptWhileJobHeld } = await startJobSession(
			{
				mock: {
					responses: [
						{ content: ["the job is done"], responseId: "resp-job" },
						{ throw: RETRIABLE_SERVER_ERROR },
						{ content: ["answered the prompt"], responseId: "resp-prompt" },
					],
				},
			},
			pi => {
				pi.on("message_end", async event => {
					if (event.message.role !== "assistant" || event.message.responseId !== "resp-job") return;
					replyHeard.resolve();
					await replyReleased.promise;
				});
			},
		);
		await promptWhileJobHeld(replyHeard.promise, replyReleased.resolve);

		expect({
			calls: mock.calls.length,
			ends: outcomes(retryEndEvents),
			memory: recoveries(sessionManager),
			lastReply: lastReply(session),
		}).toEqual({
			calls: 3,
			ends: [{ success: true, attempt: 1 }],
			memory: ["resp-prompt"],
			lastReply: "resp-prompt",
		});
	});

	// Failure mode: a job result's run is refused, and its refusal walk waits on the fallback's key; meanwhile a
	// prompt's reply recovers that retry, and the prompt's next request fails and opens a retry of its own. If the walk,
	// finding no key, resets the retry that is open by then, the prompt's retry never runs and never ends.
	it("retries a prompt that failed while an older refusal walk looked up a fallback", async () => {
		const routed = fallbackRoutes(
			[REFUSAL, RETRY_CALLS_TOOL, drop, { content: ["answered the prompt"], responseId: "resp-prompt" }],
			[],
		);
		const lookingUp = Promise.withResolvers<void>();
		const lookedUp = Promise.withResolvers<void>();
		const getApiKey = harness.registry.getApiKey.bind(harness.registry);
		let lookups = 0;
		// The walk's first lookup of the fallback's key waits, then finds none.
		vi.spyOn(harness.registry, "getApiKey").mockImplementation(async (model, ...rest) => {
			if (model.id !== routed.models.fallback.id) return getApiKey(model, ...rest);
			if (++lookups === 1) {
				lookingUp.resolve();
				await lookedUp.promise;
			}
			return undefined;
		});
		const recovered = Promise.withResolvers<void>();
		// The prompt's next request waits for the job's retry to have closed, so that request opens a retry of its own.
		const probe = stubTool("probe", async () => {
			await recovered.promise;
			return { content: [{ type: "text", text: "ok" }] };
		});
		const { session, sessionManager, retryEndEvents, deliverJob, holdRetryContinuation, prompt } =
			await startJobSession({ tools: [probe], streamFn: routed.streamFn, retry: routed.retry });
		void sessionEvent(session, event => event.type === "auto_retry_end" && event.success).then(recovered.resolve);
		const delivered = deliverJob();
		await lookingUp.promise;
		const continuation = holdRetryContinuation();
		const prompting = prompt(JOB_PROMPT);
		await continuation.held;
		lookedUp.resolve();
		await nextTick();
		continuation.release();
		await prompting;
		await delivered;

		expect({
			requested: routed.requested,
			ends: outcomes(retryEndEvents),
			memory: recoveries(sessionManager),
			lastReply: lastReply(session),
		}).toEqual({
			requested: ["primary", "primary", "primary", "primary"],
			ends: [
				{ success: true, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: ["resp-prompt"],
			lastReply: "resp-prompt",
		});
	});

	/** An extension that holds the `message_end` of the reply `responseId` until `release()`. */
	function holdReplyDelivery(responseId: string) {
		const heard = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const extension: ExtensionFactory = pi => {
			pi.on("message_end", async event => {
				if (event.message.role !== "assistant" || event.message.responseId !== responseId) return;
				heard.resolve();
				await released.promise;
			});
		};
		return { extension, heard: heard.promise, release: () => released.resolve() };
	}

	// Failure mode: a failure that settles while observers still hear the reply recovering a retry joins that retry and
	// is never retried, with no retry end of its own. At a retry budget of 1 it spends the budget and ends the retry as
	// failed, with the first attempt superseded; at a budget of 2 it becomes the retry's second attempt, which the
	// reply's success marks recovered by that earlier reply.
	it.each([1, 2])(
		"gives a failure that settles while the recovering reply is delivered a retry of its own (retry budget %i)",
		async maxRetries => {
			const held = holdReplyDelivery("resp-retry");
			const { session, sessionManager, retryEndEvents, mock } = await startJobSession(
				{
					tools: [stubTool("probe")],
					mock: {
						responses: [
							{ throw: RETRIABLE_SERVER_ERROR },
							RETRY_CALLS_TOOL,
							{ throw: RETRIABLE_SERVER_ERROR },
							{ content: ["answered after the tool"], responseId: "resp-after-tool" },
						],
					},
					retry: { "retry.maxRetries": maxRetries },
				},
				held.extension,
			);
			const prompting = session.prompt("Recover, call a tool, then fail once more");
			await held.heard;
			// The next request fails while the reply is still held: that failure opens a retry, or joins or ends the
			// retry the reply answers.
			await sessionEvent(session, event => event.type === "auto_retry_start" || event.type === "auto_retry_end");
			held.release();
			await prompting;
			const outcome = await settledWithin(session.waitForIdle());

			expect({
				outcome,
				calls: mock.calls.length,
				ends: outcomes(retryEndEvents),
				memory: recoveries(sessionManager),
				lastReply: lastReply(session),
			}).toEqual({
				outcome: "idle",
				calls: 4,
				ends: [
					{ success: true, attempt: 1 },
					{ success: true, attempt: 1 },
				],
				memory: ["resp-retry", "resp-after-tool"],
				lastReply: "resp-after-tool",
			});
		},
	);

	// Failure mode: an abort lands while observers still hear the reply recovering a retry; that retry publishes no
	// end, or two when both the abort and the dropped reply end it.
	it("ends a retry as cancelled when an abort supersedes its recovering reply while the reply is delivered", async () => {
		const held = holdReplyDelivery("resp-retry");
		const { session, retryEndEvents } = await startJobSession(
			{
				mock: {
					responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered"], responseId: "resp-retry" }],
				},
			},
			held.extension,
		);
		const prompting = session.prompt("Recover, then get interrupted").catch(() => {});
		await held.heard;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		held.release();
		await prompting;
		const outcome = await settledWithin(session.waitForIdle());

		expect({
			outcome,
			retrying: session.isRetrying,
			ends: retryEndEvents.map(({ success, attempt, finalError }) => ({ success, attempt, finalError })),
		}).toEqual({
			outcome: "idle",
			retrying: false,
			ends: [{ success: false, attempt: 1, finalError: "Retry cancelled" }],
		});
	});

	// Failure mode: the reply recovering a retry fails to save; that retry publishes no end, or never finishes ending
	// and the session never settles.
	it("ends a recovered retry once when its recovering reply fails to save", async () => {
		const { session, sessionManager, retryEndEvents } = start({
			mock: {
				responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered"], responseId: "resp-retry" }],
			},
			retry: { "features.unexpectedStopDetection": "none" },
		});
		const appendMessage = sessionManager.appendMessage.bind(sessionManager);
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role === "assistant" && message.responseId === "resp-retry") {
				throw new Error("transcript is not writable");
			}
			return appendMessage(message);
		});
		const outcome = await settledWithin(
			session.prompt("Recover, then fail to save the answer").then(() => session.waitForIdle()),
		);

		expect({ outcome, ends: outcomes(retryEndEvents), retrying: session.isRetrying }).toEqual({
			outcome: "idle",
			ends: [{ success: true, attempt: 1 }],
			retrying: false,
		});
	});

	// Failure mode: observers hear the reply recovering a retry slowly; `prompt()` returns, and the run ends, before
	// that retry's `auto_retry_end`.
	it("returns from prompt() and ends the run only after the retry its reply recovered has ended", async () => {
		const held = holdReplyDelivery("resp-retry");
		const { session, retryEndEvents } = await startJobSession(
			{
				mock: {
					responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered"], responseId: "resp-retry" }],
				},
			},
			held.extension,
		);
		const order: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end" || event.type === "agent_end") order.push(event.type);
		});
		const retryLoopEnded = loopsEnded(session, 2);
		const prompting = session.prompt("Recover while observers hear the answer slowly").then(() => {
			order.push("prompt returned");
		});
		await held.heard;
		await retryLoopEnded;
		// Without the defect nothing settles the prompt while the reply is held, so no event can say that it will not.
		await Promise.race([prompting, Bun.sleep(250)]);
		held.release();
		await prompting;
		const outcome = await settledWithin(session.waitForIdle());

		expect({ outcome, first: order[0], seen: order.toSorted(), ends: outcomes(retryEndEvents) }).toEqual({
			outcome: "idle",
			first: "auto_retry_end",
			seen: ["agent_end", "auto_retry_end", "prompt returned"],
			ends: [{ success: true, attempt: 1 }],
		});
	});

	// Failure mode: an abort lands while observers still hear the reply recovering a retry, and returns before that
	// retry ends: the retry the next prompt opens starts before the interrupted one has ended.
	it("ends a retry an abort interrupted before the next prompt's retry starts", async () => {
		const held = holdReplyDelivery("resp-retry");
		const { session } = await startJobSession(
			{
				mock: {
					responses: [
						{ throw: RETRIABLE_SERVER_ERROR },
						{ content: ["recovered"], responseId: "resp-retry" },
						{ throw: RETRIABLE_SERVER_ERROR },
						{ content: ["answered the next prompt"], responseId: "resp-next" },
					],
				},
			},
			held.extension,
		);
		const lifecycle: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") lifecycle.push("start");
			else if (event.type === "auto_retry_end") lifecycle.push(event.success ? "recovered" : `${event.finalError}`);
		});
		const prompting = session.prompt("Recover, then get interrupted").catch(() => {});
		await held.heard;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const nextRetryStarted = sessionEvent(session, event => event.type === "auto_retry_start");
		const asking = session.prompt("Ask again");
		await nextRetryStarted;
		held.release();
		await asking;
		await prompting;
		const outcome = await settledWithin(session.waitForIdle());

		expect({ outcome, lifecycle, lastReply: lastReply(session) }).toEqual({
			outcome: "idle",
			lifecycle: ["start", "Retry cancelled", "start", "recovered"],
			lastReply: "resp-next",
		});
	});

	// Failure mode: a retry recovers on a fallback whose reply calls a tool, observers hear that reply slowly, and the
	// primary's cooldown ends during the tool batch, so the turn end restores the primary. If the reply's success reads
	// which model served only after the reply is delivered, it credits the primary, and `retry_fallback_succeeded` never
	// fires.
	it("credits a recovering reply to the fallback that served it when the primary returns while the reply is delivered", async () => {
		const held = holdReplyDelivery("resp-retry");
		const routed = fallbackRoutes(
			[
				{ throw: "rate limit exceeded retry-after-ms=200" },
				{ content: ["answered on the primary"], responseId: "resp-primary" },
			],
			[RETRY_CALLS_TOOL],
		);
		const primaryAsked = Promise.withResolvers<void>();
		const primaryAnswers = Promise.withResolvers<void>();
		// The tool outlasts the primary's 200 ms cooldown on the session's virtual clock, so its turn end restores the
		// primary.
		const probe = stubTool("probe", async () => {
			await scheduler.wait(1_000);
			return { content: [{ type: "text", text: "ok" }] };
		});
		const { session, retryEndEvents } = await startJobSession(
			{
				tools: [probe],
				// The switch to the fallback re-resolves the active tools against the session's registry.
				toolRegistry: new Map([[probe.name, probe]]),
				streamFn: async (model, context, options) => {
					// The restored primary answers only after the retry has ended, so no later reply is credited first.
					if (routed.requested.length === 2) {
						primaryAsked.resolve();
						await primaryAnswers.promise;
					}
					return routed.streamFn(model, context, options);
				},
				retry: routed.retry,
			},
			held.extension,
		);
		const notices: string[] = [];
		const creditedAtEnd: { model: string | undefined; isFallback: boolean | undefined }[] = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_succeeded") notices.push(event.model);
			if (event.type === "auto_retry_end") {
				creditedAtEnd.push({
					model: session.servingModel?.modelIdentity,
					isFallback: session.servingModel?.isFallback,
				});
			}
		});
		const prompting = session.prompt("Fall back, then call a tool that outlasts the primary's cooldown");
		await held.heard;
		await primaryAsked.promise;
		const retryEnded = sessionEvent(session, event => event.type === "auto_retry_end");
		held.release();
		await retryEnded;
		primaryAnswers.resolve();
		await prompting;
		const outcome = await settledWithin(session.waitForIdle());

		expect({ outcome, requested: routed.requested, notices, creditedAtEnd, ends: outcomes(retryEndEvents) }).toEqual({
			outcome: "idle",
			requested: ["primary", "fallback", "primary"],
			notices: ["openai/gpt-5.5"],
			creditedAtEnd: [{ model: "openai/gpt-5.5", isFallback: true }],
			ends: [{ success: true, attempt: 1 }],
		});
	});

	// Failure mode: a fallback's recovering reply calls a tool, and its handling outlasts the next reply's: the tool's
	// turn end restores the primary, and the primary's reply settles first. The recovering reply's late settle then
	// records the fallback it read when it ended over the primary's newer attribution, so `servingModel` names the
	// fallback after the primary has answered.
	it("names the restored primary as serving when its reply settles before the fallback's recovering reply", async () => {
		const routed = fallbackRoutes(
			[
				{ throw: "rate limit exceeded retry-after-ms=200" },
				{ content: ["answered on the primary"], responseId: "resp-primary" },
			],
			[RETRY_CALLS_TOOL],
		);
		// The tool outlasts the primary's 200 ms cooldown on the session's virtual clock, so its turn end restores the
		// primary.
		const probe = stubTool("probe", async () => {
			await scheduler.wait(1_000);
			return { content: [{ type: "text", text: "ok" }] };
		});
		// Extensions hear `message_end` in emission order, so a slow extension cannot reorder the two settles; any other
		// await in the recovering reply's handling can (a refused fast mode's record), so the row holds the settle itself.
		const settle = TurnRecovery.prototype.onAssistantSettledSuccessfully;
		const primarySettled = Promise.withResolvers<void>();
		vi.spyOn(TurnRecovery.prototype, "onAssistantSettledSuccessfully").mockImplementation(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["onAssistantSettledSuccessfully"]>
		) {
			const [reply] = args;
			if (reply.responseId === "resp-retry") await primarySettled.promise;
			await settle.apply(this, args);
			if (reply.responseId === "resp-primary") primarySettled.resolve();
		});
		const { session, retryEndEvents } = await startJobSession({
			tools: [probe],
			// The switch to the fallback re-resolves the active tools against the session's registry.
			toolRegistry: new Map([[probe.name, probe]]),
			streamFn: routed.streamFn,
			retry: routed.retry,
		});
		await session.prompt("Fall back, then call a tool that outlasts the primary's cooldown");
		const outcome = await settledWithin(session.waitForIdle());
		const serving = session.servingModel;

		expect({
			outcome,
			requested: routed.requested,
			ends: outcomes(retryEndEvents),
			serving: { model: serving?.modelIdentity, isFallback: serving?.isFallback },
		}).toEqual({
			outcome: "idle",
			requested: ["primary", "fallback", "primary"],
			ends: [{ success: true, attempt: 1 }],
			serving: { model: "anthropic/claude-sonnet-4-5", isFallback: false },
		});
	});

	// Failure mode: a reply that took no retry settles after a later reply that took one. If the earlier reply reads who
	// served it only at its settle, it records the live model over the later reply's attribution: after the turn end
	// restored the primary, `servingModel` names the primary while the newest settled reply came from the fallback.
	it("keeps the newest reply's attribution when an earlier reply that took no retry settles after it", async () => {
		const routed = fallbackRoutes(
			[
				{ content: [{ type: "toolCall", name: "probe", arguments: {} }], responseId: "resp-first" },
				{ throw: "rate limit exceeded retry-after-ms=200" },
				{ content: ["answered on the primary"], responseId: "resp-primary" },
			],
			[RETRY_CALLS_TOOL],
		);
		// The tool outlasts the primary's 200 ms cooldown on the session's virtual clock, so the recovering reply's turn
		// end restores the primary.
		const probe = stubTool("probe", async () => {
			await scheduler.wait(1_000);
			return { content: [{ type: "text", text: "ok" }] };
		});
		const primaryAskedAgain = Promise.withResolvers<void>();
		const recoveringSettled = Promise.withResolvers<void>();
		const firstSettled = Promise.withResolvers<void>();
		let servingAfterFirst: { model: string | undefined; isFallback: boolean | undefined } | undefined;
		const settle = TurnRecovery.prototype.onAssistantSettledSuccessfully;
		vi.spyOn(TurnRecovery.prototype, "onAssistantSettledSuccessfully").mockImplementation(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["onAssistantSettledSuccessfully"]>
		) {
			const [reply] = args;
			// The first reply settles only after the recovering reply has settled and the primary was restored.
			if (reply.responseId === "resp-first")
				await Promise.all([recoveringSettled.promise, primaryAskedAgain.promise]);
			if (reply.responseId === "resp-primary") await firstSettled.promise;
			await settle.apply(this, args);
			if (reply.responseId === "resp-retry") recoveringSettled.resolve();
			if (reply.responseId === "resp-first") {
				servingAfterFirst = { model: this.servingModel?.modelIdentity, isFallback: this.servingModel?.isFallback };
				firstSettled.resolve();
			}
		});
		const { session } = await startJobSession({
			tools: [probe],
			// The switch to the fallback re-resolves the active tools against the session's registry.
			toolRegistry: new Map([[probe.name, probe]]),
			streamFn: (model, context, options) => {
				if (routed.requested.length === 3) primaryAskedAgain.resolve();
				return routed.streamFn(model, context, options);
			},
			retry: routed.retry,
		});
		await session.prompt("Call a tool, fall back, then call a tool that outlasts the primary's cooldown");
		const outcome = await settledWithin(session.waitForIdle());

		expect({ outcome, requested: routed.requested, servingAfterFirst }).toEqual({
			outcome: "idle",
			requested: ["primary", "primary", "fallback", "primary"],
			servingAfterFirst: { model: "openai/gpt-5.5", isFallback: true },
		});
	});

	// Failure mode: a job's usage-limit failure is still being booked while a prompt's run reaches the empty-stop cap;
	// the job's failure opens its retry before the capped stop is routed, and the cap ends that retry: the job's
	// failure is never retried. Or the cap, which then caps no retry saga, publishes an end without a saga number
	// after the job's retry started, so a consumer takes it for the end of the job's retry.
	it("retries a job's failure that opened its retry while a prompt's run was at the empty-stop cap, and numbers the cap's end as its own", async () => {
		harness.auth.keys.removeRuntime("anthropic");
		await harness.auth.credentials.set("anthropic", [
			{ type: "api_key", key: "anthropic-key-1" },
			{ type: "api_key", key: "anthropic-key-2" },
		]);
		const { session, retryEndEvents, mock, deliverJob, holdRetryContinuation, prompt } = await startJobSession({
			mock: {
				responses: [
					{ throw: RATE_LIMIT_ERROR },
					EMPTY_STOP,
					EMPTY_STOP,
					EMPTY_STOP,
					EMPTY_STOP,
					{ content: ["answered the job"], responseId: "resp-job" },
				],
			},
		});
		const limits = harness.registry.authStorage.limits;
		const markReached = limits.markReached.bind(limits);
		const booking = Promise.withResolvers<void>();
		const booked = Promise.withResolvers<void>();
		vi.spyOn(limits, "markReached").mockImplementation(async (...args) => {
			booking.resolve();
			await booked.promise;
			return markReached(...args);
		});
		const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
		const routing = Promise.withResolvers<void>();
		const routed = Promise.withResolvers<void>();
		let loopEnds = 0;
		const starts: (number | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") starts.push(event.saga);
		});
		// The job's loop end is the first; the prompt's fourth empty stop, the capped one, is the fifth.
		vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (
			this: GoalRuntime,
			...args: Parameters<GoalRuntime["onAgentEnd"]>
		) {
			if (++loopEnds === 5) {
				routing.resolve();
				await routed.promise;
			}
			return onAgentEnd.apply(this, args);
		});
		const delivered = deliverJob();
		await booking.promise;
		const prompting = prompt(JOB_PROMPT);
		await routing.promise;
		const continuation = holdRetryContinuation();
		booked.resolve();
		await continuation.held;
		const capped = sessionEvent(session, event => event.type === "auto_retry_end" && !event.success);
		routed.resolve();
		await capped;
		await nextTick();
		continuation.release();
		await prompting;
		await delivered;

		expect({
			calls: mock.calls.length,
			starts,
			ends: retryEndEvents.map(({ saga, success, attempt }) => ({ saga, success, attempt })),
			lastReply: lastReply(session),
		}).toEqual({
			calls: 6,
			starts: [1],
			ends: [
				{ saga: 2, success: false, attempt: 3 },
				{ saga: 1, success: true, attempt: 1 },
			],
			lastReply: "resp-job",
		});
	});

	it("ends a retry cancelled on its own while the continuation is queued, without dispatching it", async () => {
		const { session, agent, mock, retryEndEvents, prompt, holdRetryContinuation } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["answered the next prompt"] }] },
		});
		const continuation = holdRetryContinuation();
		const retrying = session.prompt("Cancel the queued retry");
		await continuation.held;
		session.abortRetry();
		continuation.release();
		await retrying;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(retryEndEvents.splice(0)).toEqual([
			expect.objectContaining({ attempt: 1, success: false, finalError: "Retry cancelled" }),
		]);

		await prompt("Ask a new question");
		expect(agent.state.messages.at(-1)).toMatchObject({
			content: [{ type: "text", text: "answered the next prompt" }],
		});
		expect(retryEndEvents).toEqual([]);
	});

	it("ends a retry cancelled during its start notification without waiting or retrying", async () => {
		const { session, mock, retryEndEvents, schedulerWait } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["must not be requested"] }] },
		});
		session.subscribe(event => {
			if (event.type === "auto_retry_start") session.abortRetry();
		});
		await session.prompt("Cancel as the retry is announced");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		// No backoff was slept once the cancel arrived.
		expect(schedulerWait.mock.calls.some(([delayMs]) => delayMs > 1)).toBe(false);
		expect(retryEndEvents).toEqual([
			expect.objectContaining({ attempt: 1, success: false, finalError: "Retry cancelled" }),
		]);
	});

	/** Where `session.abortRetry()` lands among the retry policy's own awaits, and so which check ends the retry. */
	const policyCancels = [
		{ seam: "start", where: "as its start is announced" },
		{ seam: "key", where: "while the Fast degrade looks up the Standard tier's key" },
		{ seam: "backoff", where: "during its backoff" },
	] as const;

	// Failure mode: a cancel that lands while the retry policy awaits ends the retry, and the policy reports no retry. A
	// failed Fireworks Fast turn asks the policy twice, for the Fast degrade and then for the retryable error, so the
	// second call opens a new retry of the failure the user cancelled and sends it again.
	it.each(policyCancels)("retries no Fast-tier failure whose retry was cancelled $where", async ({ seam }) => {
		const fast = getBundledModel("fireworks", "kimi-k3-fast")!;
		const standard = getBundledModel("fireworks", "kimi-k3")!;
		harness.auth.keys.setRuntime(fast.provider, "fireworks-test-key");
		const lookingUp = Promise.withResolvers<void>();
		const lookedUp = Promise.withResolvers<void>();
		const getApiKey = harness.registry.getApiKey.bind(harness.registry);
		// The Standard tier finds no key, so the degrade switches nothing and the failure waits out a same-model backoff.
		vi.spyOn(harness.registry, "getApiKey").mockImplementation(async (model, ...rest) => {
			if (model.id !== standard.id) return getApiKey(model, ...rest);
			lookingUp.resolve();
			await lookedUp.promise;
			return undefined;
		});
		const { session, mock, retryEndEvents, holdBackoffs } = start({
			model: fast,
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["must not be requested"] }] },
		});
		const sagas = trackRetrySagas(session);
		const backoff = holdBackoffs(5);
		if (seam === "start") {
			let starts = 0;
			session.subscribe(event => {
				if (event.type === "auto_retry_start" && ++starts === 1) session.abortRetry();
			});
		}
		const prompting = session.prompt("Fail on the Fast tier");
		await lookingUp.promise;
		if (seam === "key") session.abortRetry();
		lookedUp.resolve();
		if (seam === "backoff") {
			await backoff.held;
			session.abortRetry();
		}
		backoff.release();
		await prompting;
		await session.waitForIdle();

		expect({
			calls: mock.calls.length,
			sagas: sagas.map(({ type, saga }) => ({ type, saga })),
			ends: sagaOutcomes(retryEndEvents),
		}).toEqual({
			calls: 1,
			sagas: [
				{ type: "auto_retry_start", saga: 1 },
				{ type: "auto_retry_end", saga: 1 },
			],
			ends: [{ saga: 1, success: false, attempt: 1, finalError: "Retry cancelled" }],
		});
	});

	it("one cancel stops a retried request in flight and ends the retry", async () => {
		const inFlight = Promise.withResolvers<void>();
		const { session, agent, mock, retryEndEvents, prompt } = start({
			retry: { "retry.maxRetries": 3 },
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					() => {
						inFlight.resolve();
						return { content: ["must not finish"], delayMs: 60_000 };
					},
					{ content: ["answered the next prompt"] },
				],
			},
		});
		const retrying = session.prompt("Cancel while the retried request is in flight");
		await inFlight.promise;
		session.abortRetry();
		await retrying;
		await session.waitForIdle();
		expect(session.isStreaming).toBe(false);
		expect(mock.calls).toHaveLength(2);
		expect(retryEndEvents.splice(0)).toEqual([
			expect.objectContaining({ attempt: 1, success: false, finalError: "Retry cancelled" }),
		]);

		await prompt("Ask a new question");
		expect(agent.state.messages.at(-1)).toMatchObject({
			content: [{ type: "text", text: "answered the next prompt" }],
		});
		expect(retryEndEvents).toEqual([]);
	});

	it.each(["before dispatch", "in flight"])("ends a retry cancelled %s before the next prompt", async phase => {
		const retryReady = Promise.withResolvers<void>();
		const inFlightResponse = () => {
			retryReady.resolve();
			return { content: ["cancelled retry"], delayMs: 60_000 };
		};
		const beforeDispatch = phase === "before dispatch";
		const { session, agent, mock, retryEndEvents, prompt, schedulerWait } = start({
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					...(beforeDispatch ? [] : [inFlightResponse]),
					{ content: ["answered the next prompt"] },
				],
			},
		});
		if (beforeDispatch) {
			const advanceClock = schedulerWait.getMockImplementation()!;
			schedulerWait.mockImplementation((delayMs, options) => {
				// Hold the scheduled continuation after the retry backoff has elapsed.
				if (delayMs !== 1) return advanceClock(delayMs, options);
				retryReady.resolve();
				return abortableDelay(60_000, undefined, options);
			});
		}
		const interruptedPrompt = session.prompt("Cancel while the provider is retrying");
		await retryReady.promise;
		expect(mock.calls).toHaveLength(beforeDispatch ? 1 : 2);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await interruptedPrompt;
		expect(retryEndEvents.splice(0)).toEqual([
			expect.objectContaining({ attempt: 1, success: false, finalError: "Retry cancelled" }),
		]);

		await prompt("Ask a new question");
		expect(agent.state.messages.at(-1)).toMatchObject({
			content: [{ type: "text", text: "answered the next prompt" }],
		});
		expect(retryEndEvents).toEqual([]);
	});

	it("collapses exhausted retries into one terminal error naming the spent budget", async () => {
		const { sessionManager, mock, retryEndEvents, prompt } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }] },
		});
		vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_000);
		await prompt("Exhaust retry attempts");

		const supersededMarker = { status: "superseded", attempt: 1 };
		expect(mock.calls).toHaveLength(2);
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: false, attempt: 1 })]);
		expect(retryEndEvents[0].retryErrors).toEqual([
			expect.objectContaining({ retryRecovery: expect.objectContaining(supersededMarker) }),
		]);
		const errors = errorEntries(sessionManager).map(candidate => candidate.message);
		expect(errors).toHaveLength(2);
		const [superseded, terminal] = errors;
		expect(superseded.retryRecovery).toMatchObject(supersededMarker);
		expect(resolveAssistantErrorPresentation(superseded)).toEqual({ kind: "none" });
		expect(terminal.retryRecovery).toBeUndefined();
		const text = `Retry budget exhausted after 1 retry: ${RETRIABLE_SERVER_ERROR}`;
		expect(terminal.errorMessage).toBe(text);
		expect(resolveAssistantErrorPresentation(terminal)).toEqual({ kind: "full", text, isError: true });
		expect(sessionManager.buildSessionContext().messages.map(message => message.role)).toEqual(["user"]);
	});

	const sonnetToGpt = { primary: sonnet(), fallback: getBundledModel("openai", "gpt-5.5")! };
	const codex = {
		primary: getBundledModel("openai-codex", "gpt-6-astra")!,
		fallback: getBundledModel("openai-codex", "gpt-6.1-sol")!,
	};
	const thinking: MockResponse["content"] = [{ type: "thinking", thinking: "partial plan for the edit" }];
	const drop: MockResponse = { content: thinking, stopReason: "error", errorMessage: SOCKET_CLOSE_MID_STREAM };
	const bareDrop: MockResponse = { stopReason: "error", errorMessage: SOCKET_CLOSE_MID_STREAM };
	const steer: MockResponse = { content: thinking, stopReason: "error", errorMessage: CODEX_STEER_REJECTION };
	// The Codex provider classifies the in-band truncation frame as transient.
	const truncation = (content?: MockResponse["content"]): MockResponse => ({
		content,
		stopReason: "error",
		errorMessage: CODEX_UPSTREAM_TRUNCATION,
		errorId: AIError.create(AIError.Flag.Transient),
	});
	type Route = "primary" | "fallback";

	// A transport drop, gateway truncation, or Codex steering rejection after streamed reasoning
	// says nothing about model health, so the first attempt replays the primary; the chain
	// applies once that same-model retry is spent or unavailable (`maxRetries: 0`). A drop with
	// no streamed progress switches routes immediately.
	it.each<[string, typeof codex, MockResponse[], number, Route[]]>([
		["socket drop after reasoning retries the same model", sonnetToGpt, [drop], 2, ["primary"]],
		["second socket drop falls through to the chain", sonnetToGpt, [drop, drop], 2, ["primary", "fallback"]],
		["socket drop with no same-model budget uses the chain", sonnetToGpt, [drop], 0, ["fallback"]],
		["socket drop with no streamed content falls back immediately", sonnetToGpt, [bareDrop], 2, ["fallback"]],
		["Codex steering rejection retries the same model", codex, [steer], 2, ["primary"]],
		["Codex steering rejection with no same-model budget uses the chain", codex, [steer], 0, ["fallback"]],
		[
			"Codex gateway truncation after reasoning retries the same model",
			codex,
			[truncation(thinking)],
			2,
			["primary"],
		],
		[
			"second Codex gateway truncation falls through to the chain",
			codex,
			[truncation(thinking), truncation(thinking)],
			2,
			["primary", "fallback"],
		],
		[
			"Codex gateway truncation with no streamed content falls back immediately",
			codex,
			[truncation()],
			2,
			["fallback"],
		],
	])("%s", async (_title, models, failures, maxRetries, retryRoutes) => {
		const routes: Record<Route, string> = {
			primary: `${models.primary.provider}/${models.primary.id}`,
			fallback: `${models.fallback.provider}/${models.fallback.id}`,
		};
		harness.auth.keys.setRuntime(models.primary.provider, "primary-test-key");
		harness.auth.keys.setRuntime(models.fallback.provider, "fallback-test-key");
		const script = [...failures, { content: ["recovered"] }].values();
		const mocks = {
			[routes.primary]: createMockModel({
				id: models.primary.id,
				provider: models.primary.provider,
				responses: script,
			}),
			[routes.fallback]: createMockModel({
				id: models.fallback.id,
				provider: models.fallback.provider,
				responses: script,
			}),
		};
		const requestedModels: string[] = [];
		const { session, sessionManager, prompt } = start({
			model: models.primary,
			streamFn: (model, context, options) => {
				const route = `${model.provider}/${model.id}`;
				requestedModels.push(route);
				return mocks[route].stream(model, context, options);
			},
			retry: {
				"retry.maxRetries": maxRetries,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [routes.fallback] },
			},
		});
		const fallbackEvents: AgentSessionEvent[] = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
		});
		await prompt("Trigger a socket drop");

		expect(requestedModels).toEqual([routes.primary, ...retryRoutes.map(route => routes[route])]);
		expect(fallbackEvents).toHaveLength(retryRoutes.includes("fallback") ? 1 : 0);
		expectAssistantText(sessionManager, "recovered");
		const errors = errorEntries(sessionManager).map(candidate => candidate.message);
		const expectedRecovery = retryRoutes.map(route => (route === "primary" ? "plain" : "model"));
		expect(errors.map(message => message.retryRecovery?.recovery)).toEqual(expectedRecovery);
		const last = errors.at(-1)!;
		const recoveredOn = new RegExp(
			`^${RegExp.escape(last.errorMessage!.slice(0, 20))}.* — recovered on ${RegExp.escape(routes.fallback)}$`,
		);
		expect(resolveAssistantErrorPresentation(last)).toMatchObject({
			kind: "compact-recovered",
			isError: false,
			...(retryRoutes.at(-1) === "fallback" && { text: expect.stringMatching(recoveredOn) }),
		});
	});

	it("does not replay a Codex gateway truncation after visible text", async () => {
		const routes = [codex.primary, codex.fallback].map(model => `${model.provider}/${model.id}`);
		harness.auth.keys.setRuntime(codex.primary.provider, "primary-test-key");
		const mock = createMockModel({
			id: codex.primary.id,
			provider: codex.primary.provider,
			responses: [truncation(["The answer is"]), { content: ["replayed"] }],
		});
		const requestedModels: string[] = [];
		const { sessionManager, prompt } = start({
			model: codex.primary,
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				return mock.stream(model, context, options);
			},
			retry: {
				"retry.maxRetries": 2,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [routes[1]] },
			},
		});
		await prompt("Trigger a truncation after text");

		expect(requestedModels).toEqual([routes[0]]);
		const errors = errorEntries(sessionManager).map(candidate => candidate.message);
		expect(errors).toHaveLength(1);
		expect(errors[0].content).toEqual([expect.objectContaining({ type: "text", text: "The answer is" })]);
	});

	const recovered = (note: string, model?: string): AssistantRetryRecovery => ({
		kind: "auto-retry",
		status: "recovered",
		attempt: 1,
		recoveredAt: "2026-07-04T00:00:00.000Z",
		recovery: "model",
		note,
		supersededBy: model === undefined ? undefined : { timestamp: 2, provider: "test", model },
	});
	const modelNote = "rate-limited; switched model; retried";
	const longModel = "backup-with-a-long-model-identifier-".repeat(4);
	it.each<[string, string | undefined, AssistantRetryRecovery, Record<string, unknown>]>([
		[
			"older entry without reason or replacement keeps its note",
			undefined,
			recovered(modelNote),
			{ text: modelNote },
		],
		[
			"model recovery without error text keeps its saved reason",
			undefined,
			recovered(modelNote, "backup"),
			{ text: `${modelNote} — recovered on test/backup` },
		],
		[
			"error stays visible when the model identifier needs truncation",
			"503 upstream unavailable",
			recovered("switched model; retried", longModel),
			{
				text: expect.stringContaining("503 upstream unavailable — recovered on test/backup"),
				outcome: `recovered on test/${longModel}`,
			},
		],
	])("presentation: %s", (_title, errorMessage, retryRecovery, expected) => {
		const message = assistantMessage(sonnet(), [], { stopReason: "error", errorMessage, retryRecovery });
		expect(resolveAssistantErrorPresentation(message)).toMatchObject({
			kind: "compact-recovered",
			isError: false,
			...expected,
		});
	});

	it("presentation: maps unrecovered errors and silent aborts", () => {
		const error = assistantMessage(sonnet(), [], { stopReason: "error", errorMessage: "503 service unavailable" });
		expect(resolveAssistantErrorPresentation(error)).toEqual({
			kind: "full",
			text: "503 service unavailable",
			isError: true,
		});
		const abort = assistantMessage(sonnet(), [], { stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER });
		expect(resolveAssistantErrorPresentation(abort)).toEqual({ kind: "none" });
	});

	const sagaOutcomes = (events: AutoRetryEndEvent[]) =>
		events.map(({ saga, success, attempt, finalError }) => ({ saga, success, attempt, finalError }));

	// A recovered job's backoff must stop because its agent_end maintenance holds prompt() and abort.
	it("settles a prompt and an abort when a prompt's reply recovers a job's retry during its backoff", async () => {
		const { session, mock, retryEndEvents, deliverJob, prompt, holdBackoffs } = await startJobSession({
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["answered the prompt"], responseId: "resp-prompt" },
				],
			},
			retry: { "retry.baseDelayMs": 8_000, "retry.maxDelayMs": 60_000 },
		});
		const backoff = holdBackoffs(8_000);
		const delivered = deliverJob();
		try {
			await backoff.held;
			const promptOutcome = await settledWithin(prompt(JOB_PROMPT));
			const abortOutcome = await settledWithin(session.abort());
			expect({ promptOutcome, abortOutcome, calls: mock.calls.length, ends: sagaOutcomes(retryEndEvents) }).toEqual({
				promptOutcome: "idle",
				abortOutcome: "idle",
				calls: 2,
				ends: [{ saga: 1, success: true, attempt: 1, finalError: undefined }],
			});
		} finally {
			backoff.release();
			await delivered;
		}
	});

	// A reply that took the job's retry already handled its failure; an error tail would publish a stale stop.
	it("gives a job's run no error tail when a prompt's reply takes its retry while the failed attempt is saved", async () => {
		const stops: (string | undefined)[] = [];
		const { session, retryEndEvents, deliverJob, prompt } = await startJobSession(
			{
				mock: {
					responses: [
						{ throw: RETRIABLE_SERVER_ERROR },
						{ content: ["answered the prompt"], responseId: "resp-prompt" },
					],
				},
			},
			pi => {
				pi.on("session_stop", event => {
					const last = event.last_assistant_message;
					stops.push(last?.role === "assistant" ? (last.responseId ?? last.errorMessage) : last?.role);
				});
			},
		);
		const persist = TurnRecovery.prototype.persistTerminalEmptyErrorTurn;
		const saving = Promise.withResolvers<void>();
		const saved = Promise.withResolvers<void>();
		let held = false;
		vi.spyOn(TurnRecovery.prototype, "persistTerminalEmptyErrorTurn").mockImplementation(async function (
			this: TurnRecovery,
			message: AssistantMessage,
		) {
			if (message.stopReason === "error" && !held) {
				held = true;
				saving.resolve();
				await saved.promise;
			}
			return persist.call(this, message);
		});
		const errorTails = vi.spyOn(TurnRecovery.prototype, "onErrorSettledWithoutRetry");
		const delivered = deliverJob();
		try {
			await saving.promise;
			const taken = sessionEvent(session, event => event.type === "auto_retry_end");
			const prompting = prompt(JOB_PROMPT);
			await taken;
			saved.resolve();
			await prompting;
		} finally {
			saved.resolve();
			await delivered;
		}
		await session.waitForIdle();

		// Every loop end passes through the failure tail's last step; only a failed reply's means the run took that tail.
		const failedTails = errorTails.mock.calls.filter(([message]) => message.stopReason === "error").length;
		expect({ stops, errorTails: failedTails, ends: sagaOutcomes(retryEndEvents) }).toEqual({
			stops: ["resp-prompt"],
			errorTails: 0,
			ends: [{ saga: 1, success: true, attempt: 1, finalError: undefined }],
		});
	});

	/**
	 * Holds the usage preflight of the next continuation after `arm()`: the continuation has been admitted and waits
	 * there, before its provider call, until `release()`. Settles `held` with the session's `TurnRecovery`.
	 */
	function holdNextPreflight() {
		const held = Promise.withResolvers<TurnRecovery>();
		const released = Promise.withResolvers<void>();
		let armed = false;
		const preflight = TurnRecovery.prototype.maybeApplyUsageAwareFallback;
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["maybeApplyUsageAwareFallback"]>
		) {
			if (armed) {
				armed = false;
				held.resolve(this);
				await released.promise;
			}
			return preflight.apply(this, args);
		});
		return { arm: () => void (armed = true), held: held.promise, release: () => released.resolve() };
	}

	/** A session whose failed prompt retries, with the retry's continuation held in the usage preflight. */
	function startWithHeldRetryPreflight() {
		const created = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["sent after the saga ended"] }] },
			retry: { "retry.usageAwareFallback": true },
		});
		const preflight = holdNextPreflight();
		created.session.subscribe(event => {
			if (event.type === "auto_retry_start") preflight.arm();
		});
		return { ...created, preflight };
	}

	// Failure mode: the retry's continuation is admitted, then waits in the session's usage preflight, and a prior
	// run's maintenance ends the saga meanwhile. Nothing checks the saga again before the provider call, so a retry whose
	// saga has ended still sends a request.
	it("sends no request for a retry whose saga ended while its continuation waited in the usage preflight", async () => {
		const { session, mock, retryEndEvents, preflight } = startWithHeldRetryPreflight();
		const prompting = session.prompt("Fail once");
		const recovery = await preflight.held;
		const failure = assistantMessage(sonnet(), [], { stopReason: "error", errorMessage: "a prior run's failure" });
		const noCompaction = { continuationScheduled: false } as RecoveryCompactionResult;
		await recovery.onErrorSettledWithoutRetry(failure, noCompaction, recovery.retrySaga);
		preflight.release();
		await prompting;
		await session.waitForIdle();

		expect({ calls: mock.calls.length, ends: sagaOutcomes(retryEndEvents) }).toEqual({
			calls: 1,
			ends: [{ saga: 1, success: false, attempt: 1, finalError: "a prior run's failure" }],
		});
	});

	// Failure mode: a cancel while the retry's continuation waits in the usage preflight sets the saga's cancel flag but
	// leaves it open (no request is streaming, so no session abort runs). Without a check at dispatch, the cancelled
	// retry still sends its request.
	it("sends no request for a retry cancelled while its continuation waited in the usage preflight", async () => {
		const { session, mock, retryEndEvents, preflight } = startWithHeldRetryPreflight();
		const prompting = session.prompt("Fail once");
		await preflight.held;
		session.abortRetry();
		preflight.release();
		await prompting;
		await session.waitForIdle();

		expect({ calls: mock.calls.length, ends: sagaOutcomes(retryEndEvents) }).toEqual({
			calls: 1,
			ends: [{ saga: 1, success: false, attempt: 1, finalError: "Retry cancelled" }],
		});
	});

	// Guards the scope of the dispatch check: `shouldContinue` admits a continuation, and the queued drain's reads
	// `isStreaming`, which the continuation's own in-flight bracket makes true before its provider call. Checking it
	// again at dispatch would drop every queued drain.
	it("answers a steer queued on an idle session", async () => {
		const { session, mock, agent } = start({
			messages: [
				{ role: "user", content: "hello", timestamp: Date.now() },
				assistantMessage(sonnet(), [{ type: "text", text: "hi" }]),
			],
			mock: { responses: [{ content: ["answered the steer"] }] },
		});
		await session.steer("Pick this up");
		await session.waitForIdle();

		expect({ calls: mock.calls.length, last: agent.state.messages.at(-1) }).toMatchObject({
			calls: 1,
			last: { role: "assistant", content: [{ type: "text", text: "answered the steer" }] },
		});
	});

	// Failure mode: a retry's request stops aborted with output, which neither retries nor takes the saga: the retry's
	// wait is released and its saga stays open. A manual retry then replaces that saga without its end, and every
	// consumer keyed by saga keeps that retry's window open.
	it("ends a retry whose start was published when a manual retry replaces it", async () => {
		const { session, mock, retryEndEvents, prompt } = start({
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["cut short"], stopReason: "aborted" },
					{ content: ["answered after the manual retry"] },
				],
			},
		});
		const events = trackRetrySagas(session);
		await prompt("Fail, then stop short");
		const retried = await session.retry();
		await session.waitForIdle();

		expect({
			retried,
			calls: mock.calls.length,
			windowOpen: retryWindowOpen(events),
			violations: retrySagaViolations(events),
			ends: sagaOutcomes(retryEndEvents),
		}).toEqual({
			retried: true,
			calls: 3,
			windowOpen: false,
			violations: [],
			ends: [{ saga: 1, success: false, attempt: 1, finalError: "Retry cancelled" }],
		});
	});

	// Turn observers run caller code before the request streams, so abortRetry cancels the saga without a session abort.
	it("sends no request for a retry its turn observer cancelled as the continuation started", async () => {
		const { session, mock, retryEndEvents } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["sent after the cancel"] }] },
		});
		let retrying = false;
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retrying = true;
		});
		// No finish callback, so no open observation keeps the retry's continuation from calling the observer.
		session.setIrcWakeTurnObserver(() => {
			if (retrying) session.abortRetry();
			return undefined;
		});
		await session.prompt("Fail once");
		await session.waitForIdle();

		expect({ calls: mock.calls.length, ends: sagaOutcomes(retryEndEvents) }).toEqual({
			calls: 1,
			ends: [{ saga: 1, success: false, attempt: 1, finalError: "Retry cancelled" }],
		});
	});

	/** One family of `auto_retry_end` publishers, reached by a prompt's run. */
	interface HeldEndCase {
		family: string;
		responses: MockHandler[];
		retry?: Record<string, unknown>;
		/** Cancel the retry as its start is published, so the policy publishes the cancelled end. */
		cancelOnStart?: boolean;
		end: { success: boolean; attempt: number; finalError?: string };
	}
	const heldEndCases: HeldEndCase[] = [
		{
			family: "the error tail",
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { throw: "unrecoverable model quirk" }],
			end: { success: false, attempt: 1 },
		},
		{
			family: "an exhausted retry's close",
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }],
			end: { success: false, attempt: 1 },
		},
		{
			family: "the empty-stop cap",
			responses: [EMPTY_STOP, EMPTY_STOP, EMPTY_STOP, EMPTY_STOP],
			end: { success: false, attempt: 3 },
		},
		{
			family: "a cancelled retry",
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["must not be requested"] }],
			cancelOnStart: true,
			end: { success: false, attempt: 1, finalError: "Retry cancelled" },
		},
	];

	// Failure mode: an extension still hears a failed retry's end when the user aborts. The end is published from the
	// run's end handling, which the abort waits for, so an end that waits for that extension holds the abort until the
	// extension returns or its handler budget runs out.
	it.each(heldEndCases)(
		"settles an abort while an extension still hears the failed end of $family",
		async ({ responses, retry, cancelOnStart, end }) => {
			const endHeard = Promise.withResolvers<void>();
			const endReleased = Promise.withResolvers<void>();
			const { session, retryEndEvents } = await startJobSession({ mock: { responses }, retry }, pi => {
				pi.on("auto_retry_end", async event => {
					if (event.success) return;
					endHeard.resolve();
					await endReleased.promise;
				});
			});
			if (cancelOnStart) {
				session.subscribe(event => {
					if (event.type === "auto_retry_start") session.abortRetry();
				});
			}
			const prompting = session.prompt("Fail, then abort while the failed end is heard").catch(() => {});
			try {
				await endHeard.promise;
				const abortOutcome = await settledWithin(session.abort());

				expect({ abortOutcome, ends: retryEndEvents }).toMatchObject({ abortOutcome: "idle", ends: [end] });
			} finally {
				endReleased.resolve();
				await prompting;
			}
		},
	);
});
