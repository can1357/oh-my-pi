/**
 * A caller that walks its own model list on failure does not let the provider
 * resend a request that a rate limit refused while the next model in that list
 * is usable now. The refusal reaches the caller after one request and the
 * caller moves on, so a refusing model costs one request instead of the
 * provider's backoff (up to 11 requests on Anthropic Messages). With no usable
 * next model the provider keeps its retries, so a short per-minute cap still
 * clears inside the call.
 *
 * Callers: auto-compaction's candidate walk, the advisor's fallback chain, the
 * title generator's model list and `omp auth-gateway stdio`'s selector
 * candidates. Each talks HTTP to a local server through the real Anthropic
 * Messages provider; the provider's and the callers' waits advance a fake clock
 * instead of sleeping.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { Model } from "@oh-my-pi/pi-ai";
import { createSelectorRouter } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const PROVIDER = "ratelimit-fixture";
/** The key every keyed fixture provider sends; the local server does not check it. */
const FIXTURE_KEY = "fixture-key";
/** An Anthropic Messages provider whose key command fails: auth configured, no key to send. */
const KEYLESS_PROVIDER = "ratelimit-keyless";
/** The session key a stdio request sends as `prompt_cache_key`. */
const STDIO_SESSION = "stdio-session";
const MAIN = "model-main";
const A = "model-a";
const B = "model-b";
const C = "model-c";
const D = "model-d";

/** A refuses this long after its first request, then serves: inside one provider backoff (~45 s). */
const SHORT_CAP_MS = 20_000;

/** A usage-class 429: the per-minute token cap of an organization. */
const RATE_LIMIT_BODY = JSON.stringify({
	type: "error",
	error: {
		type: "rate_limit_error",
		message:
			"This request would exceed your organization's rate limit of 10,000,000 input tokens per minute (org: fixture-org, model: model-a). Reduce the prompt length or the maximum tokens requested, or try again later.",
	},
});

/**
 * `words` distinct words. The session's loop guard stops a reply that repeats
 * itself, so filler cannot be one word over and over.
 */
function filler(request: number, words: number): string {
	let text = "";
	for (let index = 0; index < words; index++) text += ` w${request}x${index}`;
	return text;
}

/**
 * A served reply: the model's name in a `<title>` marker (what the title
 * generator reads), the request's own number (so no two replies are alike),
 * then `padWords` filler words.
 */
function servedReply(model: string, request: number, padWords: number): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${model}_${request}`,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{
			type: "content_block_delta",
			index: 0,
			delta: {
				type: "text_delta",
				text: `<title>served by ${model}</title> request ${request}.${filler(request, padWords)}`,
			},
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream", "request-id": `req_${model}_${request}` },
	});
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

interface Upstream {
	origin: string;
	/** HTTP requests received, per model id. */
	requests: Record<string, number>;
	/** Refuse `model` with a 429; optionally limit its duration and change the retry hint. */
	refuse(model: string, forMs?: number, retryAfterSeconds?: number): void;
	/** Answer `model` with the given HTTP error. */
	deny(model: string, status?: number, message?: string, retryAfterSeconds?: number): void;
	/** Answer `model`'s next request alone with the given HTTP error. */
	failOnce(model: string, status: number, message: string): void;
	/** Settles once `model` has served a reply. */
	servedBy(model: string): Promise<void>;
	/** Filler words after each later served reply's title marker. */
	pad(words: number): void;
}

function startUpstream(): Upstream {
	let padWords = 0;
	const requests: Record<string, number> = {};
	const refusals = new Map<string, { forMs?: number; until?: number; retryAfterSeconds?: number }>();
	const denied = new Map<string, { status: number; message?: string; retryAfterSeconds?: number }>();
	const failingOnce = new Map<string, { status: number; message?: string; retryAfterSeconds?: number }>();
	const served = new Map<string, PromiseWithResolvers<void>>();
	const servedSignal = (model: string) => {
		let signal = served.get(model);
		if (!signal) {
			signal = Promise.withResolvers<void>();
			served.set(model, signal);
		}
		return signal;
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests[body.model] = (requests[body.model] ?? 0) + 1;
			const refusal = refusals.get(body.model);
			if (refusal?.forMs !== undefined) {
				refusal.until ??= Date.now() + refusal.forMs;
				if (Date.now() >= refusal.until) refusals.delete(body.model);
			}
			const denial = failingOnce.get(body.model) ?? denied.get(body.model);
			failingOnce.delete(body.model);
			if (denial !== undefined) {
				return Response.json(
					{
						type: "error",
						error: {
							type: denial.status === 403 ? "permission_error" : "invalid_request_error",
							message: denial.message ?? `No access to ${body.model}`,
						},
					},
					{
						status: denial.status,
						headers:
							denial.retryAfterSeconds === undefined
								? undefined
								: { "retry-after": String(denial.retryAfterSeconds) },
					},
				);
			}
			if (refusals.has(body.model)) {
				return new Response(RATE_LIMIT_BODY, {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": String(refusal?.retryAfterSeconds ?? 2) },
				});
			}
			servedSignal(body.model).resolve();
			return servedReply(body.model, requests[body.model], padWords);
		},
	});
	cleanups.push(() => server.stop(true));
	return {
		origin: server.url.origin,
		requests,
		refuse: (model, forMs, retryAfterSeconds) => refusals.set(model, { forMs, retryAfterSeconds }),
		deny: (model, status = 403, message, retryAfterSeconds) =>
			denied.set(model, { status, message, retryAfterSeconds }),
		failOnce: (model, status, message) => failingOnce.set(model, { status, message }),
		servedBy: model => servedSignal(model).promise,
		pad: words => {
			padWords = words;
		},
	};
}

/** An embedding model is served by an embedding API, never by a chat route. */
function modelSpec(id: string, kind?: "embedding") {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4_096,
		...(kind ? { kind, api: "openai-embeddings" as const } : {}),
	};
}

interface RegistryOptions {
	/** Models under {@link KEYLESS_PROVIDER}, whose key is `keylessKey` (a command printing nothing by default). */
	keyless?: string[];
	keylessKey?: string;
	/** Keyed models the catalog lists as embedding models, which no chat route serves. */
	embedding?: string[];
}

/** `keyed` models serve under {@link PROVIDER}. */
function createKit(upstream: Upstream, keyed: string[], options: RegistryOptions = {}): LeanSessionKit {
	const kit = new LeanSessionKit("pi-rate-limit-side-", { keys: [PROVIDER] });
	cleanups.push(() => kit[Symbol.asyncDispose]());
	const embedding = new Set(options.embedding);
	kit.modelRegistry.registerProvider(PROVIDER, {
		api: "anthropic-messages",
		apiKey: FIXTURE_KEY,
		baseUrl: upstream.origin,
		models: keyed.map(id => modelSpec(id, embedding.has(id) ? "embedding" : undefined)),
	});
	const keyless = options.keyless ?? [];
	if (keyless.length > 0) {
		kit.modelRegistry.registerProvider(KEYLESS_PROVIDER, {
			api: "anthropic-messages",
			apiKey: options.keylessKey ?? "!false",
			baseUrl: upstream.origin,
			models: keyless.map(id => modelSpec(id)),
		});
	}
	return kit;
}

/** The options a test records from each key lookup for one model. */
type KeyLookupOptions = { modelId?: string; recordAffinity?: boolean } | undefined;

async function createSession(kit: LeanSessionKit, modelId: string, settings: Settings): Promise<AgentSession> {
	const model = kit.modelRegistry.find(PROVIDER, modelId) as Model | undefined;
	if (!model) throw new Error(`Expected the fixture model ${modelId}`);
	return kit.start({ model, settings, toolNames: [], cacheWarming: "off" });
}

/** The retry settings of a long-running agent session. */
const RETRY_SETTINGS = { "retry.maxRetries": 3, "retry.maxDelayMs": 310_000 } as const;

function selector(provider: string, id: string): string {
	return `${provider}/${id}`;
}

/** Fails `getApiKey` for `model` through `kit`'s registry while `missing()` says so. */
function withoutKey(kit: LeanSessionKit, missing: (model: Model) => boolean): void {
	const getApiKey = kit.modelRegistry.getApiKey.bind(kit.modelRegistry);
	vi.spyOn(kit.modelRegistry, "getApiKey").mockImplementation(async (model, ...rest) => {
		if (missing(model as Model)) return undefined;
		return getApiKey(model, ...rest);
	});
}

describe("auto-compaction's candidate walk", () => {
	async function compactAfterTwoTurns(
		keyed: string[],
		keyless: string[],
		roles: Record<string, string>,
		refuseAForMs?: number,
		options: {
			keylessKey?: string;
			healthyA?: boolean;
			beforeCompaction?: (kit: LeanSessionKit, upstream: Upstream) => Promise<void> | void;
			setup?: (upstream: Upstream) => void;
			retryAfterSeconds?: number;
		} = {},
	): Promise<{
		upstream: Upstream;
		summary: string | undefined;
		errorMessage: string | undefined;
		refusedRequests: number;
		elapsedMs: number;
	}> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		const kit = createKit(upstream, keyed, { keyless, keylessKey: options.keylessKey });
		const session = await createSession(
			kit,
			A,
			Settings.isolated({
				"compaction.enabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.idleMethodOrder": ["soft"],
				"compaction.keepRecentTokens": 1_000,
				"todo.enabled": false,
				"todo.reminders": false,
				...RETRY_SETTINGS,
				modelRoles: roles,
			}),
		);
		// A long first reply and a short second one: the 1,000-token budget keeps
		// the second turn whole, so the cut lands on its prompt and one compaction
		// attempt sends one summary request, not a split turn's two.
		upstream.pad(1_000);
		await session.prompt("first task");
		await session.waitForIdle();
		upstream.pad(0);
		await session.prompt("second task");
		await session.waitForIdle();
		if (!options.healthyA) upstream.refuse(A, refuseAForMs, options.retryAfterSeconds);
		options.setup?.(upstream);
		await options.beforeCompaction?.(kit, upstream);
		const before = upstream.requests[A] ?? 0;
		let errorMessage: string | undefined;
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") errorMessage = event.errorMessage;
		});
		const started = Date.now();
		await session.runIdleCompaction();
		const elapsedMs = Date.now() - started;
		const entry = session.sessionManager.getEntries().findLast(item => item.type === "compaction");
		return {
			upstream,
			summary: entry?.type === "compaction" ? entry.summary : undefined,
			errorMessage,
			refusedRequests: (upstream.requests[A] ?? 0) - before,
			elapsedMs,
		};
	}

	// The only candidate's key lookup throws: the compaction's error is that
	// lookup's, not a bare "no available model".
	it("reports a failed key lookup when no candidate was sent", async () => {
		const { summary, errorMessage, refusedRequests } = await compactAfterTwoTurns([A], [], {}, undefined, {
			healthyA: true,
			beforeCompaction: kit => {
				vi.spyOn(kit.modelRegistry, "getApiKey").mockRejectedValue(new Error("credential store unreachable"));
			},
		});

		expect(summary).toBeUndefined();
		expect(refusedRequests).toBe(0);
		expect(errorMessage).toContain("credential store unreachable");
	});

	it("costs the refusing candidate one request when the next candidate is usable", async () => {
		const { summary, refusedRequests } = await compactAfterTwoTurns([A, B], [], { smol: selector(PROVIDER, B) });

		expect(summary).toContain(`served by ${B}`);
		expect(summary).not.toContain("split turn");
		expect(refusedRequests).toBe(1);
	});

	it("does not spend the refusing candidate's retry wait when the next candidate is denied", async () => {
		const { summary, refusedRequests, elapsedMs } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			undefined,
			{ retryAfterSeconds: 70, setup: upstream => upstream.deny(B) },
		);
		expect(summary).toBeUndefined();
		expect(refusedRequests).toBe(1);
		expect(elapsedMs).toBeLessThan(30_000);
	});

	// B's reset is past `retry.maxDelayMs`, so B does not wait it out. (One within
	// the cap is waited out by the last candidate's one-shot retry, whose timer
	// the fake clock does not advance.)
	it("does not send to the refusing candidate again after the next one reports a long usage reset", async () => {
		const { summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{ setup: upstream => upstream.deny(B, 429, "usage limit reached; quota exceeded", 400) },
		);
		expect(summary).toBeUndefined();
		expect(refusedRequests).toBe(1);
	});

	// B's credential lookup throws. The look-ahead that let A hand its rate limit
	// on counted C, so the walk must reach C rather than end on B's lookup.
	it("reaches a later candidate when an earlier one's credential lookup throws", async () => {
		const { upstream, summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B, C],
			[],
			{ smol: selector(PROVIDER, B), slow: selector(PROVIDER, C) },
			undefined,
			{
				beforeCompaction: kit => {
					const getApiKey = kit.modelRegistry.getApiKey.bind(kit.modelRegistry);
					vi.spyOn(kit.modelRegistry, "getApiKey").mockImplementation(async (model, ...rest) => {
						if (model.id === B) throw new Error("credential store unreachable");
						return getApiKey(model, ...rest);
					});
				},
			},
		);

		expect(summary).toContain(`served by ${C}`);
		expect(refusedRequests).toBe(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// A's first request fails with an error the provider does not send again and
	// the walk retries after its hint; by then B has lost its key, so A's next
	// request keeps the provider's retries and serves once its short cap clears.
	it("judges the later candidates again before each attempt on the same candidate", async () => {
		const { upstream, summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{
				setup: upstream => upstream.failOnce(A, 400, "Temporarily unavailable. Please try again in 2s."),
				beforeCompaction: (kit, upstream) => {
					const requestedBefore = upstream.requests[A] ?? 0;
					withoutKey(kit, model => model.id === B && (upstream.requests[A] ?? 0) > requestedBefore);
				},
			},
		);

		expect(summary).toContain(`served by ${A}`);
		expect(refusedRequests).toBeGreaterThan(2);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The look-ahead before A's request finds no key for B; B's key resolves once
	// A has been requested, and B's own attempt must read it again rather than
	// reuse that earlier miss.
	it("resolves a later candidate's key again when its own attempt starts", async () => {
		const { upstream, summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			undefined,
			{
				healthyA: true,
				setup: upstream => upstream.deny(A, 400, "This model does not support the requested summary"),
				beforeCompaction: (kit, upstream) => {
					const requestedBefore = upstream.requests[A] ?? 0;
					withoutKey(kit, model => model.id === B && (upstream.requests[A] ?? 0) === requestedBefore);
				},
			},
		);

		expect(refusedRequests).toBe(1);
		expect(upstream.requests[B] ?? 0).toBeGreaterThan(0);
		expect(summary).toContain(`served by ${B}`);
	});

	// A refuses for 20 s of fake time: the provider's retries outlast it, and the
	// walk's own single-request retries of one candidate (2 s apart) would not.
	it.each<{ name: string; keyless: string[]; roles: Record<string, string> }>([
		{ name: "no other candidate", keyless: [], roles: {} },
		{ name: "a next candidate with no key", keyless: [B], roles: { smol: selector(KEYLESS_PROVIDER, B) } },
	])("keeps the provider's retries with $name", async ({ keyless, roles }) => {
		const { upstream, summary, refusedRequests } = await compactAfterTwoTurns([A], keyless, roles, SHORT_CAP_MS);

		expect(summary).toContain(`served by ${A}`);
		expect(refusedRequests).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The look-ahead resolves a later candidate's real key before the summary
	// request, so a failing key command runs even on a healthy model; the
	// summarizer still serves and never sends to the keyless fallback.
	it("resolves a fallback's key before a healthy summary request", async () => {
		const keyDir = TempDir.createSync("@pi-rate-limit-side-key-");
		cleanups.push(() => keyDir.removeSync());
		const ran = keyDir.join("ran");
		const { upstream, summary } = await compactAfterTwoTurns(
			[A],
			[B],
			{ smol: selector(KEYLESS_PROVIDER, B) },
			undefined,
			{
				keylessKey: `!touch ${ran}`,
				healthyA: true,
				// Only the compaction is under test: anything earlier that ran the command is forgotten.
				beforeCompaction: async () => {
					await fs.promises.rm(ran, { force: true });
				},
			},
		);

		expect(summary).toContain(`served by ${A}`);
		expect(upstream.requests[B] ?? 0).toBe(0);
		expect(fs.existsSync(ran)).toBe(true);
	});

	// B's key resolves for the look-ahead that lets A hand its rate limit on and
	// is gone by B's own attempt. No model was sent after A, so the walk returns
	// to A with the provider's retries, which outlast its short cap.
	it("returns to the refusing candidate with the provider's retries when the next one loses its key", async () => {
		const { upstream, summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{
				beforeCompaction: (kit, upstream) => {
					const requestedBefore = upstream.requests[A] ?? 0;
					withoutKey(kit, model => model.id === B && (upstream.requests[A] ?? 0) > requestedBefore);
				},
			},
		);

		expect(summary).toContain(`served by ${A}`);
		expect(refusedRequests).toBeGreaterThan(2);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The look-ahead only asks whether B has a key, so its lookup does not make
	// B's credential the session's; the lookup of B's own attempt does.
	it.each<{ name: string; healthyA: boolean }>([
		{ name: "looks up a fallback it does not send to without recording its credential", healthyA: true },
		{ name: "records the fallback's credential from the lookup of its own attempt", healthyA: false },
	])("$name", async ({ healthyA }) => {
		const lookups: KeyLookupOptions[] = [];
		const { summary } = await compactAfterTwoTurns([A, B], [], { smol: selector(PROVIDER, B) }, undefined, {
			healthyA,
			beforeCompaction: kit => {
				const get = kit.authStorage.keys.get.bind(kit.authStorage.keys);
				vi.spyOn(kit.authStorage.keys, "get").mockImplementation((provider, sessionId, options) => {
					if (options?.modelId === B) lookups.push(options);
					return get(provider, sessionId, options);
				});
			},
		});

		expect(summary).toContain(`served by ${healthyA ? A : B}`);
		expect(lookups.length).toBeGreaterThan(0);
		expect(lookups.some(options => options?.recordAffinity !== false)).toBe(!healthyA);
	});
});

describe("the advisor's fallback chain", () => {
	async function reviewOneTurn(
		keyed: string[],
		keyless: string[],
		chain: string[],
		/** The model whose reply ends the review; unset waits for the advisor to settle. */
		servingModel: string | undefined,
		options: {
			refuseAForMs?: number;
			/** A chain model whose credential lookup throws (an unreachable credential store). */
			throwingKeyFor?: string;
			setup?: (upstream: Upstream) => void;
			/** `retry.fallbackOn`; unset keeps the setting's default. */
			fallbackOn?: "any" | "usage-limit" | "except-usage-limit";
		} = {},
	): Promise<{ upstream: Upstream; caughtUp: boolean }> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.refuse(A, options.refuseAForMs);
		options.setup?.(upstream);
		const kit = createKit(upstream, keyed, { keyless });
		const throwingKeyFor = options.throwingKeyFor;
		if (throwingKeyFor) {
			const getApiKey = kit.modelRegistry.getApiKey.bind(kit.modelRegistry);
			vi.spyOn(kit.modelRegistry, "getApiKey").mockImplementation(async (model, ...rest) => {
				if (model.id === throwingKeyFor) throw new Error("credential store unreachable");
				return getApiKey(model, ...rest);
			});
		}
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"compaction.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			...RETRY_SETTINGS,
			"retry.fallbackChains": chain.length > 0 ? { [selector(PROVIDER, A)]: chain } : {},
			...(options.fallbackOn ? { "retry.fallbackOn": options.fallbackOn } : {}),
		});
		settings.setModelRole("advisor", selector(PROVIDER, A));
		const session = await createSession(kit, MAIN, settings);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.prompt("only task");
		await session.waitForIdle();
		// The advisor reviews after the turn, off the prompt's path. A serving
		// model's reply ends the wait; so does the advisor settling or giving up.
		const settled = session.waitForAdvisorCatchup(15_000, { waitThroughRecovery: true });
		const caughtUp = await (servingModel === undefined
			? settled
			: Promise.race([upstream.servedBy(servingModel).then(() => true), settled]));
		return { upstream, caughtUp };
	}

	it("costs the refusing advisor model one request when its chain's next model is usable", async () => {
		const { upstream } = await reviewOneTurn([MAIN, A, B], [], [selector(PROVIDER, B)], B);

		expect(upstream.requests[A]).toBe(1);
	});

	// The walk meets B first, and B's lookup throws: it must still reach C, the
	// entry the look-ahead counted when it took A's rate limit after one request.
	it("reaches a later model when an earlier fallback's credential lookup throws", async () => {
		const { upstream } = await reviewOneTurn([MAIN, A, B, C], [], [selector(PROVIDER, B), selector(PROVIDER, C)], C, {
			throwingKeyFor: B,
		});

		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	it("costs each refusing advisor model one request while a later model is usable", async () => {
		const { upstream } = await reviewOneTurn([MAIN, A, B, C], [], [selector(PROVIDER, B), selector(PROVIDER, C)], C, {
			setup: upstream => upstream.refuse(B),
		});
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBe(1);
		expect(upstream.requests[C]).toBe(1);
	});

	// The last chain entry has no usable successor, so its request keeps the
	// provider's retries; those outlast B's short cap and B serves.
	it("lets the advisor's last chain model keep its retries until it serves", async () => {
		const { upstream } = await reviewOneTurn([MAIN, A, B], [], [selector(PROVIDER, B)], B, {
			setup: upstream => upstream.refuse(B, SHORT_CAP_MS),
		});
		expect(upstream.requests[B]).toBeGreaterThan(1);
	});

	it.each<{ name: string; keyless: string[]; chain: string[] }>([
		{ name: "no chain", keyless: [], chain: [] },
		{ name: "a chain whose model has no key", keyless: [B], chain: [selector(KEYLESS_PROVIDER, B)] },
	])("keeps the provider's retries with $name", async ({ keyless, chain }) => {
		const { upstream } = await reviewOneTurn([MAIN, A], keyless, chain, A, { refuseAForMs: SHORT_CAP_MS });

		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The fixture's 429 reads as a usage limit once it arrives. `usage-limit`
	// admits that class, so the refusal reaches the chain after one request.
	it("costs the refusing advisor model one request when retry.fallbackOn admits its rate limit", async () => {
		const { upstream } = await reviewOneTurn([MAIN, A, B], [], [selector(PROVIDER, B)], B, {
			fallbackOn: "usage-limit",
		});

		expect(upstream.requests[A]).toBe(1);
	});

	// `except-usage-limit` does not admit a usage-class 429, so recovery cannot
	// move on: A keeps its provider retries and serves once its cap clears.
	it("keeps the provider's retries when retry.fallbackOn does not admit the rate limit", async () => {
		const { upstream } = await reviewOneTurn([MAIN, A, B], [], [selector(PROVIDER, B)], A, {
			refuseAForMs: SHORT_CAP_MS,
			fallbackOn: "except-usage-limit",
		});

		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// `usage-limit` does not admit a 429 that is not a usage limit and never
	// clears. The one request that fast-failed is sent again with the provider's
	// retries, and that resend leaves the batch's failure count as it was, so the
	// batch gets every provider retry it gets without the fast-fail (three
	// failed requests of 11 sends each) plus the one fast-failed request.
	it("gives a never-clearing rate limit that recovery does not admit all its provider retries", async () => {
		const { upstream, caughtUp } = await reviewOneTurn([MAIN, A, B], [], [selector(PROVIDER, B)], undefined, {
			setup: upstream => upstream.deny(A, 429, "Too many requests"),
			fallbackOn: "usage-limit",
		});

		expect(caughtUp).toBe(true);
		expect(upstream.requests[A]).toBe(34);
		expect(upstream.requests[B] ?? 0).toBe(0);
	}, 30_000);

	// A and B hand their admitted (usage-class) 429s down the chain; C's 429 is
	// one `usage-limit` does not admit, so C gets its provider retries, and D,
	// the entry that let C fast-fail, is never sent. Each switch to the next
	// route counts as one of the batch's three failed requests, so the batch
	// ends instead of walking the chain again and again.
	it("gives a later model's rate limit that recovery does not admit its provider retries, then ends the batch", async () => {
		const { upstream, caughtUp } = await reviewOneTurn(
			[MAIN, A, B, C, D],
			[],
			[selector(PROVIDER, B), selector(PROVIDER, C), selector(PROVIDER, D)],
			undefined,
			{
				setup: upstream => {
					upstream.refuse(B);
					upstream.deny(C, 429, "Too many requests");
				},
				fallbackOn: "usage-limit",
			},
		);

		expect(caughtUp).toBe(true);
		expect(upstream.requests[C] ?? 0).toBeGreaterThan(1);
		expect(upstream.requests[D] ?? 0).toBe(0);
	}, 30_000);

	// A and B move the batch on after one request each, which spends two of its
	// three failed requests. A move from C would end the batch before D is sent,
	// so C does not give up its provider retries for it.
	it("keeps the provider's retries when moving on would end the batch", async () => {
		const { upstream, caughtUp } = await reviewOneTurn(
			[MAIN, A, B, C, D],
			[],
			[selector(PROVIDER, B), selector(PROVIDER, C), selector(PROVIDER, D)],
			undefined,
			{
				setup: upstream => {
					upstream.refuse(B);
					upstream.refuse(C);
				},
			},
		);

		expect(caughtUp).toBe(true);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBe(1);
		expect(upstream.requests[C] ?? 0).toBeGreaterThan(1);
	}, 30_000);
});

describe("the title generator's model list", () => {
	async function titleWith(
		keyed: string[],
		keyless: string[],
		roles: Record<string, string>,
		refuseAForMs?: number,
		options: {
			keylessKey?: string;
			healthyA?: boolean;
			setup?: (upstream: Upstream) => void;
			beforeTitle?: (kit: LeanSessionKit, upstream: Upstream) => void;
		} = {},
	): Promise<{ upstream: Upstream; title: string | null }> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		if (!options.healthyA) upstream.refuse(A, refuseAForMs);
		options.setup?.(upstream);
		const kit = createKit(upstream, keyed, { keyless, keylessKey: options.keylessKey });
		options.beforeTitle?.(kit, upstream);
		const settings = Settings.isolated({ ...RETRY_SETTINGS, modelRoles: roles });
		const title = await generateSessionTitle(
			"Investigate the resolver",
			kit.modelRegistry,
			settings,
			"title-session",
		);
		return { upstream, title };
	}

	it("costs the refusing title model one request when the next title model is usable", async () => {
		const { upstream, title } = await titleWith([A, B], [], {
			tiny: selector(PROVIDER, A),
			commit: selector(PROVIDER, B),
		});

		expect(title?.toLowerCase()).toContain(B);
		expect(upstream.requests[A]).toBe(1);
	});

	it("does not send to the refusing title model again when the next one is refused too", async () => {
		const { upstream, title } = await titleWith(
			[A, B],
			[],
			{ tiny: selector(PROVIDER, A), commit: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{ setup: upstream => upstream.refuse(B) },
		);
		expect(title).toBeNull();
		expect(upstream.requests[A]).toBe(1);
	});

	// The look-ahead before A's request finds no key for B; B's key resolves once
	// A has been requested, and B's own attempt must read it again rather than
	// reuse that earlier miss.
	it("resolves a later title model's key again when its own attempt starts", async () => {
		const { upstream, title } = await titleWith(
			[A, B],
			[],
			{ tiny: selector(PROVIDER, A), commit: selector(PROVIDER, B) },
			undefined,
			{
				healthyA: true,
				setup: upstream => upstream.deny(A, 400, "This model does not support the requested title"),
				beforeTitle: (kit, upstream) => withoutKey(kit, model => model.id === B && !upstream.requests[A]),
			},
		);

		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B] ?? 0).toBe(1);
		expect(title?.toLowerCase()).toContain(B);
	});

	// Each step's look-ahead asks afresh. At A's step B has no key and C has
	// one, so A fast-fails; by B's step B has its key and C has lost it, so B
	// keeps its provider retries and serves once its cap clears.
	it("judges the later title models afresh at each step of the walk", async () => {
		const { upstream, title } = await titleWith(
			[A, B, C],
			[],
			{ tiny: selector(PROVIDER, A), commit: selector(PROVIDER, B), smol: selector(PROVIDER, C) },
			undefined,
			{
				setup: upstream => upstream.refuse(B, SHORT_CAP_MS),
				beforeTitle: (kit, upstream) =>
					withoutKey(
						kit,
						model => (model.id === B && !upstream.requests[A]) || (model.id === C && !!upstream.requests[A]),
					),
			},
		);

		expect(upstream.requests[B] ?? 0).toBeGreaterThan(1);
		expect(title?.toLowerCase()).toContain(B);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[C] ?? 0).toBe(0);
	});

	// The title generator's own transient retry spaces its three attempts a few
	// seconds apart: with single requests it would give up inside the 20 s cap.
	it.each<{ name: string; keyless: string[]; roles: Record<string, string> }>([
		{ name: "no other title model", keyless: [], roles: { tiny: selector(PROVIDER, A) } },
		{
			name: "a next title model with no key",
			keyless: [B],
			roles: { tiny: selector(PROVIDER, A), commit: selector(KEYLESS_PROVIDER, B) },
		},
	])("keeps the provider's retries with $name", async ({ keyless, roles }) => {
		const { upstream, title } = await titleWith([A], keyless, roles, SHORT_CAP_MS);

		expect(title?.toLowerCase()).toContain(A);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The look-ahead resolves a later title model's real key before the request,
	// so a failing key command runs even on a healthy title model; titling still
	// serves and never sends to the keyless fallback.
	it("resolves a fallback's key before a healthy title request", async () => {
		const keyDir = TempDir.createSync("@pi-rate-limit-side-key-");
		cleanups.push(() => keyDir.removeSync());
		const ran = keyDir.join("ran");
		const { upstream, title } = await titleWith(
			[A],
			[B],
			{ tiny: selector(PROVIDER, A), commit: selector(KEYLESS_PROVIDER, B) },
			undefined,
			{ keylessKey: `!touch ${ran}`, healthyA: true },
		);

		expect(title?.toLowerCase()).toContain(A);
		expect(upstream.requests[A]).toBe(1);
		expect(fs.existsSync(ran)).toBe(true);
	});
});

describe("omp auth-gateway stdio's selector candidates", () => {
	async function ask(
		keyed: string[],
		chain: string[],
		stream: boolean | undefined,
		refuseAForMs?: number,
		options: RegistryOptions & {
			path?: string;
			healthyA?: boolean;
			selector?: string;
			setup?: (upstream: Upstream) => void;
			/** Runs once the registry exists, before the request. */
			beforeRoute?: (kit: LeanSessionKit, upstream: Upstream) => void;
			/** Sent as the body's `prompt_cache_key`: the credential session the gateway resolves under. */
			sessionKey?: string;
		} = {},
	): Promise<{ upstream: Upstream; status: number; text: string }> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		if (!options.healthyA) upstream.refuse(A, refuseAForMs);
		options.setup?.(upstream);
		const kit = createKit(upstream, keyed, options);
		options.beforeRoute?.(kit, upstream);
		const settings = Settings.isolated({
			...RETRY_SETTINGS,
			"retry.fallbackChains": chain.length > 0 ? { [selector(PROVIDER, A)]: chain } : {},
		});
		const router = createSelectorRouter(kit.authStorage, settings, kit.modelRegistry);
		cleanups.push(() => router.close());
		const piNative = options.path === "/v1/pi/stream";
		const response = await router.route(
			new Request(`http://stdio${options.path ?? "/v1/messages"}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: options.selector ?? selector(PROVIDER, A),
					max_tokens: 64,
					...(stream === undefined ? {} : { stream }),
					...(options.sessionKey === undefined ? {} : { prompt_cache_key: options.sessionKey }),
					...(piNative
						? { context: { systemPrompt: [], messages: [{ role: "user", content: "Say hi" }] } }
						: { messages: [{ role: "user", content: "Say hi" }] }),
				}),
			}),
		);
		return { upstream, status: response.status, text: await response.text() };
	}

	it("costs the refusing candidate one request when another candidate remains", async () => {
		const { upstream, status, text } = await ask([A, B], [selector(PROVIDER, B)], false);

		expect(status).toBe(200);
		expect(text).toContain(`served by ${B}`);
		expect(upstream.requests[A]).toBe(1);
	});

	// The registry counts an `auth: none` provider as usable, but the gateway
	// resolves no credential for it: it is no route, so A keeps its retries.
	it("keeps the provider's retries when an auth:none fallback has no gateway credential", async () => {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.refuse(A, SHORT_CAP_MS);
		const kit = new LeanSessionKit("pi-rate-limit-auth-none-", {
			keys: [PROVIDER],
			registry: (authStorage, modelsPath) => {
				fs.writeFileSync(
					modelsPath,
					JSON.stringify({
						providers: {
							[PROVIDER]: {
								api: "anthropic-messages",
								baseUrl: upstream.origin,
								apiKey: FIXTURE_KEY,
								models: [modelSpec(A)],
							},
							[KEYLESS_PROVIDER]: {
								api: "anthropic-messages",
								baseUrl: upstream.origin,
								auth: "none",
								models: [modelSpec(B)],
							},
						},
					}),
				);
				return new ModelRegistry(authStorage, modelsPath);
			},
		});
		cleanups.push(() => kit[Symbol.asyncDispose]());
		const fallback = kit.modelRegistry.find(KEYLESS_PROVIDER, B);
		expect(fallback).toBeDefined();
		// Control: the registry gives auth:none a key, but the gateway's storage has no credential.
		expect(await kit.modelRegistry.getApiKey(fallback!)).toBeTruthy();
		expect(await kit.authStorage.keys.getWithCredential(KEYLESS_PROVIDER)).toBeUndefined();
		const settings = Settings.isolated({
			...RETRY_SETTINGS,
			"retry.fallbackChains": { [selector(PROVIDER, A)]: [selector(KEYLESS_PROVIDER, B)] },
		});
		const router = createSelectorRouter(kit.authStorage, settings, kit.modelRegistry);
		cleanups.push(() => router.close());
		const response = await router.route(
			new Request("http://stdio/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: selector(PROVIDER, A),
					max_tokens: 64,
					stream: false,
					messages: [{ role: "user", content: "Say hi" }],
				}),
			}),
		);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The look-ahead asks for the fallback's credential under the session that
	// dispatch derives for the request, so both lookups name the same session.
	it.each(["/v1/messages", "/v1/pi/stream"])(
		"looks up the fallback's credential under the session dispatch uses on %s",
		async path => {
			const seen: Array<string | undefined> = [];
			const { status, text } = await ask([A, B], [selector(PROVIDER, B)], false, undefined, {
				path,
				beforeRoute: kit => {
					const getKey = kit.authStorage.keys.getWithCredential.bind(kit.authStorage.keys);
					vi.spyOn(kit.authStorage.keys, "getWithCredential").mockImplementation(
						async (provider, sessionId, options) => {
							if (provider === PROVIDER && options?.modelId === B) seen.push(sessionId);
							return getKey(provider, sessionId, options);
						},
					);
				},
			});
			expect(status).toBe(200);
			expect(text).toContain(`served by ${B}`);
			// Control: the look-ahead and the dispatch to B each looked the credential up.
			expect(seen.length).toBeGreaterThanOrEqual(2);
			expect(seen[0]).toBeTruthy();
			expect(new Set(seen).size).toBe(1);
		},
	);

	it("keeps the provider's retries with no other candidate", async () => {
		const { upstream, status, text } = await ask([A], [], false, SHORT_CAP_MS);

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
	});

	// A streamed reply starts (status 200) before the provider answers, so the
	// walk cannot move on: the provider keeps its retries even with a chain.
	it("keeps the provider's retries for a streamed reply, whose walk cannot move on", async () => {
		const { upstream, status, text } = await ask([A, B], [selector(PROVIDER, B)], true, SHORT_CAP_MS);

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// A candidate whose key does not resolve is no route, so the primary keeps its
	// provider retries.
	it("keeps the provider's retries when the only other candidate has no key", async () => {
		const { upstream, status, text } = await ask([A], [selector(KEYLESS_PROVIDER, B)], false, SHORT_CAP_MS, {
			keyless: [B],
		});

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
	});

	// A chat route never sends to an embedding model, so it is no route for the
	// request and the primary keeps its provider retries.
	it.each(["/v1/messages", "/v1/pi/stream"])(
		"keeps the provider's retries on %s when the only other candidate is not a chat model",
		async path => {
			const { upstream, status, text } = await ask([A, B], [selector(PROVIDER, B)], false, SHORT_CAP_MS, {
				path,
				embedding: [B],
			});

			expect(upstream.requests[A]).toBeGreaterThan(1);
			expect(status).toBe(200);
			expect(text).toContain(`served by ${A}`);
			expect(upstream.requests[B] ?? 0).toBe(0);
		},
	);

	it.each(["/v1/messages", "/v1/pi/stream"])(
		"hands the refusal past a non-chat candidate on %s to the next chat model",
		async path => {
			const { upstream, status, text } = await ask(
				[A, B, C],
				[selector(PROVIDER, B), selector(PROVIDER, C)],
				false,
				undefined,
				{ path, embedding: [B] },
			);

			expect(status).toBe(200);
			expect(text).toContain(`served by ${C}`);
			expect(upstream.requests[A]).toBe(1);
			expect(upstream.requests[B] ?? 0).toBe(0);
		},
	);

	// Each step's look-ahead asks afresh. At A's step B has no credential and C
	// has one, so A fast-fails; by B's step B has its credential and C has lost
	// it, so B keeps its provider retries and serves once its cap clears.
	it("judges the later candidates afresh at each step of the walk", async () => {
		const { upstream, status, text } = await ask(
			[A, B, C],
			[selector(PROVIDER, B), selector(PROVIDER, C)],
			false,
			undefined,
			{
				setup: upstream => upstream.refuse(B, SHORT_CAP_MS),
				beforeRoute: (kit, upstream) => {
					const getKey = kit.authStorage.keys.getWithCredential.bind(kit.authStorage.keys);
					vi.spyOn(kit.authStorage.keys, "getWithCredential").mockImplementation(
						async (provider, sessionId, options) => {
							if (options?.modelId === B && !upstream.requests[A]) return undefined;
							if (options?.modelId === C && upstream.requests[A]) return undefined;
							return getKey(provider, sessionId, options);
						},
					);
				},
			},
		);

		expect(upstream.requests[B] ?? 0).toBeGreaterThan(1);
		expect(status).toBe(200);
		expect(text).toContain(`served by ${B}`);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[C] ?? 0).toBe(0);
	});

	// `/v1/pi/stream` streams unless the body says `stream: false`, so with the
	// flag left out its walk cannot move on either.
	it("keeps the provider's retries for a pi-native reply that does not say it streams", async () => {
		const { upstream, status } = await ask([A, B], [selector(PROVIDER, B)], undefined, SHORT_CAP_MS, {
			path: "/v1/pi/stream",
		});

		expect(status).toBe(200);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// With `stream: false` the pi-native route answers with the error's own
	// status, so its walk can move on like any request that is not streamed.
	it("costs the refusing candidate one request for a pi-native reply that says it does not stream", async () => {
		const { upstream, status, text } = await ask([A, B], [selector(PROVIDER, B)], false, undefined, {
			path: "/v1/pi/stream",
		});

		expect(status).toBe(200);
		expect(text).toContain(`served by ${B}`);
		expect(upstream.requests[A]).toBe(1);
	});

	// Moving on from A is final: a later failure does not send to A again.
	it.each<{ name: string; setup: (upstream: Upstream) => void }>([
		{ name: "is rate limited too", setup: upstream => upstream.refuse(B) },
		{ name: "refuses access", setup: upstream => upstream.deny(B) },
	])("does not send to the refusing model again when the next candidate $name", async ({ setup }) => {
		const { upstream, status } = await ask(
			[A, B],
			[selector(PROVIDER, B), selector(KEYLESS_PROVIDER, C)],
			false,
			SHORT_CAP_MS,
			{ keyless: [C], setup },
		);
		expect(status).not.toBe(200);
		expect(upstream.requests[A]).toBe(1);
	});

	it("returns the next candidate's HTTP 400 without sending to the refusing model again", async () => {
		const { upstream, status } = await ask([A, B], [selector(PROVIDER, B)], false, SHORT_CAP_MS, {
			setup: upstream => upstream.deny(B, 400, "Unsupported parameter: max_tokens is not supported with this model"),
		});
		expect(status).toBe(400);
		expect(upstream.requests[A]).toBe(1);
	});

	it("lets the last candidate keep its retries", async () => {
		const { upstream } = await ask([A, B], [selector(PROVIDER, B)], false, undefined, {
			setup: upstream => upstream.refuse(B, 60_000),
		});
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBeGreaterThan(1);
	});

	// The look-ahead resolves the fallback's key before the primary's request,
	// so a failing key command runs even when the primary is healthy.
	it("resolves a fallback's key before a healthy primary's request", async () => {
		const keyDir = TempDir.createSync("@pi-rate-limit-side-key-");
		cleanups.push(() => keyDir.removeSync());
		const ran = keyDir.join("ran");
		const { upstream, status, text } = await ask([A], [selector(KEYLESS_PROVIDER, B)], false, undefined, {
			keyless: [B],
			keylessKey: `!touch ${ran}`,
			healthyA: true,
		});

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBe(1);
		expect(fs.existsSync(ran)).toBe(true);
	});

	// The look-ahead only asks whether the fallback's credential resolves, so its
	// lookup does not make that credential the request session's; dispatch does.
	it.each<{ name: string; healthyA: boolean }>([
		{ name: "checks a fallback it does not send to without recording its credential", healthyA: true },
		{ name: "records the fallback's credential when dispatch sends to it", healthyA: false },
	])("$name", async ({ healthyA }) => {
		const lookups: KeyLookupOptions[] = [];
		const { status, text } = await ask([A, B], [selector(PROVIDER, B)], false, undefined, {
			healthyA,
			sessionKey: STDIO_SESSION,
			beforeRoute: kit => {
				const getWithCredential = kit.authStorage.keys.getWithCredential.bind(kit.authStorage.keys);
				vi.spyOn(kit.authStorage.keys, "getWithCredential").mockImplementation((provider, sessionId, options) => {
					if (options?.modelId === B) lookups.push(options);
					return getWithCredential(provider, sessionId, options);
				});
			},
		});

		expect(status).toBe(200);
		expect(text).toContain(`served by ${healthyA ? A : B}`);
		expect(lookups.length).toBeGreaterThan(0);
		expect(lookups.some(options => options?.recordAffinity !== false)).toBe(!healthyA);
	});
});
