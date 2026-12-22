import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, SimpleStreamOptions, Usage } from "@oh-my-pi/pi-ai";
import {
	armClaudeCacheKeepalive,
	resetClaudeCacheKeepaliveForTesting,
	settleClaudeCacheKeepalive,
} from "@oh-my-pi/pi-ai/providers/anthropic-cache-keepalive";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import {
	type CacheBridgeCompactor,
	type CacheBridgeOutcome,
	CacheWarmer,
	type CacheRefreshOutcome,
	type CacheWarmerDeps,
	type CacheWarmingRefreshEnd,
	type CacheWarmingRefreshStart,
	type CacheWarmingStrategy,
	type CacheWarmStream,
	capCacheWarmingMode,
	getCacheWarmingDelayMs,
	isReplayable,
	type PromptCacheChange,
	promptCacheTtlMs,
	resolveBridgeCompactionThreshold,
	resolvePromptCacheTier,
} from "../src/session/cache-warmer";
import { promptCacheStatus } from "../src/session/prompt-cache-status";

const SHORT_DELAY_MS = 4.5 * 60_000; // 90% of the 300s short tier
const LONG_DELAY_MS = 54 * 60_000; // 90% of the 3600s long tier
const PROMPT_TOKENS = 100_000;
/** A gateway reusing the provider id: the catalog declares no refresh for it. */
const GATEWAY_BASE_URL = "https://claude-gateway.example.com";
const BEDROCK = "https://bedrock-runtime.us-east-1.amazonaws.com";
const CONVERSE_ID = "us.anthropic.claude-sonnet-4-6";

function makeModel<TApi extends Api = "anthropic-messages">(overrides: Partial<ModelSpec<TApi>> = {}): Model<TApi> {
	return buildModel({
		id: "claude-sonnet-5",
		name: "Claude Sonnet 5",
		api: "anthropic-messages",
		provider: "anthropic",
		// The official endpoint is what enables the 1h tier for OAuth seats.
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		promptCache: { short: 300, long: 3600 },
		contextWindow: 200_000,
		maxTokens: 8_192,
		...overrides,
	} as ModelSpec<TApi>);
}

const FREE = { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, pricingStatus: "free" } as const;

/** A Bedrock Converse model: the catalog declares a one-token replay as its refresh. */
function converseModel(overrides: Partial<ModelSpec<"bedrock-converse-stream">> = {}) {
	return makeModel<"bedrock-converse-stream">({
		id: CONVERSE_ID,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: BEDROCK,
		...overrides,
	});
}

/** Lifetime of the entry a request with `options` writes, or undefined when it writes none. */
function lifetimeOf(model: Model, options: SimpleStreamOptions | undefined, isOAuth = false): number | undefined {
	const tier = resolvePromptCacheTier(model, options, isOAuth);
	return tier && promptCacheTtlMs(model, tier);
}

type UsageTokens = Partial<Pick<Usage, "input" | "cacheRead" | "cacheWrite" | "output" | "cttl">>;

/** Usage with the given tokens; `dollars` overrides the billed total. */
function makeUsage(tokens: UsageTokens, dollars = 0): Usage {
	const usage: Usage = {
		input: tokens.input ?? 1,
		output: tokens.output ?? 0,
		cacheRead: tokens.cacheRead ?? 0,
		cacheWrite: tokens.cacheWrite ?? 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: dollars },
		...(tokens.cttl ? { cttl: tokens.cttl } : {}),
	};
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return usage;
}

function makeMessage(usage: Usage, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		timestamp: Date.now(),
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-5",
		usage,
		stopReason,
	};
}

/** `message` as the response from `model`. */
function replyFrom(model: Model, message: AssistantMessage): AssistantMessage {
	return { ...message, api: model.api, provider: model.provider, model: model.id };
}

type ReplayScript =
	/** Envelope carries `usage`, the model generates up to its output cap, then the stream completes. */
	| { kind: "generate"; usage: Usage }
	/** The replay completes without generating (e.g. a one-token cap on a non-thinking model). */
	| { kind: "done"; usage: Usage }
	/** A refresh stays in flight until its run is cancelled. */
	| { kind: "pending"; usage: Usage }
	/** The provider rejects the replay. */
	| { kind: "error" };

interface ReplayRecord {
	options?: SimpleStreamOptions;
	/** Event types the warmer actually consumed before it stopped reading. */
	consumed: AssistantMessageEvent["type"][];
}

/** A provider event stream that honors the replay's abort signal like a real stream. */
function scriptedStream(script: ReplayScript, record: ReplayRecord): CacheWarmStream {
	const signal = record.options?.signal;
	const events: AssistantMessageEvent[] = [];
	let final: AssistantMessage;
	if (script.kind === "error") {
		final = makeMessage(makeUsage({}), "error");
		events.push({ type: "error", reason: "error", error: final });
	} else {
		const partial = makeMessage(script.usage);
		events.push({ type: "start", partial });
		if (script.kind === "generate") {
			events.push({ type: "thinking_start", contentIndex: 0, partial });
			events.push({ type: "thinking_delta", contentIndex: 0, delta: "more thinking", partial });
			final = makeMessage(script.usage, "length");
			events.push({ type: "done", reason: "length", message: final });
		} else if (script.kind === "done") {
			final = partial;
			events.push({ type: "done", reason: "stop", message: final });
		} else {
			final = makeMessage(script.usage, "aborted");
		}
	}
	return {
		async *[Symbol.asyncIterator]() {
			for (const event of events) {
				if (signal?.aborted) return;
				record.consumed.push(event.type);
				yield event;
			}
			if (script.kind === "pending" && !signal?.aborted) {
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
			}
		},
		result: () => Promise.resolve(final),
	};
}

const replayStream = (options: SimpleStreamOptions | undefined, usage = makeUsage({ cacheRead: PROMPT_TOKENS })) =>
	scriptedStream({ kind: "generate", usage }, { options, consumed: [] });

interface Harness {
	warmer: CacheWarmer;
	replays: ReplayRecord[];
	script: ReplayScript;
	promptTokens: number;
	mode: "off" | "streaming" | "idle";
	current: boolean;
	warmed: Array<{ message: AssistantMessage; extensionOverride: boolean }>;
	refreshes: Array<({ type: "start" } & CacheWarmingRefreshStart) | ({ type: "end" } & CacheWarmingRefreshEnd)>;
}

function harness(overrides: Partial<CacheWarmerDeps> = {}, script?: ReplayScript): Harness {
	const state: Omit<Harness, "warmer"> = {
		replays: [],
		script: script ?? { kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) },
		promptTokens: PROMPT_TOKENS,
		mode: "idle",
		current: true,
		warmed: [],
		refreshes: [],
	};
	const warmer = new CacheWarmer({
		stream: (_model, _context, options) => {
			const record: ReplayRecord = { options, consumed: [] };
			state.replays.push(record);
			return scriptedStream(state.script, record);
		},
		getPromptTokens: () => state.promptTokens,
		getMode: () => state.mode,
		...overrides,
	});
	warmer.onWarmed = (message, extensionOverride) => state.warmed.push({ message, extensionOverride });
	warmer.onRefreshStart = refresh => state.refreshes.push({ type: "start", ...refresh });
	warmer.onRefreshEnd = refresh => state.refreshes.push({ type: "end", ...refresh });
	return Object.assign(state, { warmer });
}

/** Drains pending promise continuations after firing fake timers (no real time). */
async function drain(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

function start(h: Harness, options: SimpleStreamOptions = {}, model: Model = makeModel()): void {
	h.warmer.start({ model, context: { messages: [] }, options }, (): PromptCacheChange | undefined =>
		h.current ? undefined : { kind: "history" },
	);
}

async function advance(ms: number, times = 1): Promise<void> {
	for (let i = 0; i < times; i++) {
		vi.advanceTimersByTime(ms);
		await drain();
	}
}

/** A refresh lifecycle event for the default streaming anthropic model. */
function refreshEvent(
	type: "start" | "end",
	method: "replay" | "prewarm",
	end: object = {},
): Harness["refreshes"][number] {
	return {
		type,
		phase: "streaming",
		method,
		provider: "anthropic",
		model: "claude-sonnet-5",
		...end,
	} as Harness["refreshes"][number];
}

const nextWarmIn = (h: Harness, delay: number) => expect(h.warmer.status.nextWarmAt).toBe(Date.now() + delay);

describe("cache warming scheduling math", () => {
	test("caps, thresholds, and delays", () => {
		// A session cap lowers the configured mode but never raises it.
		expect(capCacheWarmingMode("idle", "streaming")).toBe("streaming");
		expect(capCacheWarmingMode("streaming", "idle")).toBe("streaming");
		expect(capCacheWarmingMode("off", "streaming")).toBe("off");
		// Bridge compaction starts at the lower of the window share and the token cap.
		expect(resolveBridgeCompactionThreshold(200_000, 60, 150_000)).toBe(120_000);
		expect(resolveBridgeCompactionThreshold(1_000_000, 60, 150_000)).toBe(150_000);
		expect(resolveBridgeCompactionThreshold(0, 60, 150_000)).toBe(150_000);
		// 90% of the TTL with a ten-second margin, clamped to 1ms, refusing tiny lifetimes.
		expect(getCacheWarmingDelayMs(300_000)).toBe(270_000);
		expect(getCacheWarmingDelayMs(3600_000)).toBe(3_240_000);
		expect(getCacheWarmingDelayMs(10_001)).toBe(1);
		expect(getCacheWarmingDelayMs(10_000)).toBeUndefined();
	});

	test("reads the tier matching the request retention and the OAuth default", () => {
		// PI_CACHE_RETENTION feeds the default tier; scrub it for the undefined-options assertions.
		const savedRetention = process.env.PI_CACHE_RETENTION;
		delete process.env.PI_CACHE_RETENTION;
		try {
			const model = makeModel();
			expect(lifetimeOf(model, { cacheRetention: "short" })).toBe(300_000);
			expect(lifetimeOf(model, { cacheRetention: "long" })).toBe(3_600_000);
			expect(lifetimeOf(model, undefined)).toBe(300_000);
			// OAuth seats default to the 1h tier, but an explicit retention still wins.
			expect(lifetimeOf(model, undefined, true)).toBe(3_600_000);
			expect(lifetimeOf(model, { cacheRetention: "short" }, true)).toBe(300_000);
			// A tier without a declared lifetime is assumed to last five minutes; caching off writes no entry.
			expect(lifetimeOf({ ...model, promptCache: undefined }, undefined)).toBe(300_000);
			expect(lifetimeOf(model, { cacheRetention: "none" })).toBeUndefined();
		} finally {
			if (savedRetention !== undefined) process.env.PI_CACHE_RETENTION = savedRetention;
		}
	});

	test("uses the actual short TTL when Bedrock emits its five-minute fallback for long retention", () => {
		const bedrockMessages = makeModel({
			provider: "amazon-bedrock",
			baseUrl: `${BEDROCK}/anthropic`,
			promptCache: { short: 300 },
			compat: { supportsLongCacheRetention: false },
		});
		expect(lifetimeOf(bedrockMessages, { cacheRetention: "long" })).toBe(300_000);

		const converse = makeModel<"bedrock-converse-stream">({
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: BEDROCK,
			compat: {
				promptCacheMode: "explicit",
				supportsLongPromptCacheRetention: false,
				promptCacheMinimumTokens: 0,
				promptCacheMaximumCheckpoints: 2,
			},
		});
		expect(lifetimeOf(converse, { cacheRetention: "long" })).toBe(300_000);
		converse.compat.supportsLongPromptCacheRetention = true;
		expect(lifetimeOf(converse, { cacheRetention: "long" })).toBe(3_600_000);
	});

	test("rejects budget-based reasoning replays on Converse but preserves adaptive and effort models", () => {
		const model = makeModel({ thinking: { mode: "anthropic-budget-effort", efforts: [Effort.High] } });
		expect(isReplayable(model, { reasoning: Effort.High })).toBe(false);
		model.thinking = { mode: "anthropic-adaptive", efforts: [Effort.High] };
		expect(isReplayable(model, { reasoning: Effort.High })).toBe(true);
		expect(isReplayable(model, { reasoning: Effort.High, forceReasoningOff: true })).toBe(true);
		expect(isReplayable(model, undefined)).toBe(true);
		model.thinking = { mode: "budget", efforts: [Effort.High], requiresEffort: true };
		expect(isReplayable(model, undefined)).toBe(false);

		const bedrock = makeModel<"bedrock-converse-stream">({
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: BEDROCK,
			thinking: { mode: "budget", efforts: [Effort.High], requiresEffort: true },
			promptCache: undefined,
		});
		expect(isReplayable(bedrock, { reasoning: Effort.High })).toBe(false);
		expect(isReplayable(bedrock, undefined)).toBe(false);
		expect(isReplayable(bedrock, { forceReasoningOff: true })).toBe(false);
		bedrock.thinking = { mode: "anthropic-adaptive", efforts: [Effort.High], requiresEffort: true };
		expect(isReplayable(bedrock, { forceReasoningOff: true })).toBe(true);
		bedrock.thinking = { mode: "effort", efforts: [Effort.High] };
		expect(isReplayable(bedrock, { reasoning: Effort.High })).toBe(false);

		const openai = makeModel<"openai-responses">({
			id: "gpt-5.4",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
		});
		expect(isReplayable(openai, { reasoning: Effort.High })).toBe(true);
	});
});

describe("cache warmer lifecycle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		resetClaudeCacheKeepaliveForTesting();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("replays a Converse request under a one-token cap, reads it to its end, and re-arms on a hit", async () => {
		const h = harness();
		const model = converseModel({ thinking: { mode: "anthropic-adaptive", efforts: [Effort.High] } });
		start(h, { reasoning: Effort.High, maxTokens: 4_096 }, model);
		expect(h.warmer.status).toMatchObject({ state: "scheduled", decision: { method: "replay" } });
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toMatchObject([
			{
				consumed: ["start", "thinking_start", "thinking_delta", "done"],
			},
		]);
		expect(h.replays[0]?.options?.prewarm).toBeUndefined();
		expect(h.replays[0]?.options?.signal?.aborted).toBe(false);
		const usage = h.warmed[0]?.message.usage;
		expect(usage?.cacheRead).toBe(PROMPT_TOKENS);
		const served = { provider: "amazon-bedrock", model: CONVERSE_ID };
		expect(h.refreshes).toEqual([
			refreshEvent("start", "replay", served),
			refreshEvent("end", "replay", { ...served, outcome: "hit", usage }),
		]);
		expect(h.warmer.status.state).toBe("scheduled");
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(2);
	});

	test("never warms a provider the catalog declares no refresh for", async () => {
		const h = harness();
		const model = makeModel<"openai-responses">({
			id: "gpt-5.4",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			promptCache: undefined,
		});
		start(h, {}, model);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "provider has no prompt-cache refresh" });
		// The entry is still tracked, at the assumed five-minute lifetime.
		h.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({ cacheRead: PROMPT_TOKENS }))));
		expect(h.warmer.confirmedEntry).toMatchObject({ tier: "short", ttlMs: 300_000 });
		await advance(SHORT_DELAY_MS, 3);
		expect(h.replays).toHaveLength(0);

		// A gateway reusing the anthropic provider id may reject the pre-warm, so it is not warmed either.
		const gateway = harness();
		start(gateway, {}, makeModel({ baseUrl: GATEWAY_BASE_URL }));
		expect(gateway.warmer.status).toMatchObject({
			state: "inactive",
			reason: "provider has no prompt-cache refresh",
		});
		await advance(SHORT_DELAY_MS, 3);
		expect(gateway.replays).toHaveLength(0);

		const free = harness();
		const freeEndpoint = makeModel({ ...FREE, baseUrl: GATEWAY_BASE_URL });
		start(free, {}, freeEndpoint);
		free.warmer.onResponse(replyFrom(freeEndpoint, makeMessage(makeUsage({ cacheRead: PROMPT_TOKENS }))));
		expect(free.warmer.status).toMatchObject({
			state: "inactive",
			reason: "provider has no prompt-cache refresh",
		});
		await advance(SHORT_DELAY_MS, 3);
		expect(free.replays).toHaveLength(0);
	});

	test("stops warming when the response used no prompt cache", async () => {
		const h = harness();
		start(h);
		h.warmer.onResponse(makeMessage(makeUsage({})));
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "response used no prompt cache" });
		await advance(SHORT_DELAY_MS, 3);
		expect(h.replays).toHaveLength(0);
	});

	test("a free prefix at the reuse floor refreshes once, then waits for another real reply", async () => {
		const model = makeModel(FREE);
		const h = harness();
		start(h, {}, model);
		h.warmer.onResponse(makeMessage(makeUsage({ cacheRead: 2_048, cacheWrite: 2_048 })));
		expect(h.warmer.status).toMatchObject({ state: "scheduled", decision: { action: "warm", expectedSavings: 0 } });
		await advance(SHORT_DELAY_MS, 3);
		expect(h.replays).toHaveLength(1);
		expect(h.warmer.status.state).toBe("inactive");

		start(h, {}, model);
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 4_096 })));
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(2);
	});

	test("only the confirmed free prefix counts, weighted by the chance of returning from idle", async () => {
		const model = converseModel(FREE);
		for (const [tokens, idle, count] of [
			[4_095, false, 0],
			[4_096, false, 1],
			[27_306, true, 0],
			[27_307, true, 1],
		] as const) {
			const h = harness();
			start(h, {}, model);
			const usage = makeUsage({ input: PROMPT_TOKENS, cacheRead: tokens });
			h.warmer.onResponse(replyFrom(model, makeMessage(usage)));
			if (idle) h.warmer.onAgentSettled();
			await advance(SHORT_DELAY_MS, 2);
			expect(h.replays).toHaveLength(count);
		}
	});

	test("missing, aborted, mismatched, charged or unpriced replies cannot unlock a free refresh", async () => {
		const model = makeModel(FREE);
		const usage = makeUsage({ cacheRead: PROMPT_TOKENS });
		for (const [requested, reply] of [
			[model, undefined],
			[model, makeMessage(usage, "aborted")],
			[model, { ...makeMessage(usage), model: "another-model" }],
			[model, makeMessage(makeUsage({ cacheRead: PROMPT_TOKENS }, 0.01))],
			[model, makeMessage({ ...usage, credits: { committedCost: 1 } })],
			[model, makeMessage({ ...usage, tokensMissing: true })],
			[model, makeMessage({ ...usage, aiuMissing: true })],
			[model, makeMessage({ ...usage, aiu: { nano: 1 } })],
			[model, makeMessage({ ...usage, premiumRequests: 1 })],
			[model, makeMessage({ ...usage, credits: { cost: 1 } })],
			[model, makeMessage({ ...usage, credits: { acuCost: 1 } })],
			[makeModel({ cost: FREE.cost }), makeMessage(usage)],
		] as const) {
			const h = harness();
			start(h, {}, requested);
			if (reply) h.warmer.onResponse(reply);
			await advance(SHORT_DELAY_MS);
			expect(h.replays).toHaveLength(0);
		}
	});

	test("holds refreshes off while the cache keepalive renews the entry and pre-warms once it stops", async () => {
		const sessionId = "session-keepalive";
		const requestId = "req-keepalive";
		const touches: number[] = [];
		const sends: number[] = [];
		const h = harness({
			stream: (_model, _context, options) => {
				sends.push(Date.now());
				return replayStream(options);
			},
		});
		const startedAt = Date.now();
		start(h, { cacheRetention: "long", sessionId });
		armClaudeCacheKeepalive(sessionId, requestId, async () => {
			touches.push(Date.now());
		});
		h.warmer.onResponse({
			...makeMessage(makeUsage({ cacheWrite: PROMPT_TOKENS, cttl: { ephemeral1h: PROMPT_TOKENS } })),
			requestId,
		});
		settleClaudeCacheKeepalive(sessionId, requestId);
		const hourLater = startedAt + 3_600_000;

		// Past the 1h tier's refresh point (54 min) and past its lifetime, the touches keep the entry alive.
		await advance(30_000, 124);
		expect(Date.now()).toBeGreaterThan(hourLater);
		expect(sends).toEqual([]);
		expect(h.warmer.status.state).toBe("scheduled");
		expect(h.warmer.confirmedEntry?.keptAliveUntil).toBeGreaterThan(hourLater);

		// An hour after the last activity the touches stop; the warmer refreshes once before the hold lapses.
		await advance(30_000, 20);
		const lastTouch = touches.at(-1) ?? 0;
		expect(Date.now()).toBeGreaterThan(lastTouch + 5 * 60_000);
		expect(sends).toHaveLength(1);
		expect(sends[0]).toBeGreaterThan(lastTouch);
		expect(sends[0]).toBeLessThan(lastTouch + 5 * 60_000);
		expect(h.refreshes).toMatchObject([{ type: "start", method: "prewarm" }, { outcome: "hit" }]);
	});

	test("stops after a refresh that re-wrote the prefix instead of reading it", async () => {
		const h = harness({}, { kind: "done", usage: makeUsage({ cacheWrite: PROMPT_TOKENS, output: 1 }) });
		start(h);
		await advance(SHORT_DELAY_MS);
		// The paid miss is still recorded.
		expect(h.warmed).toHaveLength(1);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "refresh missed the cache" });
		expect(h.refreshes).toMatchObject([
			{ type: "start" },
			{ outcome: "miss", usage: h.warmed[0]?.message.usage, warmingStopReason: "refresh missed the cache" },
		]);
		await advance(SHORT_DELAY_MS * 4);
		expect(h.replays).toHaveLength(1);
	});

	test("stops after a failed refresh instead of retrying every interval", async () => {
		const rejected = harness({}, { kind: "error" });
		start(rejected);
		await advance(SHORT_DELAY_MS);
		expect(rejected.warmer.status).toMatchObject({ state: "inactive", reason: "refresh failed" });
		expect(rejected.refreshes).toMatchObject([
			{ type: "start" },
			{ outcome: "error", usage: rejected.warmed[0]?.message.usage, warmingStopReason: "refresh failed" },
		]);

		const thrown = harness({
			stream: () => {
				throw new Error("network down");
			},
		});
		start(thrown);
		await advance(SHORT_DELAY_MS);
		expect(thrown.warmer.status).toMatchObject({ state: "inactive", reason: "refresh failed" });
		expect(thrown.refreshes).toEqual([
			refreshEvent("start", "prewarm"),
			refreshEvent("end", "prewarm", { outcome: "error", warmingStopReason: "refresh failed" }),
		]);
		expect(thrown.warmed).toEqual([]);
	});

	test("stops with the below-threshold reason for a tiny context", async () => {
		const h = harness();
		h.promptTokens = 1_000;
		start(h);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "expected savings below threshold" });
		expect(h.refreshes).toEqual([]);
	});

	test("idle phase uses a continuation probability", async () => {
		const h = harness();
		start(h);
		// The first refresh passes the $0.05 floor at probability 1 (streaming); settled, 15% drops below it.
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(1);
		h.warmer.onAgentSettled();
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "expected savings below threshold",
			decision: { continuationProbability: 0.15 },
		});
	});

	test.each([
		{ elapsed: 600_000, requests: 0 },
		{ elapsed: 290_001, requests: 0 },
		{ elapsed: 290_000, requests: 1 },
	])("makes $requests idle refresh requests when the timer wakes at $elapsed ms", async ({ elapsed, requests }) => {
		const h = harness();
		// Price a 100k-token prompt high enough to clear the idle savings floor.
		const model = makeModel({ cost: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 7.5 } });
		const touchedAt = Date.now();
		start(h, { cacheRetention: "short" }, model);
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: PROMPT_TOKENS })));
		h.warmer.onAgentSettled();
		// Suspend advances the wall clock without advancing the pending timer.
		vi.spyOn(Date, "now").mockReturnValue(touchedAt + elapsed);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(requests);
		if (requests === 0) {
			expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache expiry safety margin reached" });
		}
	});

	test("does not refresh when an extension decision resumes inside the expiry margin", async () => {
		const override = Promise.withResolvers<"warm">();
		const decide = vi.fn(() => override.promise);
		const h = harness({ decide });
		start(h, { cacheRetention: "short" });
		await advance(SHORT_DELAY_MS);
		expect(decide).toHaveBeenCalledTimes(1);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 21_000);
		override.resolve("warm");
		await drain();
		expect(h.replays).toHaveLength(0);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache expiry safety margin reached" });
	});

	test("idle warming stops at the 30-minute safety limit", async () => {
		const forced = harness({ decide: () => Promise.resolve("warm") });
		start(forced);
		forced.warmer.onAgentSettled();
		// Fire one timer at a time and let its async decision settle before the clock moves on:
		// a coarse advance can carry the clock past the expiry margin while `decide` is still pending.
		for (let fired = 0; fired < 200 && forced.warmer.status.state !== "inactive"; fired++) {
			vi.advanceTimersToNextTimer();
			await drain();
		}
		expect(forced.replays.length).toBeGreaterThan(0);
		expect(forced.warmer.status).toMatchObject({ state: "inactive", reason: "30-minute idle safety limit reached" });
	});

	test("warms a 1h entry during an active run but not after it settles", async () => {
		const running = harness();
		start(running, { cacheRetention: "long" });
		await advance(LONG_DELAY_MS);
		expect(running.replays).toHaveLength(1);

		const settled = harness({ decide: () => Promise.resolve("warm") });
		start(settled, { cacheRetention: "long" });
		settled.warmer.onAgentSettled();
		expect(settled.warmer.status).toMatchObject({
			state: "inactive",
			reason: "cache entry outlives the 30-minute idle window",
		});
	});

	test("reschedules from the entry write time after a tier change, not from the reschedule", async () => {
		const h = harness();
		start(h, { apiKey: () => "resolved-at-request-time" });
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })));
		await advance(60_000);
		// A tier correction must anchor the next refresh to when the entry was
		// written, not to when it reschedules: the 5m expiry counts from the
		// send, so scheduling 270s out from `now` would miss the safety margin.
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral5m: 500 } })));
		nextWarmIn(h, SHORT_DELAY_MS - 60_000);
		await advance(SHORT_DELAY_MS - 60_000);
		expect(h.replays).toHaveLength(1);
	});

	test("adopts the 1h tier the provider reports writing for a resolver-keyed request", async () => {
		const h = harness();
		// A rotating credential arrives as a resolver, so the schedule starts on the short tier.
		start(h, { apiKey: () => "resolved-at-request-time" });
		nextWarmIn(h, SHORT_DELAY_MS);
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })));
		nextWarmIn(h, LONG_DELAY_MS);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		// A settled 1h run no longer idle-warms every 4.5 minutes.
		h.warmer.onAgentSettled();
		expect(h.warmer.status.reason).toBe("cache entry outlives the 30-minute idle window");
	});

	test.each([
		{ mode: "streaming" as const, settle: true, reason: "agent run settled" },
		{ mode: "off" as const, settle: false, reason: "cache warming disabled" },
	])("$mode mode stops with '$reason'", ({ mode, settle, reason }) => {
		const h = harness();
		h.mode = mode;
		start(h);
		if (settle) h.warmer.onAgentSettled();
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason });
	});

	test("stops when the context changes", async () => {
		const h = harness();
		start(h);
		h.current = false;
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "conversation context changed" });
	});

	test("publishes the cache entry only once a response reports cache usage, even with warming off", () => {
		const h = harness();
		h.mode = "off";
		const sentAt = Date.now();
		start(h, { apiKey: () => "resolved-at-request-time" });
		expect(h.warmer.cacheEntry).toBeUndefined();
		// The provider's reported write tier wins over the credential guess.
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })));
		expect(h.warmer.cacheEntry).toEqual({ touchedAt: sentAt, tier: "long", ttlMs: 3_600_000 });
		h.current = false;
		expect(h.warmer.cacheEntry).toBeUndefined();
	});

	test("a failed or uncached response never publishes its entry", () => {
		for (const response of [makeMessage(makeUsage({ cacheWrite: 500 }), "error"), makeMessage(makeUsage({}))]) {
			const h = harness();
			start(h, { cacheRetention: "long" });
			h.warmer.onResponse(response);
			expect(h.warmer.cacheEntry).toBeUndefined();
		}
		// A later failure keeps the earlier confirmed entry with its own timestamp.
		const kept = harness();
		const confirmedAt = Date.now();
		start(kept);
		kept.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
		vi.advanceTimersByTime(1_000);
		start(kept);
		kept.warmer.onResponse(makeMessage(makeUsage({}), "error"));
		expect(kept.warmer.cacheEntry).toEqual({ touchedAt: confirmedAt, tier: "short", ttlMs: 300_000 });
	});

	test("a refresh that hits the cache extends the entry; a rewrite extends it and stops; a miss does not", async () => {
		const h = harness();
		start(h);
		const firstTouch = Date.now();
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.cacheEntry).toEqual({ touchedAt: firstTouch + SHORT_DELAY_MS, tier: "short", ttlMs: 300_000 });

		// A rewrite leaves the prefix cached from its send; one reading and writing nothing no longer reaches it.
		for (const [tokens, touchDelay] of [
			[{ cacheWrite: PROMPT_TOKENS }, SHORT_DELAY_MS],
			[{}, 0],
		] as const) {
			const other = harness({}, { kind: "generate", usage: makeUsage(tokens) });
			start(other);
			const expectedTouch = Date.now() + touchDelay;
			other.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
			await advance(SHORT_DELAY_MS);
			expect(other.warmer.status.reason).toBe("refresh missed the cache");
			expect(other.warmer.cacheEntry?.touchedAt).toBe(expectedTouch);
		}
	});

	test("counts a refresh from when the provider sent it, past a wait for an in-flight slot", async () => {
		const slot = Promise.withResolvers<void>();
		const h = harness({
			stream: async (model, _context, options) => {
				await slot.promise;
				await options?.onPayload?.({}, model);
				return replayStream(options);
			},
		});
		const refreshes: Array<CacheRefreshOutcome | undefined> = [];
		h.warmer.onWarmed = (_message, _extensionOverride, refresh) => refreshes.push(refresh);
		const payloads: unknown[] = [];
		start(h, { onPayload: payload => void payloads.push(payload) });
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
		await advance(SHORT_DELAY_MS);
		await advance(20_000);
		const sentAt = Date.now();
		slot.resolve();
		await drain();
		expect(refreshes).toEqual([{ sentAt, hit: true }]);
		expect(h.warmer.cacheEntry?.touchedAt).toBe(sentAt);
		// The request's own payload hook still runs.
		expect(payloads).toEqual([{}]);
	});

	test("free-token decisions expose expectedReuseTokens to extensions", async () => {
		let observed: number | undefined;
		const h = harness({
			decide: event => {
				observed = event.expectedReuseTokens;
				return Promise.resolve("warm");
			},
		});
		start(h, {}, makeModel(FREE));
		h.warmer.onResponse(makeMessage(makeUsage({ cacheRead: 4_096 })));
		await advance(SHORT_DELAY_MS);
		expect(observed).toBe(4_096);
		expect(h.replays).toHaveLength(1);
	});

	test("extensions can stop a refresh and force one past the threshold", async () => {
		const stopped = harness({ decide: () => Promise.resolve("stop") });
		start(stopped);
		await advance(SHORT_DELAY_MS);
		expect(stopped.replays).toHaveLength(0);
		expect(stopped.refreshes).toEqual([]);
		expect(stopped.warmer.status).toMatchObject({
			state: "inactive",
			reason: "stopped by extension",
			extensionOverride: true,
		});

		const forced = harness({ decide: () => Promise.resolve("warm") });
		forced.promptTokens = 1_000;
		start(forced);
		await advance(SHORT_DELAY_MS);
		expect(forced.replays).toHaveLength(1);
		expect(forced.warmed[0]?.extensionOverride).toBe(true);
	});

	test("extension failures and slow answers fall back to the warmer's own decision", async () => {
		const failing = harness({ decide: () => Promise.reject(new Error("extension blew up")) });
		start(failing);
		await advance(SHORT_DELAY_MS);
		expect(failing.replays).toHaveLength(1);

		const slow = harness({ decide: () => Promise.withResolvers<"warm">().promise });
		start(slow);
		await advance(SHORT_DELAY_MS);
		expect(slow.replays).toHaveLength(0);
		await advance(2_000);
		expect(slow.replays).toHaveLength(1);
	});

	test("mode off aborts an in-flight refresh and still records the usage it was billed", async () => {
		const h = harness({}, { kind: "pending", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) });
		start(h);
		await advance(SHORT_DELAY_MS);
		expect(h.refreshes).toEqual([refreshEvent("start", "prewarm")]);
		h.warmer.onAgentSettled();
		h.mode = "off";
		h.warmer.onModeChanged();
		expect(h.replays[0]?.options?.signal?.aborted).toBe(true);
		await drain();
		const usage = h.warmed[0]?.message.usage;
		expect(usage?.cacheRead).toBe(PROMPT_TOKENS);
		expect(h.refreshes[1]).toEqual(
			refreshEvent("end", "prewarm", { outcome: "aborted", usage, warmingStopReason: "cache warming disabled" }),
		);
		await advance(SHORT_DELAY_MS * 2);
		expect(h.replays).toHaveLength(1);
	});

	test("an aborted refresh the provider never accepted records no usage", async () => {
		const h = harness({
			stream: (_model, _context, options) => {
				const rejected = Promise.withResolvers<never>();
				options?.signal?.addEventListener("abort", () => rejected.reject(new Error("aborted")), { once: true });
				return rejected.promise;
			},
		});
		start(h);
		await advance(SHORT_DELAY_MS);
		h.mode = "off";
		h.warmer.onModeChanged();
		await drain();
		expect(h.warmed).toEqual([]);
		expect(h.refreshes.at(-1)).toEqual(
			refreshEvent("end", "prewarm", { outcome: "aborted", warmingStopReason: "cache warming disabled" }),
		);
	});

	test("a new real request closes the superseded refresh without stopping the replacement", async () => {
		const h = harness({}, { kind: "pending", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) });
		start(h);
		await advance(SHORT_DELAY_MS);
		start(h);
		await drain();
		expect(h.replays[0]?.options?.signal?.aborted).toBe(true);
		expect(h.refreshes).toEqual([
			refreshEvent("start", "prewarm"),
			refreshEvent("end", "prewarm", { outcome: "aborted", usage: h.warmed[0]?.message.usage }),
		]);
		expect(h.warmer.status.state).toBe("scheduled");
		h.warmer.cancel();
	});

	test("metadata touch uses the provider callback without a stream, usage, TTL fallback, or handle leakage", async () => {
		const intervalMs = 42_000;
		const calls: Array<{ model: Model; handle: string; apiKey: string | undefined; headers: unknown }> = [];
		const h = harness({
			getCacheTouch: () => ({
				intervalMs,
				touch: async (model, handle, options) => {
					calls.push({
						model,
						handle,
						apiKey: options.apiKey,
						headers: options.headers,
					});
					return "touched";
				},
			}),
		});
		const model = makeModel<"openai-completions">({
			id: "tensorfold-lru",
			api: "openai-completions",
			provider: "tensorfold",
			baseUrl: "https://tensorfold.invalid/v1",
			promptCache: undefined,
		});
		const options: SimpleStreamOptions = { apiKey: "tf-key", headers: { Authorization: "Bearer tf-key" } };
		start(h, options, model);
		expect(options.onCacheHandle).toBeFunction();
		options.onCacheHandle!("opaque-handle-secret", {
			apiKey: "tf-key",
			headers: { Authorization: "Bearer tf-key" },
		});
		h.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({}), "stop")));
		expect(h.warmer.confirmedEntry).toMatchObject({ model, touchedAt: expect.any(Number) });
		expect(h.warmer.confirmedEntry?.ttlMs).toBeUndefined();
		expect(JSON.stringify(h.warmer.confirmedEntry)).not.toContain("opaque-handle-secret");
		expect(h.replays).toHaveLength(0);
		expect(h.warmed).toHaveLength(0);

		await advance(intervalMs);
		expect(calls).toEqual([
			{ model, handle: "opaque-handle-secret", apiKey: "tf-key", headers: { Authorization: "Bearer tf-key" } },
		]);
		expect(h.replays).toHaveLength(0);
		expect(h.refreshes).toEqual([
			{ type: "start", phase: "streaming", method: "touch", provider: "tensorfold", model: "tensorfold-lru" },
			{
				type: "end",
				phase: "streaming",
				method: "touch",
				provider: "tensorfold",
				model: "tensorfold-lru",
				outcome: "hit",
			},
		]);
		expect(JSON.stringify(h.refreshes)).not.toContain("opaque-handle-secret");
		expect(JSON.stringify(h.refreshes)).not.toContain("tf-key");
		expect(h.refreshes.every(event => !("usage" in event))).toBe(true);
		expect(h.warmer.status).toMatchObject({ state: "scheduled", decision: { method: "touch" } });
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + intervalMs);
		h.warmer.cancel();
	});

	test("metadata touch stops conservatively without a durable handle or on miss and error", async () => {
		const intervalMs = 30_000;
		const model = makeModel<"openai-completions">({
			id: "tensorfold-lru",
			api: "openai-completions",
			provider: "tensorfold",
			baseUrl: "https://tensorfold.invalid/v1",
			promptCache: undefined,
		});
		const missingHandle = harness({ getCacheTouch: () => ({ intervalMs, touch: async () => "touched" }) });
		start(missingHandle, {}, model);
		missingHandle.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({}), "stop")));
		expect(missingHandle.warmer.status).toEqual({ state: "inactive", reason: "response had no cache handle" });
		expect(missingHandle.replays).toHaveLength(0);

		for (const [result, outcome, reason] of [
			[async () => "missing" as const, "miss", "cache handle missing"],
			[async () => Promise.reject(new Error("boom")), "error", "cache touch failed"],
		] as const) {
			const h = harness({ getCacheTouch: () => ({ intervalMs, touch: result }) });
			const options: SimpleStreamOptions = {};
			start(h, options, model);
			options.onCacheHandle!("opaque-handle", { apiKey: "tf-key" });
			h.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({}), "stop")));
			await advance(intervalMs);
			expect(h.refreshes.at(-1)).toMatchObject({ type: "end", method: "touch", outcome });
			expect(h.warmer.status).toEqual({ state: "inactive", reason });
			expect(h.replays).toHaveLength(0);
		}
	});

	test("cancelling metadata touch aborts the provider callback and reports aborted", async () => {
		const intervalMs = 25_000;
		let aborted = false;
		const h = harness({
			getCacheTouch: () => ({
				intervalMs,
				touch: (_model, _handle, _options, signal) => {
					const pending = Promise.withResolvers<"touched" | "missing">();
					signal.addEventListener(
						"abort",
						() => {
							aborted = true;
							pending.reject(new Error("aborted"));
						},
						{ once: true },
					);
					return pending.promise;
				},
			}),
		});
		const model = makeModel<"openai-completions">({
			id: "tensorfold-lru",
			api: "openai-completions",
			provider: "tensorfold",
			baseUrl: "https://tensorfold.invalid/v1",
			promptCache: undefined,
		});
		const options: SimpleStreamOptions = {};
		start(h, options, model);
		options.onCacheHandle!("opaque-handle", { apiKey: "tf-key" });
		h.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({}), "stop")));
		await advance(intervalMs);
		h.warmer.cancel();
		await drain();
		expect(aborted).toBe(true);
		expect(h.refreshes.at(-1)).toMatchObject({
			type: "end",
			method: "touch",
			outcome: "aborted",
			warmingStopReason: "inactive",
		});
		expect(h.replays).toHaveLength(0);
	});

	test("metadata touch waits for the real reply before scheduling and keeps warming after a slow reply", async () => {
		const intervalMs = 10_000;
		const calls: string[] = [];
		const h = harness({
			getCacheTouch: () => ({
				intervalMs,
				touch: async (_model, handle) => {
					calls.push(handle);
					return "touched";
				},
			}),
		});
		const model = makeModel<"openai-completions">({
			id: "tensorfold-lru",
			api: "openai-completions",
			provider: "tensorfold",
			baseUrl: "https://tensorfold.invalid/v1",
			promptCache: undefined,
		});
		const options: SimpleStreamOptions = {};
		start(h, options, model);
		await advance(intervalMs * 3);
		expect(calls).toEqual([]);
		expect(h.warmer.status).toMatchObject({ state: "scheduled", decision: { method: "touch" } });
		options.onCacheHandle!("late-handle", { apiKey: "tf-key" });
		h.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({}), "stop")));
		await advance(intervalMs);
		expect(calls).toEqual(["late-handle"]);
		h.warmer.cancel();
	});

	test("a touch miss marks the confirmed entry cold and stops warming", async () => {
		const intervalMs = 30_000;
		const h = harness({ getCacheTouch: () => ({ intervalMs, touch: async () => "missing" }) });
		const model = makeModel<"openai-completions">({
			id: "tensorfold-lru",
			api: "openai-completions",
			provider: "tensorfold",
			baseUrl: "https://tensorfold.invalid/v1",
			promptCache: undefined,
		});
		const options: SimpleStreamOptions = {};
		start(h, options, model);
		options.onCacheHandle!("opaque-handle", { apiKey: "tf-key" });
		h.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({}), "stop")));
		await advance(intervalMs);
		const entry = h.warmer.confirmedEntry!;
		expect(entry.refreshMissed).toBe(true);
		expect(
			promptCacheStatus(
				{
					model: entry.model,
					tier: entry.tier,
					touchedAt: entry.touchedAt,
					ttlMs: entry.ttlMs,
					keptAliveUntil: entry.keptAliveUntil,
					promptTokens: entry.promptTokens,
					refreshMissed: entry.refreshMissed,
					inferred: false,
				},
				{ nowMs: Date.now(), warming: h.warmer.status, nextTokens: 0 },
			),
		).toMatchObject({ state: "cold", reason: { kind: "refresh-missed" } });
	});

	test("an extension stop override vetoes a metadata touch", async () => {
		const intervalMs = 30_000;
		const calls: string[] = [];
		const decisions: unknown[] = [];
		const h = harness({
			getCacheTouch: () => ({
				intervalMs,
				touch: async (_model, handle) => {
					calls.push(handle);
					return "touched";
				},
			}),
			decide: async event => {
				decisions.push(event);
				return "stop";
			},
		});
		const model = makeModel<"openai-completions">({
			id: "tensorfold-lru",
			api: "openai-completions",
			provider: "tensorfold",
			baseUrl: "https://tensorfold.invalid/v1",
			promptCache: undefined,
		});
		const options: SimpleStreamOptions = {};
		start(h, options, model);
		options.onCacheHandle!("opaque-handle", { apiKey: "tf-key" });
		h.warmer.onResponse(replyFrom(model, makeMessage(makeUsage({}), "stop")));
		await advance(intervalMs);
		expect(decisions).toEqual([
			expect.objectContaining({ type: "cache_warming_decision", method: "touch", action: "warm" }),
		]);
		expect(calls).toEqual([]);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "stopped by extension" });
	});
});

function bridge(
	outcome: CacheBridgeOutcome,
	compactions: number[],
	overrides: Partial<CacheBridgeCompactor> = {},
): CacheBridgeCompactor {
	return {
		strategy: () => "auto",
		thresholdTokens: () => 50_000,
		estimate: () => ({ summaryTokens: 5_000, keptTokens: 20_000 }),
		compact: async () => {
			compactions.push(Date.now());
			return outcome;
		},
		...overrides,
	};
}

/** Every refresh bills $0.10 against a $0.03 pre-warm estimate. */
const BILLED: ReplayScript = { kind: "done", usage: makeUsage({ cacheRead: PROMPT_TOKENS }, 0.1) };

describe("cache warmer rent and buy-out", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("pre-warms where the endpoint takes max_tokens 0 and stops warming the model once it refuses", async () => {
		const h = harness({}, { kind: "done", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) });
		start(h, { maxTokens: 4_096 });
		await advance(SHORT_DELAY_MS);
		expect(h.replays[0]?.options).toMatchObject({ prewarm: true, maxTokens: 4_096 });
		expect(h.warmer.status.state).toBe("scheduled");

		// The endpoint refuses a pre-warm with a forced tool choice, and nothing else refreshes it.
		const forced = harness();
		start(forced, { toolChoice: "any" });
		expect(forced.warmer.status).toMatchObject({ state: "inactive", reason: "request cannot be refreshed" });
		await advance(SHORT_DELAY_MS);
		expect(forced.replays).toHaveLength(0);

		const sent: string[] = [];
		const refused = harness({
			stream: (_model, _context, options) => {
				sent.push(options?.prewarm ? "prewarm" : `maxTokens ${options?.maxTokens}`);
				if (!options?.prewarm) return replayStream(options);
				const error: AssistantMessage = {
					...makeMessage(makeUsage({}), "error"),
					errorStatus: 400,
					errorMessage: "invalid_request_error",
				};
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "error", reason: "error", error } as AssistantMessageEvent;
					},
					result: () => Promise.resolve(error),
				};
			},
		});
		start(refused);
		await advance(SHORT_DELAY_MS);
		// No replay falls back: the endpoint does not bound a replay's billed output.
		expect(sent).toEqual(["prewarm"]);
		expect(refused.refreshes).toMatchObject([
			{ type: "start", method: "prewarm" },
			{ type: "end", method: "prewarm", outcome: "error", warmingStopReason: "endpoint refused the pre-warm" },
		]);
		expect(refused.warmer.status).toMatchObject({ state: "inactive", reason: "endpoint refused the pre-warm" });
		// The refusal holds for the model for the rest of the session.
		start(refused);
		expect(refused.warmer.status).toMatchObject({ state: "inactive", reason: "request cannot be refreshed" });
		await advance(SHORT_DELAY_MS, 2);
		expect(sent).toEqual(["prewarm"]);
	});

	test("prices a replay with the output this session's replays of the model were billed", async () => {
		const h = harness({}, { kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS, output: 1 }) });
		start(h, {}, converseModel());
		const read = (PROMPT_TOKENS * 0.3) / 1e6;
		expect(h.warmer.status.decision).toMatchObject({ method: "replay" });
		// Before any replay of the model was billed, the pessimistic prior prices it.
		expect(h.warmer.status.decision?.warmCost).toBeCloseTo(read + (512 * 15) / 1e6, 9);
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.status.decision?.warmCost).toBeCloseTo(read + 15 / 1e6, 9);
	});

	test("streaming warming rents past an hour until the spend would pass the cost of losing the entry", async () => {
		// Losing a 1h entry costs a 1h write minus a read: (6 - 0.3) × 0.1M = $0.57; the sixth refresh is the last within it.
		const h = harness({}, BILLED);
		start(h, { cacheRetention: "long" });
		await advance(LONG_DELAY_MS, 8);
		expect(h.replays).toHaveLength(6);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "refresh spend reached the cost of losing the cache",
		});
	});

	test("compacts a minute before expiry once renting stops paying", async () => {
		const compactions: number[] = [];
		// Compacting: read $0.03 + 5k summary $0.075 + re-writing 20k (3.75 - 0.3) $0.069 = $0.174 < expire $0.345.
		const h = harness({ bridge: bridge("armed", compactions) }, BILLED);
		start(h);
		await advance(SHORT_DELAY_MS, 2);
		expect(h.replays.map(record => record.options?.prewarm)).toEqual([true, true]);
		const compactAt = (h.warmer.cacheEntry?.touchedAt ?? 0) + 240_000;
		expect(h.warmer.status).toMatchObject({
			state: "scheduled",
			nextWarmAt: compactAt,
			decision: { action: "compact" },
		});
		await advance(240_000);
		expect(compactions).toEqual([compactAt]);
		expect(h.replays).toHaveLength(2);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "bridged by compaction",
			decision: { action: "compact" },
		});
	});

	test.each<[string, Partial<CacheBridgeCompactor>]>([
		["under the threshold", { thresholdTokens: () => PROMPT_TOKENS + 1 }],
		["under the keepalive strategy", { strategy: (): CacheWarmingStrategy => "keepalive" }],
	])("never compacts a prompt %s", async (_label, overrides) => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("armed", compactions, overrides) }, BILLED);
		start(h);
		await advance(SHORT_DELAY_MS, 5);
		expect(compactions).toEqual([]);
		// Expire ($0.345) is the only buy-out: refreshes at $0, $0.10, $0.20, $0.30 spent.
		expect(h.replays).toHaveLength(4);
		expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");
	});

	test("a bridge compaction that never reached the provider is replaced by one refresh", async () => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("failed-unaccepted", compactions) }, BILLED);
		start(h);
		await advance(SHORT_DELAY_MS, 2);
		await advance(240_000);
		expect(compactions).toHaveLength(1);
		// The fallback refresh went out at the compaction point; compaction is no longer a buy-out.
		expect(h.replays).toHaveLength(3);
		expect(h.warmer.status.decision?.compactCost).toBeUndefined();
		await advance(SHORT_DELAY_MS, 3);
		expect(compactions).toHaveLength(1);
		expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");

		// One that read the entry already refreshed it: warming stops without another request.
		const accepted = harness({ bridge: bridge("failed-accepted", compactions) }, BILLED);
		start(accepted);
		await advance(SHORT_DELAY_MS, 2);
		await advance(240_000);
		expect(accepted.replays).toHaveLength(2);
		expect(accepted.warmer.status.reason).toBe("bridge compaction failed");
	});

	test("the compact strategy compacts at the first decision once the prompt reaches the threshold", async () => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("armed", compactions, { strategy: () => "compact" }) });
		start(h);
		const compactAt = Date.now() + 240_000;
		expect(h.warmer.status).toMatchObject({ nextWarmAt: compactAt, decision: { action: "compact" } });
		await advance(240_000);
		expect(compactions).toEqual([compactAt]);
		expect(h.replays).toHaveLength(0);
	});
});
