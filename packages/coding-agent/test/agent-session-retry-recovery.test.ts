import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setTimeout as abortableDelay } from "node:timers/promises";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import {
	type ApiKey,
	type AssistantRetryRecovery,
	type SimpleStreamOptions,
	streamSimple,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-render-helpers";
import { MEMORY_PUBLICATION_REFUSAL } from "@oh-my-pi/pi-coding-agent/memory-backend/publication";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, type SessionOptions, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { refuseFirstPreparation } from "../../agent/test/helpers/queued-message-preparation";
import { refusalRows, refusingAdmission } from "../../ai/test/helpers/refusing-admission";
import { collectRetries } from "./helpers/queued-message-fixtures";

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
		/** The person's prompt: outside input, which after an accepted refusal still starts a run. */
		const prompt = async (text: string) => {
			await created.session.prompt(text, { origin: "outside" });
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
		return { ...created, sessionManager, retryEndEvents, prompt, schedulerWait, holdRetryContinuation };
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
	 * Holds the first save of a retry's recovery until the session emits the event `until` accepts: a retry's end still
	 * being recorded when a later reply, failure or retry happens.
	 */
	function holdFirstRecoveryUntil(
		session: AgentSession,
		sessionManager: SessionManager,
		until: (event: AgentSessionEvent) => boolean,
	): void {
		const seen = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (until(event)) seen.resolve();
		});
		let held = false;
		const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
		vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
			if (!held) {
				held = true;
				await seen.promise;
			}
			await rewriteEntries();
		});
	}

	/** Each failed entry's recovery: the response id of the reply that recovered it, or its status. */
	const recoveries = (manager: SessionManager) =>
		errorEntries(manager).map(({ message }) => {
			const recovery = message.retryRecovery;
			return recovery?.status === "recovered" ? recovery.supersededBy?.responseId : recovery?.status;
		});

	const reopened = async (sessionManager: SessionManager) => {
		const reloaded = await SessionManager.open(
			sessionManager.getSessionFile()!,
			harness.dir.join("sessions"),
			undefined,
			{
				suppressBreadcrumb: true,
			},
		);
		harness.defer(() => reloaded.close());
		return reloaded;
	};

	const RETRY_CALLS_TOOL = {
		content: [{ type: "toolCall", name: "probe", arguments: {} }],
		responseId: "resp-retry",
	} as const;

	// Failure mode: the retry's reply calls a tool, and the reply to the next request completes while the retry's end is
	// still being recorded: the retry ends a second time, and that end rewrites the recovered attempt to name the later
	// reply, in memory and on disk.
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
		holdFirstRecoveryUntil(
			session,
			sessionManager,
			event =>
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.responseId === "resp-after-tool",
		);
		await prompt("Recover, then call a tool");
		const marker = retryEndEvents[0]?.retryErrors?.[0]?.retryRecovery;

		expect({
			ends: retryEndEvents.map(event => ({ success: event.success, attempt: event.attempt })),
			recoveredBy: recoveries(sessionManager),
			memory: errorEntries(sessionManager)[0]?.message.retryRecovery,
			disk: errorEntries(await reopened(sessionManager))[0]?.message.retryRecovery,
		}).toEqual({ ends: [{ success: true, attempt: 1 }], recoveredBy: ["resp-retry"], memory: marker, disk: marker });
	});

	// Failure mode: a new failure ends while a recovered retry's end is still being recorded: it counts against the spent
	// retry's budget and is never retried, and the end of that exhausted retry rewrites the first, recovered attempt as
	// superseded on disk.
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
		holdFirstRecoveryUntil(
			session,
			sessionManager,
			event =>
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "error" &&
				++failures === 2,
		);
		await prompt("Recover, call a tool, then fail again");

		expect({
			calls: mock.calls.length,
			ends: retryEndEvents.map(event => ({ success: event.success, attempt: event.attempt })),
			memory: recoveries(sessionManager),
			disk: recoveries(await reopened(sessionManager)),
		}).toEqual({
			calls: 4,
			ends: [
				{ success: true, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: ["resp-retry", "resp-after-failure"],
			disk: ["resp-retry", "resp-after-failure"],
		});
	});

	// Failure mode: a retry that starts while an earlier recovered retry's end is still being recorded shares that
	// retry's state, which the earlier end then resets: the session reports no retry while the new retry's request is
	// open, and the prompt is left to other waits.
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
		holdFirstRecoveryUntil(session, sessionManager, event => event.type === "auto_retry_start" && ++starts === 2);
		let settled = false;
		const prompting = session.prompt("Recover, call a tool, then fail again").then(() => {
			settled = true;
		});
		await reached.promise;
		while (retryEndEvents.length === 0) {
			const nextImmediate = Promise.withResolvers<void>();
			setImmediate(nextImmediate.resolve);
			await nextImmediate.promise;
		}
		// The earlier retry has ended; let what its end released run before reading the session.
		const drained = Promise.withResolvers<void>();
		setImmediate(drained.resolve);
		await drained.promise;
		const whileOpen = { retrying: session.isRetrying, settled };
		answer.resolve();
		await prompting;
		await session.waitForIdle();

		expect({
			whileOpen,
			ends: retryEndEvents.map(event => ({ success: event.success, attempt: event.attempt })),
			recoveredBy: recoveries(sessionManager),
			last: session.agent.state.messages.at(-1),
		}).toMatchObject({
			whileOpen: { retrying: true, settled: false },
			ends: [
				{ success: true, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			recoveredBy: ["resp-retry", "resp-after-failure"],
			last: { content: [{ type: "text", text: "answered the new retry" }] },
		});
	});

	// Failure mode: a run no prompt started (a background job's result) ends its retry on a failure the retry cannot
	// recover while an observer still hears of that end, and a prompt that starts and fails meanwhile records its failed
	// attempt where that end then clears it: the prompt's retry recovers, but its failed attempt is never marked recovered.
	it("marks a prompt's failure recovered when the prompt started while an earlier retry's failed end was heard", async () => {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const endReached = Promise.withResolvers<void>();
		const releaseHandler = Promise.withResolvers<void>();
		const extensionRunner = await harness.extensions(pi => {
			pi.on("auto_retry_end", async event => {
				if (event.success) return;
				endReached.resolve();
				await releaseHandler.promise;
			});
		}, sessionManager);
		const { session, retryEndEvents, prompt, holdRetryContinuation } = start({
			sessionManager,
			extensionRunner,
			mock: {
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					{ throw: "unrecoverable model quirk" },
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["answered the prompt"], responseId: "resp-prompt" },
				],
			},
			retry: { "features.unexpectedStopDetection": "none" },
		});
		const JOB_RESULT = "retry-recovery-job-result";
		session.yieldQueue.register<string>(JOB_RESULT, {
			build: entries => ({
				role: "custom",
				customType: JOB_RESULT,
				content: entries.join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		try {
			// Unlike a prompt, a triggered message or an IRC wake, a job result's run holds no in-flight bracket while its
			// end is recorded, so a prompt can start during that end.
			const delivered = session.yieldQueue.enqueueWithReceipt(JOB_RESULT, "The background job finished.");
			await endReached.promise;
			const continuation = holdRetryContinuation();
			const prompting = prompt("Ask while the job's failed retry is still being heard");
			// The prompt failed and its retry is queued while the job's retry end is still delivered.
			await continuation.held;
			releaseHandler.resolve();
			const drained = Promise.withResolvers<void>();
			setImmediate(drained.resolve);
			await drained.promise;
			continuation.release();
			await prompting;
			await delivered;
		} finally {
			releaseHandler.resolve();
		}

		expect({
			ends: retryEndEvents.map(event => ({ success: event.success, attempt: event.attempt })),
			memory: recoveries(sessionManager),
			disk: recoveries(await reopened(sessionManager)),
			last: session.agent.state.messages.at(-1),
		}).toMatchObject({
			ends: [
				{ success: false, attempt: 1 },
				{ success: true, attempt: 1 },
			],
			memory: [undefined, undefined, "resp-prompt"],
			disk: [undefined, undefined, "resp-prompt"],
			last: { content: [{ type: "text", text: "answered the prompt" }] },
		});
	});

	// Failure mode: a classifier refusal starts a retry while an earlier recovered retry's end is still being recorded,
	// and that end then clears the new retry's refusal walk: the new retry's next refusal walks back to the model that
	// refused first.
	it("keeps a refusal walk that started while an earlier retry's end was recorded off the model it left", async () => {
		const declined = "Classifier declined this turn.";
		const refusal: MockResponse = {
			stopReason: "error",
			stopDetails: { type: "refusal", category: "cyber", explanation: declined },
			errorMessage: `Refusal (cyber): ${declined}`,
		};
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
					refusal,
					{ content: ["answered by the model that refused first"] },
				],
			}),
			[routes.fallback]: createMockModel({
				id: models.fallback.id,
				provider: models.fallback.provider,
				responses: [refusal],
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
		holdFirstRecoveryUntil(session, sessionManager, event => event.type === "auto_retry_start" && ++starts === 2);
		const prompting = session.prompt("Recover, call a tool, then get refused");
		await reached.promise;
		while (retryEndEvents.length === 0) {
			const nextImmediate = Promise.withResolvers<void>();
			setImmediate(nextImmediate.resolve);
			await nextImmediate.promise;
		}
		// The earlier retry has ended; let its end finish before the fallback answers.
		const drained = Promise.withResolvers<void>();
		setImmediate(drained.resolve);
		await drained.promise;
		answer.resolve();
		await prompting;
		await session.waitForIdle();

		expect({
			requested,
			ends: retryEndEvents.map(event => ({ success: event.success, attempt: event.attempt })),
			recoveredBy: recoveries(sessionManager),
		}).toEqual({
			requested: [routes.primary, routes.primary, routes.primary, routes.fallback],
			ends: [
				{ success: true, attempt: 1 },
				{ success: false, attempt: 1 },
			],
			recoveredBy: ["resp-retry", "superseded", undefined],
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

	describe("a turn its own admission refused", () => {
		const HELD_SOURCE = "retry-recovery-held-turn";
		afterEach(() => {
			unregisterCustomApis(HELD_SOURCE);
		});

		/** A session whose main requests go through pi-ai's `streamSimple` to `provider`, behind `beforeDispatch`. */
		function heldSession(provider: MockModel, beforeDispatch: () => void) {
			registerMockApi(HELD_SOURCE);
			const started = start({
				retry: { "features.unexpectedStopDetection": "none" },
				streamFn: (_model, context, options) => streamSimple(provider, context, { ...options, beforeDispatch }),
			});
			return { ...started, retries: collectRetries(started.session) };
		}

		// Failure mode: a refusal of the turn's request by its own admission, worded as a transient provider failure,
		// is retried as one, and the retry sends the refused turn once the admission passes.
		it.each(
			refusalRows(Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 }), [
				"a transient-looking Error",
				"a transient-looking string",
				"undefined",
			]).slice(0, 2),
		)(
			"ends a turn its admission refused with %s without retrying it, then answers the next prompt",
			async (_, refusal) => {
				const provider = createMockModel({ handler: { content: ["answered the next prompt"] } });
				const admission = refusingAdmission(refusal);
				const { session, prompt, retries } = heldSession(provider, admission.beforeDispatch);
				await prompt("Refused by its admission.");
				expect(retries).toEqual([]);
				expect(provider.calls).toHaveLength(0);
				expect(admission.calls()).toBe(1);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: RETRIABLE_SERVER_ERROR,
				});
				// A later explicit request is a new request.
				await prompt("Next prompt.");
				expect(provider.calls).toHaveLength(1);
				expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			},
		);

		// Failure mode: an admission that throws once the turn was cancelled is read as a refusal, or its transient
		// wording schedules a retry of the cancelled turn.
		it("ends a turn cancelled before its admission throws as cancelled, without retrying it", async () => {
			const provider = createMockModel({ handler: { content: ["answered the next prompt"] } });
			const live: { cancel?: () => void } = {};
			const { session, agent, prompt, retries } = heldSession(provider, () => {
				live.cancel?.();
				throw Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 });
			});
			// The user interrupts the turn: the session's abort begins, and the request's signal aborts, before the
			// admission throws.
			live.cancel = () => {
				void session.abort({ reason: USER_INTERRUPT_LABEL });
				agent.abort();
			};
			await prompt("Cancelled at its admission.");
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(session.agent.state.messages.at(-1)).not.toHaveProperty("errorDispatchRefused");
			expect(retries).toEqual([]);
			expect(provider.calls).toHaveLength(0);
		});

		it("still retries a real transient provider failure of a turn its admission admitted", async () => {
			const provider = createMockModel({
				responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered after retry."] }],
			});
			let admissions = 0;
			const { session, prompt, retries } = heldSession(provider, () => {
				admissions++;
			});
			await prompt("Recover from the transient failure.");
			expect(retries).toHaveLength(1);
			expect(provider.calls).toHaveLength(2);
			expect(admissions).toBe(2);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		});

		// Failure mode: a before-model-call hook refuses the call before any stream exists, and its refusal, worded as a
		// transient failure or carrying no value at all, is retried as a provider failure or ends without its terminal
		// state, so recovery reads the refusal by its text.
		it.each(
			refusalRows(Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 }), [
				"a transient-looking Error",
				"a transient-looking string",
				"undefined",
			]),
		)(
			"ends a turn a before-model-call hook refused with %s before any stream, without retrying it",
			async (_, refusal, errorMessage) => {
				const { session, agent, mock, prompt } = start({
					retry: { "features.unexpectedStopDetection": "none" },
					mock: { handler: { content: ["answered the next prompt"] } },
				});
				const retries = collectRetries(session);
				let asked = 0;
				agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
					if (++asked > 1) return;
					onRefusal?.(refusal);
					throw refusal;
				});
				await prompt("Refused before any stream.");
				expect(retries).toEqual([]);
				expect(mock.calls).toHaveLength(0);
				expect(asked).toBe(1);
				expect(agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorDispatchRefused: true,
					errorMessage,
				});
				// A later explicit request is a new request.
				await prompt("Next prompt.");
				expect(mock.calls).toHaveLength(1);
				expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			},
		);

		// Failure mode: a hook that reports a refusal once the turn was cancelled makes the cancelled turn read as
		// refused, or its transient wording schedules a retry of it.
		it("ends a turn cancelled before its before-model-call hook refuses as cancelled, without retrying it", async () => {
			const { session, agent, mock, prompt } = start({ mock: { handler: { content: ["must not be requested"] } } });
			const retries = collectRetries(session);
			agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
				void session.abort({ reason: USER_INTERRUPT_LABEL });
				agent.abort();
				const refusal = Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 });
				onRefusal?.(refusal);
				throw refusal;
			});
			await prompt("Cancelled at its hook.");
			expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(agent.state.messages.at(-1)).not.toHaveProperty("errorDispatchRefused");
			expect(retries).toEqual([]);
			expect(mock.calls).toHaveLength(0);
		});

		// Failure mode: a provider failure worded as a memory refusal or a usage preflight denial is read as that
		// refusal although nothing recorded one, so an overloaded provider's retryable failure is never retried.
		it.each([
			["the memory refusal's text", MEMORY_PUBLICATION_REFUSAL],
			[
				"a usage preflight denial's wording",
				"Usage preflight blocked: reserve reached; reserve policy is fail-closed.",
			],
		])("retries an overloaded provider failure carrying %s that no admission recorded", async (_, failure) => {
			let calls = 0;
			const provider = createMockModel({ handler: { content: ["Recovered after retry."] } });
			const { session, prompt } = start({
				retry: { "features.unexpectedStopDetection": "none" },
				streamFn: (model, context, options) => {
					if (++calls === 1) throw new AIError.ProviderHttpError(failure, 529, { code: "overloaded_error" });
					return provider.stream(model, context, options);
				},
			});
			const retries = collectRetries(session);
			await prompt("Recover from the provider failure.");
			expect(retries).toEqual([failure]);
			expect(calls).toBe(2);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		});

		// Failure mode: a provider error worded as the memory refusal is read as one, so a session_stop hook's
		// continuation of an ordinary failed turn is dropped.
		it("lets a session_stop hook continue a provider error carrying the memory refusal's text", async () => {
			const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
			const continuation = "STOP-HOOK-CONTINUATION";
			const stops: unknown[] = [];
			const extensionRunner = await harness.extensions(pi => {
				pi.on("session_stop", event => {
					stops.push(event.last_assistant_message);
					return stops.length > 1 ? undefined : { continue: true, additionalContext: continuation };
				});
			}, sessionManager);
			const { mock, prompt } = start({
				sessionManager,
				extensionRunner,
				retry: { "retry.enabled": false },
				mock: {
					responses: [
						{ stopReason: "error", errorMessage: MEMORY_PUBLICATION_REFUSAL },
						{ content: ["Continued after the stop hook."] },
					],
				},
			});
			await prompt("Fail with the provider error.");
			expect(stops).toHaveLength(2);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain(continuation);
		});

		/**
		 * A first response that claims the steer queued while it streams; the steer's preparation refuses, so the claim
		 * comes back empty, and the response then ends with `answer`. `opened` resolves once the response runs.
		 */
		function claimThenAnswer(answer: MockResponse) {
			const opened = Promise.withResolvers<void>();
			const respond = async (_context: unknown, options?: SimpleStreamOptions): Promise<MockResponse> => {
				const { liveSteering: live, signal } = options ?? {};
				if (!live || !signal) throw new Error("live steering was not offered");
				opened.resolve();
				await live.wait(signal);
				if (await live.claim(signal)) throw new Error("a refused preparation was claimed");
				return answer;
			};
			return { opened: opened.promise, respond };
		}

		// Failure mode: a steer's live preparation records the run's refusal, the provider then reports a transient error
		// event, and recovery retries the refused request as a provider failure.
		it.each(refusalRows())(
			"ends a turn whose live steer preparation refused with %s on that refusal, not the provider's later error",
			async (_, refusal, errorMessage) => {
				const first = claimThenAnswer({ stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR });
				const { session, agent, mock } = start({
					retry: { "features.unexpectedStopDetection": "none" },
					mock: { responses: [first.respond], handler: { content: ["answered"] } },
				});
				const retries = collectRetries(session);
				refuseFirstPreparation(agent, refusal);
				const prompting = session.prompt("Start.");
				await first.opened;
				await session.steer("use tabs");
				await prompting;
				await session.waitForIdle();

				expect(retries).toEqual([]);
				expect(mock.calls).toHaveLength(1);
				expect(agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorDispatchRefused: true,
					errorMessage,
				});
			},
		);

		// Failure mode: the provider's error event after the live preparation's refusal ends the turn as an ordinary
		// failure, so a session_stop hook's continuation sends a hidden turn of the refused request.
		it("keeps a session_stop hook from continuing a turn a live steer preparation refused", async () => {
			const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
			const continuation = "STOP-HOOK-CONTINUATION";
			const stops: unknown[] = [];
			const extensionRunner = await harness.extensions(pi => {
				pi.on("session_stop", event => {
					stops.push(event.last_assistant_message);
					return stops.length > 1 ? undefined : { continue: true, additionalContext: continuation };
				});
			}, sessionManager);
			const first = claimThenAnswer({ stopReason: "error", errorMessage: "provider failure" });
			const { session, agent, mock } = start({
				sessionManager,
				extensionRunner,
				retry: { "retry.enabled": false },
				mock: { responses: [first.respond], handler: { content: ["Continued after the stop hook."] } },
			});
			refuseFirstPreparation(agent, new RangeError("publication withdrawn"));
			const prompting = session.prompt("Start.");
			await first.opened;
			await session.steer("use tabs");
			await prompting;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(1);
			expect(agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorDispatchRefused: true,
				errorMessage: "publication withdrawn",
			});
		});
	});
});
