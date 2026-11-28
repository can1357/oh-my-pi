import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, SimpleStreamOptions, Usage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { factoryModel } from "../../ai/test/helpers/factory-droid";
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
	getPromptCacheTtlMs,
	isReplayable,
	type PromptCacheChange,
	resolveBridgeCompactionThreshold,
} from "../src/session/cache-warmer";

const SHORT_DELAY_MS = 4.5 * 60_000; // 90% of the 300s short tier
const LONG_DELAY_MS = 54 * 60_000; // 90% of the 3600s long tier
const PROMPT_TOKENS = 100_000;
/** A gateway reusing the provider id: no `max_tokens: 0` pre-warm, so refreshes replay. */
const GATEWAY_BASE_URL = "https://claude-gateway.example.com";

function makeModel(): Model {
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
	});
}

function makeUsage(tokens: Partial<Pick<Usage, "cacheRead" | "cacheWrite" | "output" | "cttl">>): Usage {
	const usage: Usage = {
		input: 1,
		output: tokens.output ?? 0,
		cacheRead: tokens.cacheRead ?? 0,
		cacheWrite: tokens.cacheWrite ?? 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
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

type ReplayScript =
	/** Envelope carries `usage`, then the model starts generating (the warmer cuts it off). */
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
	cutOff: boolean;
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
		}
		final = script.kind === "done" ? partial : makeMessage(script.usage, "aborted");
		if (script.kind === "done") events.push({ type: "done", reason: "stop", message: final });
	}
	return {
		async *[Symbol.asyncIterator]() {
			try {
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
			} finally {
				record.cutOff = signal?.aborted === true;
			}
		},
		result: () => Promise.resolve(final),
	};
}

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

function harness(overrides: Partial<CacheWarmerDeps> = {}): Harness {
	const state: Omit<Harness, "warmer"> = {
		replays: [],
		script: { kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) },
		promptTokens: PROMPT_TOKENS,
		mode: "idle",
		current: true,
		warmed: [],
		refreshes: [],
	};
	const warmer = new CacheWarmer({
		stream: (_model, _context, options) => {
			const record: ReplayRecord = { options, consumed: [], cutOff: false };
			state.replays.push(record);
			return scriptedStream(state.script, record);
		},
		getPromptTokens: () => state.promptTokens,
		getMode: () => state.mode,
		...overrides,
	});
	warmer.onWarmed = (message, extensionOverride) => {
		state.warmed.push({ message, extensionOverride });
	};
	warmer.onRefreshStart = refresh => state.refreshes.push({ type: "start", ...refresh });
	warmer.onRefreshEnd = refresh => state.refreshes.push({ type: "end", ...refresh });
	return Object.assign(state, { warmer });
}

/** Drains pending promise continuations after firing fake timers (no real time). */
async function drain(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** The conversation change the warmer sees once a test marks its context stale. */
function change(h: Harness): PromptCacheChange | undefined {
	return h.current ? undefined : { kind: "history" };
}

function start(h: Harness, options: SimpleStreamOptions = {}, model = makeModel()): void {
	h.warmer.start({ model, context: { messages: [] }, options }, () => change(h));
}

async function advance(ms: number): Promise<void> {
	vi.advanceTimersByTime(ms);
	await drain();
}

describe("cache warming scheduling math", () => {
	test("a session cap lowers the configured mode but never raises it", () => {
		expect(capCacheWarmingMode("idle", "streaming")).toBe("streaming");
		expect(capCacheWarmingMode("streaming", "idle")).toBe("streaming");
		expect(capCacheWarmingMode("off", "streaming")).toBe("off");
	});

	test("bridges with compaction from the lower of the window share and the token cap", () => {
		expect(resolveBridgeCompactionThreshold(200_000, 60, 150_000)).toBe(120_000);
		expect(resolveBridgeCompactionThreshold(1_000_000, 60, 150_000)).toBe(150_000);
		expect(resolveBridgeCompactionThreshold(0, 60, 150_000)).toBe(150_000);
	});

	test("schedules at 90% of the TTL with a ten-second margin", () => {
		expect(getCacheWarmingDelayMs(300_000)).toBe(270_000);
		expect(getCacheWarmingDelayMs(3600_000)).toBe(3_240_000);
	});

	test("clamps to at least one millisecond and refuses tiny lifetimes", () => {
		expect(getCacheWarmingDelayMs(10_001)).toBe(1);
		expect(getCacheWarmingDelayMs(10_000)).toBeUndefined();
		expect(getCacheWarmingDelayMs(5_000)).toBeUndefined();
	});

	test("reads the tier matching the request retention and the OAuth default", () => {
		// PI_CACHE_RETENTION feeds the default tier; scrub it so the
		// undefined-options assertions hold on any developer/CI environment.
		const savedRetention = process.env.PI_CACHE_RETENTION;
		delete process.env.PI_CACHE_RETENTION;
		try {
			const model = makeModel();
			expect(getPromptCacheTtlMs(model, { cacheRetention: "short" })).toBe(300_000);
			expect(getPromptCacheTtlMs(model, { cacheRetention: "long" })).toBe(3_600_000);
			expect(getPromptCacheTtlMs(model, undefined)).toBe(300_000);
			// OAuth seats default to the 1h tier, but an explicit retention still wins.
			expect(getPromptCacheTtlMs(model, undefined, true)).toBe(3_600_000);
			expect(getPromptCacheTtlMs(model, { cacheRetention: "short" }, true)).toBe(300_000);
		} finally {
			if (savedRetention !== undefined) process.env.PI_CACHE_RETENTION = savedRetention;
		}
	});

	test("uses the actual short TTL when Bedrock emits its five-minute fallback for long retention", () => {
		const bedrockMessages = buildModel({
			id: "anthropic.claude-opus-5-5",
			name: "Claude Opus 5.5",
			api: "anthropic-messages",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic",
			reasoning: true,
			input: ["text"],
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
			promptCache: { short: 300 },
			contextWindow: 200_000,
			maxTokens: 8_192,
			compat: { supportsLongCacheRetention: false },
		});
		expect(getPromptCacheTtlMs(bedrockMessages, { cacheRetention: "long" })).toBe(300_000);

		const converse = buildModel({
			id: "us.anthropic.claude-opus-5-5",
			name: "Claude Opus 5.5",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
			promptCache: { short: 300, long: 3600 },
			contextWindow: 200_000,
			maxTokens: 8_192,
			compat: {
				promptCacheMode: "explicit",
				supportsLongPromptCacheRetention: false,
				promptCacheMinimumTokens: 0,
				promptCacheMaximumCheckpoints: 2,
			},
		});
		expect(getPromptCacheTtlMs(converse, { cacheRetention: "long" })).toBe(300_000);
		converse.compat.supportsLongPromptCacheRetention = true;
		expect(getPromptCacheTtlMs(converse, { cacheRetention: "long" })).toBe(3_600_000);
	});

	test("never warms without a declared lifetime or with caching off", () => {
		const model = makeModel();
		model.promptCache = undefined;
		expect(getPromptCacheTtlMs(model, undefined)).toBeUndefined();
		expect(getPromptCacheTtlMs(makeModel(), { cacheRetention: "none" })).toBeUndefined();
	});

	test("rejects budget-based reasoning replays on Converse but preserves adaptive and effort models", () => {
		const model = makeModel();
		model.thinking = { mode: "anthropic-budget-effort", efforts: [Effort.High] };
		expect(isReplayable(model, { reasoning: Effort.High })).toBe(false);
		model.thinking = { mode: "anthropic-adaptive", efforts: [Effort.High] };
		expect(isReplayable(model, { reasoning: Effort.High })).toBe(true);
		expect(isReplayable(model, { reasoning: Effort.High, forceReasoningOff: true })).toBe(true);
		expect(isReplayable(model, undefined)).toBe(true);

		const bedrock = buildModel({
			id: "us.anthropic.claude-opus-5-5",
			name: "Claude Opus 5.5",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.High], requiresEffort: true },
			input: ["text"],
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});
		expect(isReplayable(bedrock, { reasoning: Effort.High })).toBe(false);
		expect(isReplayable(bedrock, undefined)).toBe(false);
		expect(isReplayable(bedrock, { forceReasoningOff: true })).toBe(false);
		bedrock.thinking = { mode: "anthropic-adaptive", efforts: [Effort.High], requiresEffort: true };
		expect(isReplayable(bedrock, { forceReasoningOff: true })).toBe(true);
		bedrock.thinking = { mode: "effort", efforts: [Effort.High] };
		expect(isReplayable(bedrock, { reasoning: Effort.High })).toBe(false);

		const openai = buildModel({
			id: "gpt-5.4",
			name: "GPT-5.4",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 4_000,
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
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("cuts the replay off at the first generated block and re-arms on a cache hit", async () => {
		const h = harness();
		start(h, {}, { ...makeModel(), baseUrl: GATEWAY_BASE_URL });
		expect(h.warmer.status.state).toBe("scheduled");
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(1);
		expect(h.replays[0]?.options?.maxTokens).toBe(1);
		// The replay's signal is aborted at `thinking_start`; the delta after it is never read.
		expect(h.replays[0]?.cutOff).toBe(true);
		expect(h.replays[0]?.consumed).toEqual(["start", "thinking_start"]);
		expect(h.warmed).toHaveLength(1);
		expect(h.warmed[0]?.message.usage.cacheRead).toBe(PROMPT_TOKENS);
		expect(h.warmed[0]?.message.usage.cost.total).toBeGreaterThan(0);
		expect(h.warmer.status.state).toBe("scheduled");
		expect(h.refreshes).toEqual([
			{ type: "start", phase: "streaming", method: "replay", provider: "anthropic", model: "claude-sonnet-5" },
			{
				type: "end",
				phase: "streaming",
				method: "replay",
				provider: "anthropic",
				model: "claude-sonnet-5",
				outcome: "hit",
				usage: h.warmed[0]?.message.usage,
			},
		]);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(2);
	});

	// macOS sleep stalls the timer while the wall clock runs on: the timer fires after the entry has moved on.
	test("does not refresh an entry that expired while its timer was stalled", async () => {
		const h = harness();
		const armedAt = Date.now();
		start(h);
		vi.spyOn(Date, "now").mockReturnValue(armedAt + 5 * 60_000 + 30_000);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		expect(h.refreshes).toEqual([]);
		expect(h.warmer.status.state).toBe("inactive");
	});

	test("does not refresh an entry with less than the expiry margin left when its timer fires", async () => {
		const h = harness();
		const armedAt = Date.now();
		start(h);
		vi.spyOn(Date, "now").mockReturnValue(armedAt + 5 * 60_000 - 5_000);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		expect(h.refreshes).toEqual([]);
		expect(h.warmer.status.state).toBe("inactive");
	});

	test("keeps refreshing a short-lived entry when its timer fires a millisecond late", async () => {
		const h = harness();
		const armedAt = Date.now();
		start(h, {}, { ...makeModel(), promptCache: { short: 60, long: 3600 } });
		vi.spyOn(Date, "now").mockReturnValue(armedAt + 50_001);
		await advance(50_000);
		expect(h.replays).toHaveLength(1);
	});

	test("stops after a refresh that re-wrote the prefix instead of reading it", async () => {
		const h = harness();
		h.script = { kind: "done", usage: makeUsage({ cacheWrite: PROMPT_TOKENS, output: 1 }) };
		start(h);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(1);
		// The paid miss is still recorded.
		expect(h.warmed).toHaveLength(1);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "refresh missed the cache" });
		expect(h.refreshes.map(event => event.type)).toEqual(["start", "end"]);
		expect(h.refreshes[1]).toMatchObject({
			outcome: "miss",
			usage: h.warmed[0]?.message.usage,
			warmingStopReason: "refresh missed the cache",
		});
		await advance(SHORT_DELAY_MS * 4);
		expect(h.replays).toHaveLength(1);
	});

	test("stops after a failed refresh instead of retrying every interval", async () => {
		const rejected = harness();
		rejected.script = { kind: "error" };
		start(rejected);
		await advance(SHORT_DELAY_MS);
		expect(rejected.warmer.status).toMatchObject({ state: "inactive", reason: "refresh failed" });
		expect(rejected.refreshes.map(event => event.type)).toEqual(["start", "end"]);
		expect(rejected.refreshes[1]).toMatchObject({
			outcome: "error",
			usage: rejected.warmed[0]?.message.usage,
			warmingStopReason: "refresh failed",
		});

		const thrown = harness({
			stream: () => {
				throw new Error("network down");
			},
		});
		start(thrown);
		await advance(SHORT_DELAY_MS);
		expect(thrown.warmer.status).toMatchObject({ state: "inactive", reason: "refresh failed" });
		expect(thrown.refreshes).toEqual([
			{ type: "start", phase: "streaming", method: "prewarm", provider: "anthropic", model: "claude-sonnet-5" },
			{
				type: "end",
				phase: "streaming",
				method: "prewarm",
				provider: "anthropic",
				model: "claude-sonnet-5",
				outcome: "error",
				warmingStopReason: "refresh failed",
			},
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
		// The first refresh passes the $0.05 floor at probability 1 (streaming);
		// once the agent settles, 15% continuation drops the savings below it.
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(1);
		h.warmer.onAgentSettled();
		await advance(SHORT_DELAY_MS);
		const status = h.warmer.status;
		expect(status).toMatchObject({ state: "inactive", reason: "expected savings below threshold" });
		expect(status.decision?.continuationProbability).toBe(0.15);
	});

	test.each([
		{ elapsed: 600_000, requests: 0 },
		{ elapsed: 290_001, requests: 0 },
		{ elapsed: 290_000, requests: 1 },
	])("makes $requests idle refresh requests when the timer wakes at $elapsed ms", async ({ elapsed, requests }) => {
		const h = harness();
		const model = makeModel();
		// Price a 100k-token prompt high enough to clear the idle savings floor.
		model.cost = { ...model.cost, cacheRead: 0.5, cacheWrite: 7.5 };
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
		for (let minute = 0; minute < 40; minute++) await advance(60_000);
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

	test("adopts the 1h tier the provider reports writing for a resolver-keyed request", async () => {
		const h = harness();
		// A rotating credential arrives as a resolver, so the tier cannot be read
		// off the key; the schedule starts on the short tier.
		start(h, { apiKey: () => "resolved-at-request-time" });
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + SHORT_DELAY_MS);
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + LONG_DELAY_MS);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		// A settled 1h run no longer idle-warms every 4.5 minutes.
		h.warmer.onAgentSettled();
		expect(h.warmer.status.reason).toBe("cache entry outlives the 30-minute idle window");
	});

	test("schedules Factory Droid Claude models at the tier their upstream actually writes", () => {
		const model = factoryModel("claude-opus-4-6", ["snowflake"]);
		const reply = (cttl: Usage["cttl"]) => ({
			...makeMessage(makeUsage({ cacheWrite: 500, cttl })),
			provider: model.provider,
			model: model.id,
		});
		const h = harness();
		h.warmer.start({ model, context: { messages: [] }, options: {} }, () => change(h));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + SHORT_DELAY_MS);

		// Long retention on an upstream that writes 5m entries keeps the 5m schedule.
		h.warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "long" } }, () => change(h));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + SHORT_DELAY_MS);
		h.warmer.onResponse(reply({ ephemeral5m: 500 }));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + SHORT_DELAY_MS);

		// A reported 1h write moves the schedule to the 1h lifetime.
		h.warmer.onResponse(reply({ ephemeral1h: 500 }));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + LONG_DELAY_MS);
	});

	test("stops when a response reports a tier the model has no lifetime for", () => {
		const model = factoryModel("claude-opus-4-6", ["anthropic"]);
		model.promptCache = { short: 300 };
		const h = harness();
		h.warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "long" } }, () => change(h));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + SHORT_DELAY_MS);
		h.warmer.onResponse({
			...makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })),
			provider: model.provider,
			model: model.id,
		});
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache lifetime unavailable" });
	});

	test("warms a Factory Droid model whose override declares only the 1h lifetime", () => {
		const model = factoryModel("claude-opus-4-6", ["anthropic"]);
		model.promptCache = { long: 3600 };
		const reply = (cttl: Usage["cttl"]) => ({
			...makeMessage(makeUsage({ cacheWrite: 500, cttl })),
			provider: model.provider,
			model: model.id,
		});
		const h = harness();
		h.warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "long" } }, () => change(h));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + LONG_DELAY_MS);
		h.warmer.onResponse(reply({ ephemeral1h: 500 }));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + LONG_DELAY_MS);

		// An upstream that wrote a 5m entry has no declared lifetime: stop.
		h.warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "long" } }, () => change(h));
		h.warmer.onResponse(reply({ ephemeral5m: 500 }));
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache lifetime unavailable" });
	});

	test("adopts the tier a Factory Droid server-side fallback response reports", () => {
		const model = factoryModel("claude-fable-5", ["anthropic"]);
		const h = harness();
		h.warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "long" } }, () => change(h));
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + SHORT_DELAY_MS);
		// The refused request retried on claude-opus-5; the response carries the served id.
		h.warmer.onResponse({
			...makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })),
			content: [{ type: "fallback", from: { model: model.id }, to: { model: "claude-opus-5" } }],
			provider: model.provider,
			model: "claude-opus-5",
		});
		expect(h.warmer.status.nextWarmAt).toBe(Date.now() + LONG_DELAY_MS);
		expect(h.warmer.cacheEntry).toMatchObject({ tier: "long", ttlMs: 3_600_000 });
	});

	test("streaming mode stops when the agent settles", () => {
		const h = harness();
		h.mode = "streaming";
		start(h);
		h.warmer.onAgentSettled();
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "agent run settled" });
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
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache warming disabled" });
		expect(h.warmer.cacheEntry).toBeUndefined();
		// The provider's reported write tier wins over the credential guess.
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })));
		expect(h.warmer.cacheEntry).toEqual({ touchedAt: sentAt, tier: "long", ttlMs: 3_600_000 });
		h.current = false;
		expect(h.warmer.cacheEntry).toBeUndefined();
	});

	test("a failed or uncached response never publishes its entry", () => {
		const failed = harness();
		start(failed, { cacheRetention: "long" });
		failed.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 }), "error"));
		expect(failed.warmer.cacheEntry).toBeUndefined();

		const uncached = harness();
		start(uncached, { cacheRetention: "long" });
		uncached.warmer.onResponse(makeMessage(makeUsage({})));
		expect(uncached.warmer.cacheEntry).toBeUndefined();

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

	test("a refresh that hits the cache confirms and extends the entry; a rewrite extends it and stops; a miss does not", async () => {
		const h = harness();
		start(h);
		const firstTouch = Date.now();
		// Still pending: the long-running request has not answered yet.
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.cacheEntry).toEqual({ touchedAt: firstTouch + SHORT_DELAY_MS, tier: "short", ttlMs: 300_000 });

		// A replay that had to write the prefix again left it cached from its send, but warming stops.
		const rewritten = harness();
		rewritten.script = { kind: "generate", usage: makeUsage({ cacheWrite: PROMPT_TOKENS }) };
		start(rewritten);
		const rewrittenAt = Date.now() + SHORT_DELAY_MS;
		rewritten.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
		await advance(SHORT_DELAY_MS);
		expect(rewritten.warmer.status.reason).toBe("refresh missed the cache");
		expect(rewritten.warmer.cacheEntry?.touchedAt).toBe(rewrittenAt);

		// One that read nothing and wrote nothing no longer reaches the entry.
		const missed = harness();
		missed.script = { kind: "generate", usage: makeUsage({}) };
		start(missed);
		const missedTouch = Date.now();
		missed.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
		await advance(SHORT_DELAY_MS);
		expect(missed.warmer.status.reason).toBe("refresh missed the cache");
		expect(missed.warmer.cacheEntry?.touchedAt).toBe(missedTouch);
	});

	test("counts a refresh from when the provider sent it, past a wait for an in-flight slot", async () => {
		const slot = Promise.withResolvers<void>();
		const h = harness({
			stream: async (model, _context, options) => {
				await slot.promise;
				await options?.onPayload?.({}, model);
				return scriptedStream(
					{ kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) },
					{ options, consumed: [], cutOff: false },
				);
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
		const h = harness();
		h.script = { kind: "pending", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) };
		start(h);
		await advance(SHORT_DELAY_MS);
		expect(h.refreshes).toEqual([
			{ type: "start", phase: "streaming", method: "prewarm", provider: "anthropic", model: "claude-sonnet-5" },
		]);
		h.warmer.onAgentSettled();
		h.mode = "off";
		h.warmer.onModeChanged();
		expect(h.replays[0]?.options?.signal?.aborted).toBe(true);
		await drain();
		expect(h.warmed).toHaveLength(1);
		expect(h.warmed[0]?.message.usage.cacheRead).toBe(PROMPT_TOKENS);
		expect(h.refreshes).toEqual([
			{ type: "start", phase: "streaming", method: "prewarm", provider: "anthropic", model: "claude-sonnet-5" },
			{
				type: "end",
				phase: "streaming",
				method: "prewarm",
				provider: "anthropic",
				model: "claude-sonnet-5",
				outcome: "aborted",
				usage: h.warmed[0]?.message.usage,
				warmingStopReason: "cache warming disabled",
			},
		]);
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
		expect(h.refreshes.at(-1)).toEqual({
			type: "end",
			phase: "streaming",
			method: "prewarm",
			provider: "anthropic",
			model: "claude-sonnet-5",
			outcome: "aborted",
			warmingStopReason: "cache warming disabled",
		});
	});

	test("a new real request closes the superseded refresh without stopping the replacement", async () => {
		const h = harness();
		h.script = { kind: "pending", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) };
		start(h);
		await advance(SHORT_DELAY_MS);
		start(h);
		await drain();
		expect(h.replays[0]?.options?.signal?.aborted).toBe(true);
		expect(h.warmed).toHaveLength(1);
		expect(h.refreshes).toEqual([
			{ type: "start", phase: "streaming", method: "prewarm", provider: "anthropic", model: "claude-sonnet-5" },
			{
				type: "end",
				phase: "streaming",
				method: "prewarm",
				provider: "anthropic",
				model: "claude-sonnet-5",
				outcome: "aborted",
				usage: h.warmed[0]?.message.usage,
			},
		]);
		expect(h.warmer.status.state).toBe("scheduled");
		h.warmer.cancel();
	});

	test("mode off refuses to arm", () => {
		const h = harness();
		h.mode = "off";
		start(h);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache warming disabled" });
	});
});

/** Usage the provider billed `dollars` for. */
function billed(tokens: Parameters<typeof makeUsage>[0], dollars: number): Usage {
	const usage = makeUsage(tokens);
	usage.cost.total = dollars;
	return usage;
}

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

describe("cache warmer rent and buy-out", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("pre-warms where the endpoint takes max_tokens 0 and replays for the session once it refuses", async () => {
		const h = harness();
		h.script = { kind: "done", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) };
		start(h, { maxTokens: 4_096 });
		await advance(SHORT_DELAY_MS);
		expect(h.replays[0]?.options).toMatchObject({ prewarm: true, maxTokens: 4_096 });
		expect(h.warmer.status.state).toBe("scheduled");

		// The endpoint refuses a pre-warm with a forced tool choice: such a request replays.
		const forced = harness();
		start(forced, { toolChoice: "any" });
		expect(forced.warmer.status.decision?.method).toBe("replay");
		await advance(SHORT_DELAY_MS);
		expect(forced.replays[0]?.options).toMatchObject({ maxTokens: 1 });
		expect(forced.replays[0]?.options?.prewarm).toBeUndefined();

		const sent: string[] = [];
		const refused = harness({
			stream: (_model, _context, options) => {
				sent.push(options?.prewarm ? "prewarm" : `maxTokens ${options?.maxTokens}`);
				if (!options?.prewarm) {
					const usage = makeUsage({ cacheRead: PROMPT_TOKENS });
					return scriptedStream({ kind: "generate", usage }, { options, consumed: [], cutOff: false });
				}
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
		expect(sent).toEqual(["prewarm", "maxTokens 1"]);
		expect(refused.refreshes.map(event => `${event.type} ${event.method}`)).toEqual([
			"start prewarm",
			"end prewarm",
			"start replay",
			"end replay",
		]);
		expect(refused.warmer.status.state).toBe("scheduled");
		await advance(SHORT_DELAY_MS);
		expect(sent).toEqual(["prewarm", "maxTokens 1", "maxTokens 1"]);
	});

	test("prices a replay with the output this session's replays of the model were billed", async () => {
		const h = harness();
		h.script = { kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS, output: 2_000 }) };
		start(h, {}, { ...makeModel(), baseUrl: GATEWAY_BASE_URL });
		const read = (PROMPT_TOKENS * 0.3) / 1e6;
		expect(h.warmer.status.decision).toMatchObject({ method: "replay" });
		expect(h.warmer.status.decision?.warmCost).toBeCloseTo(read + (512 * 15) / 1e6, 9);
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.status.decision?.warmCost).toBeCloseTo(read + (2_000 * 15) / 1e6, 9);
	});

	test("streaming warming rents past an hour until the spend would pass the cost of losing the entry", async () => {
		const h = harness();
		// Losing a 1h entry costs a 1h write minus a read: (6 - 0.3) × 0.1M = $0.57; each refresh bills $0.10
		// against a $0.03 pre-warm estimate, so the sixth refresh is the last within the bound.
		h.script = { kind: "done", usage: billed({ cacheRead: PROMPT_TOKENS }, 0.1) };
		start(h, { cacheRetention: "long" });
		for (let refresh = 0; refresh < 8; refresh++) await advance(LONG_DELAY_MS);
		expect(h.replays).toHaveLength(6);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "refresh spend reached the cost of losing the cache",
		});
	});

	test("compacts a minute before expiry once renting stops paying", async () => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("armed", compactions) });
		// Compacting: read $0.03 + 5k summary $0.075 + re-writing 20k (3.75 - 0.3) $0.069 = $0.174 < expire $0.345.
		h.script = { kind: "done", usage: billed({ cacheRead: PROMPT_TOKENS }, 0.1) };
		start(h);
		await advance(SHORT_DELAY_MS);
		await advance(SHORT_DELAY_MS);
		expect(h.replays.map(record => record.options?.prewarm)).toEqual([true, true]);
		const touchedAt = h.warmer.cacheEntry?.touchedAt ?? 0;
		expect(h.warmer.status).toMatchObject({
			state: "scheduled",
			nextWarmAt: touchedAt + 240_000,
			decision: { action: "compact" },
		});
		await advance(240_000);
		expect(compactions).toEqual([touchedAt + 240_000]);
		expect(h.replays).toHaveLength(2);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "bridged by compaction",
			decision: { action: "compact" },
		});
	});

	test("never compacts a prompt under the threshold or under the keepalive strategy", async () => {
		for (const overrides of [
			{ thresholdTokens: () => PROMPT_TOKENS + 1 },
			{ strategy: (): CacheWarmingStrategy => "keepalive" },
		]) {
			const compactions: number[] = [];
			const h = harness({ bridge: bridge("armed", compactions, overrides) });
			h.script = { kind: "done", usage: billed({ cacheRead: PROMPT_TOKENS }, 0.1) };
			start(h);
			for (let refresh = 0; refresh < 5; refresh++) await advance(SHORT_DELAY_MS);
			expect(compactions).toEqual([]);
			// Expire ($0.345) is the only buy-out: refreshes at $0, $0.10, $0.20, $0.30 spent.
			expect(h.replays).toHaveLength(4);
			expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");
		}
	});

	test("a bridge compaction that never reached the provider is replaced by one refresh", async () => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("failed-unaccepted", compactions) });
		h.script = { kind: "done", usage: billed({ cacheRead: PROMPT_TOKENS }, 0.1) };
		start(h);
		await advance(SHORT_DELAY_MS);
		await advance(SHORT_DELAY_MS);
		await advance(240_000);
		expect(compactions).toHaveLength(1);
		// The fallback refresh went out at the compaction point; compaction is no longer a buy-out.
		expect(h.replays).toHaveLength(3);
		expect(h.warmer.status.decision?.compactCost).toBeUndefined();
		for (let refresh = 0; refresh < 3; refresh++) await advance(SHORT_DELAY_MS);
		expect(compactions).toHaveLength(1);
		expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");

		// One that read the entry already refreshed it: warming stops without another request.
		const accepted = harness({ bridge: bridge("failed-accepted", compactions) });
		accepted.script = { kind: "done", usage: billed({ cacheRead: PROMPT_TOKENS }, 0.1) };
		start(accepted);
		await advance(SHORT_DELAY_MS);
		await advance(SHORT_DELAY_MS);
		await advance(240_000);
		expect(accepted.replays).toHaveLength(2);
		expect(accepted.warmer.status.reason).toBe("bridge compaction failed");
	});

	test("the compact strategy compacts at the first decision once the prompt reaches the threshold", async () => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("armed", compactions, { strategy: () => "compact" }) });
		start(h);
		const startedAt = Date.now();
		expect(h.warmer.status).toMatchObject({ nextWarmAt: startedAt + 240_000, decision: { action: "compact" } });
		await advance(240_000);
		expect(compactions).toEqual([startedAt + 240_000]);
		expect(h.replays).toHaveLength(0);
	});
});
