import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setTimeout as abortableDelay, scheduler } from "node:timers/promises";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { ApiKey, AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-render-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, type SessionOptions, sonnet, useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

const RATE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=11180000';
const SOCKET_CLOSE_MID_STREAM =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const USAGE_LIMIT_ERROR = "429 Usage limit reached. retry-after-ms=2000";
const ACCOUNT_DENIED_ERROR =
	'403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization."}}';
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

	it("continues a reply whose WebSocket dropped mid-text, hiding its error but keeping its text for the model", async () => {
		const { session, sessionManager, prompt } = start({
			mock: {
				responses: [
					{ content: ["The first half"], stopReason: "error", errorMessage: "websocket closed (1006)" },
					{ content: ["and the rest."] },
				],
			},
			retry: { "features.unexpectedStopDetection": "none" },
		});
		const paused: unknown[] = [];
		session.subscribe(event => {
			if (event.type !== "agent_pause") return;
			const last = event.messages.at(-1);
			if (last?.role === "assistant") paused.push(last.retryRecovery);
		});
		await prompt("Write it");

		const continued = { kind: "auto-retry", status: "continued", attempt: 1 } as const;
		expect(paused).toEqual([continued]);
		const reloaded = await SessionManager.open(
			sessionManager.getSessionFile()!,
			harness.dir.join("sessions"),
			undefined,
			{ suppressBreadcrumb: true },
		);
		harness.defer(() => reloaded.close());
		const [dropped] = errorEntries(reloaded);
		expect(dropped.message.retryRecovery).toEqual(continued);
		expect(resolveAssistantErrorPresentation(dropped.message)).toEqual({ kind: "none" });
		const replies = reloaded.buildSessionContext().messages.filter(message => message.role === "assistant");
		expect(replies.map(message => message.content)).toEqual([
			[expect.objectContaining({ text: "The first half" })],
			[expect.objectContaining({ text: "and the rest." })],
		]);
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

	// A turn started by a background result leaves the session idle while it waits to retry, so an arrival
	// starts a turn of its own. When that fails too, it takes over the wait and must still be retried (#25102).
	it.each([
		{ arrival: "background result", wait: "backoff", error: RETRIABLE_SERVER_ERROR },
		{ arrival: "typed prompt", wait: "backoff", error: RETRIABLE_SERVER_ERROR },
		{ arrival: "background result", wait: "usage-limit wait", error: USAGE_LIMIT_ERROR },
		{ arrival: "background result", wait: "saved-reset check", error: USAGE_LIMIT_ERROR },
		{ arrival: "background result", wait: "account switch", error: ACCOUNT_DENIED_ERROR },
	])("still retries after a $arrival fails during the $wait", async ({ arrival, wait, error }) => {
		if (wait === "saved-reset check") {
			// A throttled listing makes the check wait before it asks again.
			const throttled = { error: "Rate limited", retryAfterMs: 1_000, availableCount: 0, credits: [], active: true };
			vi.spyOn(harness.auth.oauth, "identity").mockReturnValue({ accountId: "account" });
			vi.spyOn(harness.auth.resets, "list")
				.mockResolvedValue([])
				.mockResolvedValueOnce([{ provider: "anthropic", credentialId: 1, ...throttled }]);
		}
		if (wait === "account switch") {
			// Three accounts leave one to switch to after both denials; a switch waits for a blocked account.
			const accounts = ["a", "b", "c"].map(key => ({ type: "api_key" as const, key }));
			await harness.auth.credentials.set("anthropic", accounts);
			vi.spyOn(harness.auth.limits, "rotate").mockImplementation(async (_provider, _sessionId, options) => {
				await scheduler.wait(1_000, { signal: options?.signal });
				return { switched: true };
			});
		}
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const firstWaiting = Promise.withResolvers<void>();
		const firstSettled = Promise.withResolvers<void>();
		let waiting = false;
		let replaced = false;
		const extensionRunner = await harness.extensions(pi => {
			pi.on("agent_end", () => {
				if (waiting) firstSettled.resolve();
			});
		}, sessionManager);
		const jobs = new AsyncJobManager({});
		const { session, agent, mock, retryEndEvents, prompt, schedulerWait } = start({
			sessionManager,
			extensionRunner,
			agentId: "Main",
			asyncJobManager: jobs,
			retry: { "retry.maxRetries": 3, "retry.maxDelayMs": 5_000, "claudeResets.autoRedeem": "yes" },
			mock: {
				responses: [{ content: ["started"] }, { throw: error }, { throw: error }, { content: ["recovered"] }],
			},
		});
		session.subscribe(event => {
			if (event.type === "auto_retry_start") replaced = event.attempt === 2;
		});
		const advanceClock = schedulerWait.getMockImplementation()!;
		schedulerWait.mockImplementation(async (delayMs, options) => {
			if (!waiting && session.isRetrying) {
				// Only the turn that takes this wait over ends it.
				waiting = true;
				firstWaiting.resolve();
				await abortableDelay(60_000, undefined, options);
			}
			// The retry goes on only once the turn that lost the wait has settled.
			if (replaced) await firstSettled.promise;
			return advanceClock(delayMs, options);
		});
		await prompt("Start the jobs");
		jobs.register("bash", "build", async () => "build passed", { ownerId: "Main" });
		await firstWaiting.promise;
		if (arrival === "typed prompt") await session.prompt("Any progress?");
		else jobs.register("bash", "tests", async () => "tests passed", { ownerId: "Main" });
		await jobs.drainDeliveries({ filter: { ownerId: "Main" } });
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(retryEndEvents).toEqual([expect.objectContaining({ attempt: 2, success: true })]);
		expect(agent.state.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "recovered" }] });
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
		expect(errors.map(message => message.retryRecovery)).toEqual(
			expectedRecovery.map(recovery => expect.objectContaining({ recovery })),
		);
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

	it.each([
		["one reconnect", 1, "plain", "none"],
		["a connection that kept dropping", 2, "plain", "compact-recovered"],
		["a reconnect on another model", 1, "model", "compact-recovered"],
	] as const)("presentation: %s", (_title, attempt, recovery, kind) => {
		const message = assistantMessage(sonnet(), [], {
			stopReason: "error",
			errorMessage: "websocket closed (1006)",
			retryRecovery: {
				kind: "auto-retry",
				status: "recovered",
				attempt,
				recoveredAt: "2026-01-01T00:00:00.000Z",
				recovery,
				note: "error; retried",
			},
		});
		expect(resolveAssistantErrorPresentation(message).kind).toBe(kind);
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
});
