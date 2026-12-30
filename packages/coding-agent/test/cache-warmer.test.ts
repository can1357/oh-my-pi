import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, ServiceTier, SimpleStreamOptions, Usage } from "@oh-my-pi/pi-ai";
import {
	armClaudeCacheKeepalive,
	resetClaudeCacheKeepaliveForTesting,
	settleClaudeCacheKeepalive,
} from "@oh-my-pi/pi-ai/providers/anthropic-cache-keepalive";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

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

type UsageTokens = Partial<Pick<Usage, "cacheRead" | "cacheWrite" | "output" | "cttl">>;

/** Usage with the given tokens; `dollars` overrides the billed total. */
function makeUsage(tokens: UsageTokens, dollars = 0): Usage {
	const usage: Usage = {
		input: 1,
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
	});

	test("stops warming when the response used no prompt cache", async () => {
		const h = harness();
		start(h);
		h.warmer.onResponse(makeMessage(makeUsage({})));
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "response used no prompt cache" });
		await advance(SHORT_DELAY_MS, 3);
		expect(h.replays).toHaveLength(0);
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
		expect(usage?.cost.total).toBeCloseTo(0.030003, 6);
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
});

function bridge(
	outcome: CacheBridgeOutcome,
	compactions: number[],
	overrides: Partial<CacheBridgeCompactor> = {},
): CacheBridgeCompactor {
	return {
		strategy: () => "auto",
		thresholdTokens: () => 50_000,
		// The default is an Anthropic provider-native compaction: its own request carries no service tier,
		// bills at Standard, and misses a Fast-speed live cache entry.
		estimate: (_tokens, servedTier) => ({
			summaryTokens: 5_000,
			keptTokens: 20_000,
			summaryTierCostMultiplier: 1,
			...(servedTier === "priority" ? { readsPromptCache: false } : {}),
		}),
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

	afterEach(async () => {
		vi.useRealTimers();
		await disposeTestSessions();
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

	test("prices warming at the served tier, so Fast mode never changes how often it refreshes", async () => {
		const opus = getBundledModel("anthropic", "claude-opus-5-6") as Model<"anthropic-messages">;
		const refreshCost = (PROMPT_TOKENS * opus.cost.cacheRead) / 1e6;
		const reply = (serviceTier: ServiceTier | undefined) =>
			replyFrom(opus, {
				...makeMessage(
					makeUsage({ cacheRead: PROMPT_TOKENS }, serviceTier === "priority" ? refreshCost * 2 : refreshCost),
				),
				serviceTier,
			});
		const warm = async (
			requested: ServiceTier | undefined,
			response: ServiceTier | undefined,
			refresh: ServiceTier | undefined,
		) => {
			let refreshes = 0;
			const h = harness({
				stream: () => {
					refreshes++;
					const message = reply(refresh);
					return {
						async *[Symbol.asyncIterator]() {
							yield { type: "done", reason: "stop", message };
						},
						result: () => Promise.resolve(message),
					};
				},
			});
			start(h, { cacheRetention: "short", serviceTier: requested }, opus);
			h.warmer.onResponse(reply(response));
			await advance(SHORT_DELAY_MS, 60);
			expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");
			return refreshes;
		};

		const standard = await warm(undefined, undefined, undefined);
		expect(standard).toBeGreaterThan(10);
		expect(await warm("priority", "priority", "priority")).toBe(standard);
		// Requested Fast, but the account does not offer it.
		expect(await warm("priority", undefined, undefined)).toBe(standard);
		// Fast capacity ran out after the response.
		expect(await warm("priority", "priority", "default")).toBe(standard);

		const h = harness({ bridge: bridge("armed", []) });
		start(h, { cacheRetention: "short", serviceTier: "priority" }, opus);
		const before = h.warmer.status.decision;
		h.warmer.onResponse(reply("priority"));
		const after = h.warmer.status.decision;
		expect(after?.warmCost).toBeCloseTo((before?.warmCost ?? 0) * 2, 9);
		expect(after?.missCost).toBeCloseTo((before?.missCost ?? 0) * 2, 9);
		// Provider-native compaction goes out at Standard speed: Anthropic does not share cache across
		// speeds, so it misses the Fast entry ($0.40 cold input + $0.10 summary at 1x, plus $0.192 rewrite at 2x).
		expect(after?.compactCost).toBeCloseTo(0.692, 9);

		// Standard after Standard reads the live cache entry at 1x instead: $0.02 read + $0.10 summary + $0.096 rewrite.
		const standardAfterStandard = harness({ bridge: bridge("armed", []) });
		start(standardAfterStandard, { cacheRetention: "short", serviceTier: "priority" }, opus);
		standardAfterStandard.warmer.onResponse(reply("default"));
		expect(standardAfterStandard.warmer.status.decision?.compactCost).toBeCloseTo(0.216, 9);
		expect(standardAfterStandard.warmer.status.decision?.compactCost).toBeCloseTo(before?.compactCost ?? 0, 9);

		// A handoff replays the live turn, so it carries the served tier and all of its cost doubles.
		const handoff = harness({
			bridge: bridge("armed", [], { estimate: () => ({ summaryTokens: 5_000, keptTokens: 20_000 }) }),
		});
		start(handoff, { cacheRetention: "short", serviceTier: "priority" }, opus);
		const handoffBefore = handoff.warmer.status.decision;
		handoff.warmer.onResponse(reply("priority"));
		expect(handoff.warmer.status.decision?.compactCost).toBeCloseTo((handoffBefore?.compactCost ?? 0) * 2, 9);
	});

	test("prices a forced-Fast SKU's warming and native bridge costs with one factor and its shared cache", () => {
		// Every request on a fast-mode SKU sends speed: "fast" (native compaction included) and reports no
		// serviceTier on replies, so even with a priority price entry its served factor stays 1 everywhere.
		const forcedFast = makeModel({
			id: "claude-fast-sku",
			compat: { fastMode: true },
			serviceTierCost: { priority: 2 },
		});
		const h = harness({ bridge: bridge("armed", []) });
		start(h, { cacheRetention: "short", serviceTier: "priority" }, forcedFast);
		const before = h.warmer.status.decision;
		h.warmer.onResponse(replyFrom(forcedFast, makeMessage(makeUsage({ cacheRead: PROMPT_TOKENS }))));
		const after = h.warmer.status.decision;
		expect(after?.warmCost).toBeCloseTo(before?.warmCost ?? 0, 9);
		expect(after?.missCost).toBeCloseTo(before?.missCost ?? 0, 9);
		expect(after?.compactCost).toBeCloseTo(before?.compactCost ?? 0, 9);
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

	test.each([
		{
			label: "declines after silent compaction despite high billing",
			contextTokens: 20_000,
			input: 400_000,
			admits: false,
		},
		{
			label: "admits from server occupancy while pricing on real billing",
			contextTokens: 700_000,
			input: 25_000,
			admits: true,
		},
	])("server-managed bridge $label", async ({ contextTokens, input, admits }) => {
		vi.useRealTimers();
		const model = makeModel({ contextWindow: 1_000_000 });
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "held",
			label: "Held tool",
			description: "Keep the model at a tool boundary",
			parameters: type({}),
			execute: async () => {
				parked.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "Tool complete." }] };
			},
		};
		const { session } = createTestSession({
			model,
			tools: [tool],
			mock: { provider: model.provider, id: model.id },
			responses: [
				{
					content: [{ type: "toolCall", id: "tool-1", name: tool.name, arguments: {} }],
					usage: { input, contextTokens, contextTokensSource: "server" },
				},
				{ content: ["Done."] },
			],
		});
		session.providerSessionState.set("test-bridge", { close() {}, managesServerContext: () => true });
		const compactions: number[] = [];
		const estimates: number[] = [];
		const billing: number[] = [];
		const pressure: number[] = [];
		const h = harness({
			getMode: () => "streaming",
			getPromptTokens: () => {
				const tokens = session.lastPromptTokens();
				billing.push(tokens);
				return tokens;
			},
			bridge: bridge("armed", compactions, {
				strategy: () => "compact",
				contextTokens: () => {
					const tokens = session.bridgeContextTokens();
					pressure.push(tokens);
					return tokens;
				},
				estimate: tokens => {
					estimates.push(tokens);
					return { summaryTokens: 5_000, keptTokens: 20_000, summaryTierCostMultiplier: 1 };
				},
			}),
		});
		const prompt = session.prompt("Continue");
		try {
			await Promise.race([
				parked.promise,
				prompt.then(() => {
					throw new Error("The tool never parked");
				}),
			]);
			vi.useFakeTimers();
			start(h, {}, model);
			expect(h.warmer.status.decision?.economicsAvailable).toBe(true);
			await advance(240_000);
			expect(billing).toContain(input);
			expect(pressure).toContain(contextTokens);

			if (!admits) {
				expect(estimates).toEqual([]);
				expect(compactions).toEqual([]);
			} else {
				expect(estimates).toContain(input);
				expect(compactions).toHaveLength(1);
				expect(h.warmer.status.decision?.compactCost).toBeCloseTo(0.1515, 9);
				expect(h.replays).toHaveLength(0);
			}
		} finally {
			release.resolve();
			h.warmer.cancel();
			vi.useRealTimers();
			await prompt;
		}
	});

	test.each(["keepalive", "compact"] as const)(
		"zero-billing server occupancy never fabricates cache savings or replays under %s",
		async strategy => {
			vi.useRealTimers();
			const model = makeModel({ contextWindow: 1_000_000 });
			const parked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const tool: AgentTool = {
				name: "held",
				label: "Held tool",
				description: "Keep the model at a tool boundary",
				parameters: type({}),
				execute: async () => {
					parked.resolve();
					await release.promise;
					return { content: [{ type: "text", text: "Tool complete." }] };
				},
			};
			const { session } = createTestSession({
				model,
				tools: [tool],
				mock: { provider: model.provider, id: model.id },
				responses: [
					{
						content: [{ type: "toolCall", id: "tool-1", name: tool.name, arguments: {} }],
						usage: { input: 0, contextTokens: 700_000, contextTokensSource: "server" },
					},
					{ content: ["Done."] },
				],
			});
			session.providerSessionState.set("test-bridge", { close() {}, managesServerContext: () => true });
			const compactions: number[] = [];
			const h = harness({
				getMode: () => "streaming",
				getPromptTokens: () => session.lastPromptTokens(),
				bridge: bridge("armed", compactions, {
					strategy: () => strategy,
					contextTokens: () => session.bridgeContextTokens(),
				}),
			});
			const prompt = session.prompt("Continue");
			try {
				await Promise.race([
					parked.promise,
					prompt.then(() => {
						throw new Error("The tool never parked");
					}),
				]);
				expect(session.lastPromptTokens()).toBe(0);
				expect(session.bridgeContextTokens()).toBe(700_000);
				vi.useFakeTimers();
				start(h, {}, model);
				expect(h.warmer.status).toMatchObject({
					state: "inactive",
					reason: "cache economics unavailable",
				});
				await advance(SHORT_DELAY_MS);
				expect(h.warmer.status).toMatchObject({
					state: "inactive",
					reason: "cache economics unavailable",
				});
				expect(h.replays).toHaveLength(0);
				expect(compactions).toEqual([]);
			} finally {
				release.resolve();
				h.warmer.cancel();
				vi.useRealTimers();
				await prompt;
			}
		},
	);

	test("zero-billing server occupancy offers no compactCost and rejects compact overrides on a 1h tier", async () => {
		vi.useRealTimers();
		const model = makeModel({ contextWindow: 1_000_000 });
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "held",
			label: "Held tool",
			description: "Keep the model at a tool boundary",
			parameters: type({}),
			execute: async () => {
				parked.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "Tool complete." }] };
			},
		};
		const { session } = createTestSession({
			model,
			tools: [tool],
			mock: { provider: model.provider, id: model.id },
			responses: [
				{
					content: [{ type: "toolCall", id: "tool-1", name: tool.name, arguments: {} }],
					usage: { input: 0, contextTokens: 700_000, contextTokensSource: "server" },
				},
				{ content: ["Done."] },
			],
		});
		session.providerSessionState.set("test-bridge", { close() {}, managesServerContext: () => true });
		const compactions: number[] = [];
		const decisions: Array<{ action: string; compactCost: number | undefined }> = [];
		const h = harness({
			getMode: () => "streaming",
			getPromptTokens: () => session.lastPromptTokens(),
			decide: async event => {
				decisions.push({ action: event.action, compactCost: event.compactCost });
				return "compact";
			},
			bridge: bridge("armed", compactions, {
				strategy: () => "compact",
				contextTokens: () => session.bridgeContextTokens(),
			}),
		});
		const prompt = session.prompt("Continue");
		try {
			await Promise.race([
				parked.promise,
				prompt.then(() => {
					throw new Error("The tool never parked");
				}),
			]);
			expect(session.lastPromptTokens()).toBe(0);
			expect(session.bridgeContextTokens()).toBe(700_000);
			vi.useFakeTimers();
			start(h, { cacheRetention: "long" }, model);
			await advance(LONG_DELAY_MS);
			expect(decisions).toEqual([{ action: "stop", compactCost: undefined }]);
			expect(h.warmer.status).toMatchObject({
				state: "inactive",
				reason: "cache economics unavailable",
			});
			expect(compactions).toEqual([]);
			expect(h.replays).toHaveLength(0);
		} finally {
			release.resolve();
			h.warmer.cancel();
			vi.useRealTimers();
			await prompt;
		}
	});

	test("live estimate-only parked tool turn does not resurrect an older persisted server anchor", async () => {
		vi.useRealTimers();
		const model = makeModel({ contextWindow: 1_000_000 });
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "held",
			label: "Held tool",
			description: "Keep the model at a tool boundary",
			parameters: type({}),
			execute: async () => {
				parked.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "Tool complete." }] };
			},
		};
		const { session } = createTestSession({
			model,
			tools: [tool],
			mock: { provider: model.provider, id: model.id },
			responses: [
				{
					content: ["Earlier settled turn."],
					usage: { input: 100_000, contextTokens: 700_000, contextTokensSource: "server" },
				},
				{
					content: [{ type: "toolCall", id: "tool-1", name: tool.name, arguments: {} }],
					usage: { input: 20_000, contextTokens: 20_000, contextTokensSource: "estimate" },
				},
				{ content: ["Done."] },
			],
		});
		session.providerSessionState.set("test-bridge", { close() {}, managesServerContext: () => true });
		await session.prompt("Turn 1");
		expect(session.bridgeContextTokens()).toBeGreaterThanOrEqual(700_000);

		let prePersistenceSample:
			| {
					isStreaming: boolean;
					liveSource: string | undefined;
					persistedSource: string | undefined;
					lastPrompt: number;
					bridgeTokens: number;
			  }
			| undefined;
		const unsubscribe = session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.usage.contextTokensSource === "estimate"
			) {
				const liveAssistant = session.messages.findLast(message => message.role === "assistant");
				const persistedAssistant = session.sessionManager
					.getBranchView()
					.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
				prePersistenceSample = {
					isStreaming: session.agent.state.isStreaming,
					liveSource: liveAssistant?.role === "assistant" ? liveAssistant.usage.contextTokensSource : undefined,
					persistedSource:
						persistedAssistant?.type === "message" && persistedAssistant.message.role === "assistant"
							? persistedAssistant.message.usage.contextTokensSource
							: undefined,
					lastPrompt: session.lastPromptTokens(),
					bridgeTokens: session.bridgeContextTokens(),
				};
			}
		});

		const compactions: number[] = [];
		const h = harness({
			getMode: () => "streaming",
			getPromptTokens: () => session.lastPromptTokens(),
			bridge: bridge("armed", compactions, {
				strategy: () => "compact",
				contextTokens: () => session.bridgeContextTokens(),
			}),
		});
		const prompt = session.prompt("Turn 2");
		try {
			await Promise.race([
				parked.promise,
				prompt.then(() => {
					throw new Error("The tool never parked");
				}),
			]);
			expect(prePersistenceSample).toEqual({
				isStreaming: true,
				liveSource: "estimate",
				persistedSource: "server",
				lastPrompt: 20_000,
				bridgeTokens: 20_000,
			});
			expect(session.lastPromptTokens()).toBe(20_000);
			expect(session.bridgeContextTokens()).toBe(20_000);
			vi.useFakeTimers();
			start(h, {}, model);
			await advance(SHORT_DELAY_MS);
			expect(compactions).toEqual([]);
		} finally {
			unsubscribe();
			release.resolve();
			h.warmer.cancel();
			vi.useRealTimers();
			await prompt;
		}
	});
});
