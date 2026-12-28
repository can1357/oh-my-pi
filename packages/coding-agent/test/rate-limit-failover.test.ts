/**
 * A session that holds a fallback for its model does not let the provider
 * resend a request that the model's rate limit refused. The refusal reaches
 * turn recovery after one request, and turn recovery walks the fallback chain
 * at once. A session that cannot go elsewhere keeps the provider's retries, so
 * a short per-minute cap still clears inside the turn.
 *
 * The real Anthropic Messages provider talks HTTP to a local server through
 * the session's own stream function. Provider and turn-recovery waits advance
 * a fake clock instead of sleeping.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { AssistantMessage, Model, StreamOptions } from "@oh-my-pi/pi-ai";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const PROVIDER = "ratelimit-fixture";
const KEYLESS_PROVIDER = "ratelimit-keyless";
/** A keyed Anthropic Messages provider serving the same fallback models. */
const ANTHROPIC_PROVIDER = "ratelimit-anthropic";
/** An Anthropic Messages provider whose key comes from {@link FixtureOptions.keyCommand}. */
const KEY_COMMAND_PROVIDER = "ratelimit-key-command";
const A = "model-a";
const B = "model-b";
const C = "model-c";

/**
 * The least time the provider's own retries of one refused request take: ten
 * resends of a `retry-after: 2` refusal, each wait the larger of the hint and
 * the 0.5 s·2ⁿ backoff (capped at 8 s) at its most jitter, 75%:
 * 3 × 2 s + 3 s + 6 × 6 s.
 */
const ONE_BACKOFF_LADDER_MS = 45_000;

const RATE_LIMIT_BODY = JSON.stringify({
	type: "error",
	error: {
		type: "rate_limit_error",
		message:
			"This request would exceed your organization's rate limit of 10,000,000 input tokens per minute. Try again later.",
	},
});

/** A usage limit: a quota that resets later, not a per-minute cap. */
const USAGE_LIMIT_BODY = JSON.stringify({
	type: "error",
	error: { type: "rate_limit_error", message: "You have reached your usage limit." },
});

function servedReply(model: string): Response {
	const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const events = [
		{ type: "message_start", message: { id: `msg_${model}`, usage: { ...usage, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `served by ${model}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream", "request-id": `req_${model}` },
	});
}

/** A served reply whose first block is thinking that `model` signed. */
function servedSignedThinkingReply(model: string): Response {
	const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const events = [
		{ type: "message_start", message: { id: `msg_${model}_thinking`, usage: { ...usage, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Plan the answer." } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: `sig-${model}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `served by ${model}` } },
		{ type: "content_block_stop", index: 1 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream", "request-id": `req_${model}_thinking` },
	});
}

/** Gemini Interactions answers a rate limit inside its 200 stream, after the interaction starts. */
function geminiInStreamRateLimit(model: string): Response {
	const frame = (type: string, data: Record<string, unknown>) =>
		`event: ${type}\ndata: ${JSON.stringify({ ...data, event_type: type })}\n\n`;
	const body =
		frame("interaction.created", { interaction: { id: "", status: "in_progress", object: "interaction", model } }) +
		frame("error", { error: { code: 429, message: "Too many requests, please slow down." } });
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * The fallbacks B and C: `usable` serve; `small-window` cannot hold the
 * conversation; `keyless` resolve no key (their provider's key command fails).
 */
type Fallbacks = "usable" | "small-window" | "keyless";

interface FixtureOptions {
	settings: Record<string, unknown>;
	fallbacks?: Fallbacks;
	/** A refuses for this long after its first request, then serves; unset: A refuses until told. */
	refuseAForMs?: number;
	/** The API of the fixture's own provider (A, and B and C unless keyless). */
	primaryApi?: "anthropic-messages" | "openai-responses" | "google-interactions";
	/** Answers A's `n`th request instead of the refusal, when it returns a response. */
	replyToA?: (request: number) => Response | undefined;
	/** The `!command` key of {@link KEY_COMMAND_PROVIDER}; unset: that provider is not registered. */
	keyCommand?: string;
	/** Refuse with a usage limit and no retry hint instead of the per-minute rate limit. */
	usageLimit?: boolean;
	/** Leave out the rate limit's `retry-after: 2`. */
	noRetryHint?: boolean;
}

interface Fixture {
	session: AgentSession;
	/** HTTP requests the server received, per model id. */
	requests: Record<string, number>;
	/** Clock time (`Date.now()`, fake-clock waits included) of each HTTP request, per model id. */
	sentAt: Record<string, number[]>;
	/** Model ids the server answers with a 429; the others serve. */
	refusing: Set<string>;
	/** Requests the session started, per model id (each one a choice of that model). */
	chosen: Record<string, number>;
	/** Fake-clock time spent in requests to each model id, from start to settle. */
	spentMs: Record<string, number>;
	/** Replies served, per model id. */
	served: Record<string, number>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

async function createFixture({
	settings,
	fallbacks = "usable",
	refuseAForMs,
	primaryApi = "anthropic-messages",
	replyToA,
	keyCommand,
	usageLimit = false,
	noRetryHint = false,
}: FixtureOptions): Promise<Fixture> {
	const requests: Record<string, number> = {};
	const sentAt: Record<string, number[]> = {};
	const refusing = new Set([A, B]);
	let refuseAUntil: number | undefined;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests[body.model] = (requests[body.model] ?? 0) + 1;
			(sentAt[body.model] ??= []).push(Date.now());
			if (body.model === A) {
				const reply = replyToA?.(requests[A]);
				if (reply) return reply;
			}
			if (body.model === A && refuseAForMs !== undefined) {
				refuseAUntil ??= Date.now() + refuseAForMs;
				if (Date.now() >= refuseAUntil) refusing.delete(A);
			}
			if (!refusing.has(body.model)) return servedReply(body.model);
			if (primaryApi === "google-interactions" && new URL(request.url).pathname.includes("/interactions")) {
				return geminiInStreamRateLimit(body.model);
			}
			if (usageLimit) {
				return new Response(USAGE_LIMIT_BODY, { status: 429, headers: { "content-type": "application/json" } });
			}
			return new Response(RATE_LIMIT_BODY, {
				status: 429,
				headers: { "content-type": "application/json", ...(noRetryHint ? {} : { "retry-after": "2" }) },
			});
		},
	});
	cleanups.push(() => server.stop(true));

	const kit = new LeanSessionKit("pi-rate-limit-failover-", { keys: [PROVIDER, ANTHROPIC_PROVIDER] });
	cleanups.push(() => kit[Symbol.asyncDispose]());
	const modelSpec = (id: string, contextWindow = 200_000) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: Math.min(4_096, contextWindow),
	});
	const fallbackWindow = fallbacks === "small-window" ? 16 : 200_000;
	const fallbackModels = [modelSpec(B, fallbackWindow), modelSpec(C, fallbackWindow)];
	kit.modelRegistry.registerProvider(PROVIDER, {
		api: primaryApi,
		apiKey: "fixture-key",
		baseUrl: server.url.origin,
		models: fallbacks === "keyless" ? [modelSpec(A)] : [modelSpec(A), ...fallbackModels],
	});
	kit.modelRegistry.registerProvider(ANTHROPIC_PROVIDER, {
		api: "anthropic-messages",
		apiKey: "fixture-key",
		baseUrl: server.url.origin,
		models: fallbackModels,
	});
	if (fallbacks === "keyless") {
		// A configured key whose command fails: the provider has auth configured but no key to send.
		kit.modelRegistry.registerProvider(KEYLESS_PROVIDER, {
			api: "anthropic-messages",
			apiKey: "!false",
			baseUrl: server.url.origin,
			models: fallbackModels,
		});
	}
	if (keyCommand) {
		kit.modelRegistry.registerProvider(KEY_COMMAND_PROVIDER, {
			api: "anthropic-messages",
			apiKey: keyCommand,
			baseUrl: server.url.origin,
			models: fallbackModels,
		});
	}
	const primary = kit.modelRegistry.find(PROVIDER, A) as Model | undefined;
	if (!primary) throw new Error("the fixture's primary model is not registered");

	const session = await kit.start({
		model: primary,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"retry.maxRetries": 3,
			"retry.maxDelayMs": 310_000,
			...settings,
		}),
		toolNames: [],
		cacheWarming: "off",
	});

	const chosen: Record<string, number> = {};
	const spentMs: Record<string, number> = {};
	const served: Record<string, number> = {};
	// Observe each request the session starts through its own stream function.
	const send = session.agent.streamFn;
	session.agent.streamFn = (model, context, options) => {
		chosen[model.id] = (chosen[model.id] ?? 0) + 1;
		const startedAt = Date.now();
		const stream = send(model, context, options);
		void Promise.resolve(stream)
			.then(events => events.result())
			.then(
				message => {
					spentMs[model.id] = (spentMs[model.id] ?? 0) + (Date.now() - startedAt);
					if (message.stopReason !== "error") served[model.id] = (served[model.id] ?? 0) + 1;
				},
				() => {
					spentMs[model.id] = (spentMs[model.id] ?? 0) + (Date.now() - startedAt);
				},
			);
		return stream;
	};
	return { session, requests, sentAt, refusing, chosen, spentMs, served };
}

/** One prompt, then 3 s of fake time: longer than the 2 s cooldown that a refusal sets. */
async function promptThenIdle(session: AgentSession, text: string): Promise<void> {
	await session.prompt(text);
	await session.waitForIdle();
	await scheduler.wait(3_000);
}

function chainTo(provider: string): Record<string, string[]> {
	return { [`${PROVIDER}/${A}`]: [`${provider}/${B}`, `${provider}/${C}`] };
}

describe("a rate limit in a session that holds a fallback", () => {
	it("costs one request each time the session chooses a refusing model", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({ settings: { "retry.fallbackChains": chainTo(PROVIDER) } });

		// Each prompt returns to A once its cooldown is over; A and B refuse, C serves.
		for (const text of ["first task", "second task", "third task"]) {
			await promptThenIdle(fixture.session, text);
		}

		expect(fixture.served[C]).toBe(3);
		expect(fixture.chosen[A]).toBe(3);
		expect(fixture.chosen[B]).toBe(3);
		expect(fixture.requests[A]).toBe(fixture.chosen[A]);
		expect(fixture.requests[B]).toBe(fixture.chosen[B]);
		const refusedMs = (fixture.spentMs[A] ?? 0) + (fixture.spentMs[B] ?? 0);
		expect(refusedMs / fixture.served[C]).toBeLessThan(ONE_BACKOFF_LADDER_MS);

		// Control: once A serves again, the next prompt's return to it is one request.
		fixture.refusing.delete(A);
		const before = fixture.requests[A] ?? 0;
		await promptThenIdle(fixture.session, "fourth task");
		expect((fixture.requests[A] ?? 0) - before).toBe(1);
		expect(fixture.served[A]).toBe(1);
	});

	// One chain candidate has no key and the other is cooling while A's request is
	// in flight: by A's next request the cooled one serves, and the keyless one must
	// not keep the provider's retries on for it.
	it("checks a cooled candidate again when another resolved no key", async () => {
		mockSchedulerWaitWithClock();
		const cooled = `${ANTHROPIC_PROVIDER}/${C}`;
		const fixture: Fixture = await createFixture({
			settings: {
				"retry.rateLimitWalksChain": true,
				"retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${KEYLESS_PROVIDER}/${B}`, cooled] },
			},
			fallbacks: "keyless",
			replyToA: request => {
				if (request === 1) fixture.session.modelRegistry.suppressSelector(cooled, Date.now() + 1_500);
				return undefined;
			},
		});

		await promptThenIdle(fixture.session, "only task");

		expect(fixture.requests[A]).toBe(2);
		expect(fixture.served[C]).toBe(1);
	});

	// A saga's walk finds that C's key resolves to nothing, so C keeps the provider's
	// retries on for that saga. Once C has a key, a later saga must try it, whether
	// its first failure is the rate limit itself or a stale Responses replay that
	// never reaches the walk.
	it.each([
		{ name: "a rate limit", staleFirst: false, laterRequestsToA: 1 },
		{ name: "a stale replay", staleFirst: true, laterRequestsToA: 2 },
	])(
		"checks a candidate's key again in a later saga that starts with $name",
		async ({ staleFirst, laterRequestsToA }) => {
			mockSchedulerWaitWithClock();
			const keyDir = TempDir.createSync("@pi-rate-limit-key-");
			cleanups.push(() => keyDir.removeSync());
			const keyFile = keyDir.join("key");
			const keyCommand = `!cat ${keyFile}`;
			let laterSaga = false;
			let laterRequests = 0;
			const fixture = await createFixture({
				settings: {
					"retry.rateLimitWalksChain": true,
					"retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${KEY_COMMAND_PROVIDER}/${C}`] },
				},
				fallbacks: "keyless",
				primaryApi: "openai-responses",
				keyCommand,
				replyToA: () => {
					if (!laterSaga) return undefined;
					laterRequests += 1;
					return staleFirst && laterRequests === 1
						? Response.json(
								{ error: { code: "previous_response_not_found", message: "Previous response not found" } },
								{ status: 400 },
							)
						: undefined;
				},
			});
			await promptThenIdle(fixture.session, "first saga, C has no key");
			expect(fixture.session.retryAttempt).toBe(0);
			expect(fixture.requests[C] ?? 0).toBe(0);

			await Bun.write(keyFile, "fixture-key");
			invalidateCommandConfig(keyCommand);
			laterSaga = true;
			await promptThenIdle(fixture.session, "later saga");

			// One refused request (after the stale 400, when there is one), then C.
			expect(laterRequests).toBe(laterRequestsToA);
			expect(fixture.served[C]).toBe(1);
		},
	);

	// Gemini Interactions honors `retryRateLimits` only for a 429 inside its 200
	// stream, and reports the resend it skips there, so the session still asks:
	// A's in-stream 429 costs one request and C serves.
	it("costs one request for a Gemini Interactions 429 inside the stream", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({
			primaryApi: "google-interactions",
			settings: { "retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${ANTHROPIC_PROVIDER}/${C}`] } },
		});

		await promptThenIdle(fixture.session, "only task");

		expect(fixture.requests[A]).toBe(1);
		expect(fixture.served[C]).toBe(1);
	});

	// A provider whose requests go through a stream hook (an extension's own
	// client) may not honor `retryRateLimits`, and could not report a skipped
	// resend, so the session does not ask it to drop its resends: the walk still
	// reaches C once A's provider retries are spent.
	it("keeps the provider's retries on a provider whose stream hook may not honor them", async () => {
		mockSchedulerWaitWithClock();
		const asked: Array<StreamOptions["retryRateLimits"]> = [];
		setProviderHooks(PROVIDER, {
			stream: (model, context, options) => {
				asked.push(options.retryRateLimits);
				return streamAnthropic(model as Model<"anthropic-messages">, context, options);
			},
		});
		cleanups.push(() => setProviderHooks(PROVIDER, undefined));
		const fixture = await createFixture({
			settings: { "retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${ANTHROPIC_PROVIDER}/${C}`] } },
		});

		await promptThenIdle(fixture.session, "only task");

		expect(asked[0]).toBeUndefined();
		expect(fixture.requests[A]).toBeGreaterThan(1);
		expect(fixture.served[C]).toBe(1);
	});

	// A signed the thinking of the last reply, and C is a sibling Anthropic model:
	// the walk defers C while turn recovery still retries A. Each of those retries
	// is one request; once `retry.maxRetries` is spent, C serves the turn.
	it("costs one request per retry of a model whose signed thinking defers the chain", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({
			settings: { "retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${PROVIDER}/${C}`] } },
			replyToA: request => (request === 1 ? servedSignedThinkingReply(A) : undefined),
		});

		await promptThenIdle(fixture.session, "first task");
		expect(fixture.served[A]).toBe(1);
		await promptThenIdle(fixture.session, "second task");

		expect(fixture.served[C]).toBe(1);
		// The first reply, then one request per attempt: the first and three retries.
		expect(fixture.requests[A]).toBe(5);
	});

	// The first saga sends A's 429 once more with the provider's retries, because
	// C has no key yet. Those retries end with that saga: once C has a key, the
	// next saga's refusal on A costs one request again.
	it("takes a rate limit after one request again in a later saga", async () => {
		mockSchedulerWaitWithClock();
		const keyDir = TempDir.createSync("@pi-rate-limit-key-");
		cleanups.push(() => keyDir.removeSync());
		const keyFile = keyDir.join("key");
		const keyCommand = `!cat ${keyFile}`;
		let firstSaga = true;
		const fixture = await createFixture({
			settings: {
				"retry.maxRetries": 0,
				"retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${KEY_COMMAND_PROVIDER}/${C}`] },
			},
			fallbacks: "keyless",
			keyCommand,
			replyToA: request => (firstSaga && request === 3 ? servedReply(A) : undefined),
		});

		await promptThenIdle(fixture.session, "first saga, C has no key");
		expect(fixture.served[A]).toBe(1);

		await Bun.write(keyFile, "fixture-key");
		invalidateCommandConfig(keyCommand);
		firstSaga = false;
		const before = fixture.requests[A] ?? 0;
		await promptThenIdle(fixture.session, "later saga");

		expect((fixture.requests[A] ?? 0) - before).toBe(1);
		expect(fixture.served[C]).toBe(1);
	});
});

describe("a rate limit in a session that cannot go elsewhere", () => {
	// A refuses for 20 s of fake time, a per-minute cap that clears: the provider's
	// retries outlast it, and three single-request retries of turn recovery would not.
	it.each<{ name: string; settings: Record<string, unknown>; fallbacks?: Fallbacks; noRetryHint?: boolean }>([
		{ name: "no fallback chain", settings: {} },
		{
			name: "a chain whose models cannot hold the conversation",
			settings: { "retry.rateLimitWalksChain": true, "retry.fallbackChains": chainTo(PROVIDER) },
			fallbacks: "small-window",
		},
		{
			name: "a chain whose models resolve no key",
			settings: { "retry.rateLimitWalksChain": true, "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			fallbacks: "keyless",
		},
		{
			name: "a chain whose models resolve no key, walked without retry.rateLimitWalksChain",
			settings: { "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			fallbacks: "keyless",
		},
		// The first request learns that the chain's key resolves to nothing, and
		// the turn has no retry of its own to go back to: the 429 is sent once more
		// with the provider's retries.
		{
			name: "a chain whose models resolve no key, and no session retries",
			settings: { "retry.maxRetries": 0, "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			fallbacks: "keyless",
		},
		{
			name: "a chain whose models resolve no key, and a session backoff past retry.maxDelayMs",
			settings: { "retry.maxDelayMs": 100, "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			fallbacks: "keyless",
			noRetryHint: true,
		},
	])("keeps the provider's retries with $name", async ({ settings, fallbacks, noRetryHint }) => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({ settings, fallbacks, refuseAForMs: 20_000, noRetryHint });

		await promptThenIdle(fixture.session, "only task");

		const last = fixture.session.agent.state.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(last?.stopReason).toBe("stop");
		expect(last?.model).toBe(A);
		expect(fixture.served[A]).toBe(1);
		expect(fixture.requests[B] ?? 0).toBe(0);
		expect(fixture.requests[C] ?? 0).toBe(0);
	});

	// The provider would have waited out the 429's 2 s hint before its resend,
	// so the session's own resend of it waits that long too.
	it("waits out a 429's retry hint before sending it again", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({
			settings: { "retry.maxRetries": 0, "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			fallbacks: "keyless",
			refuseAForMs: 20_000,
		});

		await promptThenIdle(fixture.session, "only task");

		const [first, second] = fixture.sentAt[A] ?? [];
		expect(second).toBeDefined();
		expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(2_000);
		expect(fixture.served[A]).toBe(1);
	});

	// The provider would not resend these either, so the session sends each once,
	// as on `main`, even though the walk cannot take it and no session retry
	// follows.
	it.each<{ name: string; settings: Record<string, unknown>; usageLimit?: boolean }>([
		{
			name: "a 429 whose retry hint is past retry.maxDelayMs",
			settings: { "retry.maxDelayMs": 1_000, "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
		},
		{
			name: "a usage-limit 429, which Anthropic Messages does not resend",
			settings: { "retry.maxRetries": 0, "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			usageLimit: true,
		},
	])("sends $name once", async ({ settings, usageLimit }) => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({ settings, fallbacks: "keyless", usageLimit });

		await promptThenIdle(fixture.session, "only task");

		expect(fixture.requests[A]).toBe(1);
		expect(fixture.requests[B] ?? 0).toBe(0);
	});

	// Only the response tells a usage limit from another rate limit, and
	// `except-usage-limit` keeps a usage limit off the chain. OpenAI Responses
	// sends a usage-limit 429 six times (Anthropic Messages sends it once), and
	// the session must not take those resends away for a chain it will not walk.
	it.each<{ name: string; settings: Record<string, unknown> }>([
		{ name: "no fallback chain", settings: {} },
		{
			name: "a chain that retry.fallbackOn keeps from usage limits",
			settings: { "retry.fallbackOn": "except-usage-limit", "retry.fallbackChains": chainTo(PROVIDER) },
		},
	])("keeps the provider's retries of a usage limit with $name", async ({ settings }) => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({ settings, usageLimit: true, primaryApi: "openai-responses" });

		await promptThenIdle(fixture.session, "only task");

		expect(fixture.chosen[A]).toBe(1);
		expect(fixture.requests[A]).toBe(6);
		expect(fixture.requests[B] ?? 0).toBe(0);
		expect(fixture.requests[C] ?? 0).toBe(0);
	});
});

// The check that lets a request take a rate limit after one request runs on
// every main-loop request, so it stays cheap: no context count for a model
// with no fallback chain, and one count (the first usable candidate's) per
// request with one.
describe("the per-request fallback check", () => {
	it.each<{ name: string; settings: Record<string, unknown>; fitChecks: number }>([
		{ name: "no fallback chain", settings: {}, fitChecks: 0 },
		{ name: "a fallback chain", settings: { "retry.fallbackChains": chainTo(PROVIDER) }, fitChecks: 1 },
	])("counts the context $fitChecks times per request with $name", async ({ settings, fitChecks }) => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({ settings });
		fixture.refusing.delete(A);
		// Context counts made inside each request's check, one entry per request.
		const counted: number[] = [];
		let checking = false;
		const take = TurnRecovery.prototype.takeRateLimitAfterOneRequest;
		vi.spyOn(TurnRecovery.prototype, "takeRateLimitAfterOneRequest").mockImplementation(function (
			this: TurnRecovery,
			model,
		) {
			counted.push(0);
			checking = true;
			try {
				return take.call(this, model);
			} finally {
				checking = false;
			}
		});
		const fits = SessionMaintenance.prototype.contextFitsModel;
		vi.spyOn(SessionMaintenance.prototype, "contextFitsModel").mockImplementation(function (
			this: SessionMaintenance,
			...args
		) {
			if (checking) counted[counted.length - 1]++;
			return fits.apply(this, args);
		});

		for (const text of ["first task", "second task", "third task"]) await promptThenIdle(fixture.session, text);

		expect(fixture.served[A]).toBe(3);
		expect(counted.length).toBeGreaterThanOrEqual(3);
		expect(counted.every(count => count === fitChecks)).toBe(true);
	});
});
