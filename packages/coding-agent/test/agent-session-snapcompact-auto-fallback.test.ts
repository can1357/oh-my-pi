import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { Context, Message, OneshotRetryInfo, OneshotRetryOptions } from "@oh-my-pi/pi-ai";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { completeSimpleSideStream } from "./helpers/complete-simple-side-stream";
import { createTestRegistry, createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { assistantMsg, userMsg } from "./utilities";

const UNRENDERABLE = "\u{378}".repeat(100);
const QWEN = "alibaba/qwen3-coder-480b-a35b-instruct";
const AIML_CLAUDE = "claude-sonnet-4-5-20250929";

interface HarnessOptions {
	provider: GeneratedProvider;
	id: string;
	seed?: Message[];
	/** Null leaves compaction.methodOrder at its schema default. */
	methodOrder?: readonly CompactionMethod[] | null;
	settings?: Record<string, unknown>;
}

function createHarness({ provider, id, seed, methodOrder = ["snapcompact", "soft"], settings }: HarnessOptions) {
	const model = getBundledModel(provider, id)!;
	const registry = createTestRegistry("aimlapi");
	for (const key of ["anthropic", "openai", "fireworks"]) registry.authStorage.keys.setRuntime(key, "test-key");
	const sessionManager = SessionManager.inMemory();
	for (const message of seed ?? [{ role: "user", content: "hello", timestamp: Date.now() }]) {
		sessionManager.appendMessage(message);
	}
	const { session, settings: live } = createTestSession({
		model,
		registry,
		sessionManager,
		messages: [],
		// Compaction requests go through the session's side transport; the soft-summary tests stub `completeSimple`.
		config: { sideStreamFn: completeSimpleSideStream },
		settings: {
			"compaction.enabled": true,
			"retry.enabled": true,
			// Assert the blocking threshold pass itself; keep the speculation grace band from deferring it.
			"compaction.asyncEnabled": false,
			...(methodOrder && { "compaction.methodOrder": [...methodOrder] }),
			// A 1-token recent window makes the cut always summarize the seeded history snapcompact preflights.
			"compaction.keepRecentTokens": 1,
			modelRoles: { vision: `aimlapi/${AIML_CLAUDE}` },
			...settings,
		},
	});
	const firstKeptEntryId = sessionManager.getBranch()[0].id;
	const compact = vi.spyOn(compactionModule, "compact").mockResolvedValue({
		summary: "compacted",
		firstKeptEntryId,
		tokensBefore: 123,
		details: {},
	});
	const end = Promise.withResolvers<{ action: string; errorMessage?: string }>();
	const notices: string[] = [];
	const failures: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
		if (event.type !== "auto_compaction_end") return;
		if (event.errorMessage) failures.push(event.errorMessage);
		if (!event.aborted && (event.result !== undefined || event.skipped === true)) {
			end.resolve({ action: event.action, errorMessage: event.errorMessage });
		}
	});

	/** Prompt tokens between the threshold and the window: a threshold compaction, not overflow recovery. */
	const triggerThreshold = () => {
		const contextWindow = model.contextWindow ?? 0;
		const threshold = compactionModule.resolveThresholdTokens(contextWindow, cfgCompaction.get(live));
		const tokens = contextWindow > 0 ? Math.floor((threshold + contextWindow) / 2) : 246_000;
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const message = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "Done." }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop" as const,
			usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: zero },
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	};

	/** Routes soft summaries through the session's actual retry option while keeping snapcompact local. */
	const stubSoftSummarizer = (failureFor: (request: number) => string | undefined) => {
		const requests: string[] = [];
		const policies: unknown[] = [];
		const retries: OneshotRetryInfo[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			requests.push(`${model.provider}/${model.id}`);
			const errorMessage = failureFor(requests.length);
			return errorMessage === undefined
				? assistantMsg("soft summary")
				: { ...assistantMsg(""), stopReason: "error" as const, errorMessage };
		});
		compact.mockImplementation(async (preparation, model, _apiKey, _instructions, _signal, options) => {
			const complete = options?.completeImpl;
			if (!complete) {
				return {
					summary: "compacted",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: 123,
					details: {},
				};
			}
			const retry = options.oneshotRetry;
			policies.push(retry);
			const retryWithJournal: OneshotRetryOptions | undefined =
				retry && typeof retry === "object"
					? {
							...retry,
							onRetry: (info: OneshotRetryInfo) => {
								retries.push(info);
								retry.onRetry?.(info);
							},
						}
					: undefined;
			const context: Context = { messages: [] };
			const run = () => complete(model, context, {});
			const message = retry === false ? await run() : await ai.retryTransientCompletion(run, retryWithJournal);
			if (message.stopReason === "error") throw new Error(message.errorMessage);
			return {
				summary: "soft summary",
				shortSummary: "soft summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 42,
				details: {},
			};
		});
		return { policies, requests, retries };
	};

	return {
		session,
		sessionManager,
		registry,
		compact,
		notices,
		failures,
		triggerThreshold,
		stubSoftSummarizer,
		ended: () => end.promise,
	};
}

afterEach(async () => {
	vi.useRealTimers();
	await disposeTestSessions();
	vi.restoreAllMocks();
});

describe("AgentSession auto-snapcompact local-blocker fallback", () => {
	// Soft fallbacks: snapcompact unavailable, wire strips images (`compat.stripImageInput`), or unrenderable glyphs.
	it.each([
		["soft when snapcompact is unavailable", "aimlapi", QWEN, undefined, "context-full", 1, undefined],
		["soft when the wire strips images", "fireworks", "deepseek-v4-flash", undefined, "context-full", 1, undefined],
		["snapcompact for a non-OpenAI vision model", "aimlapi", AIML_CLAUDE, null, "snapcompact", 0, undefined],
		["OpenAI server compaction first by default", "openai", "gpt-5", null, "remote", 1, undefined],
		["snapcompact after a failed OpenAI server compaction", "openai", "gpt-5", null, "snapcompact", 1, "reject"],
		["soft when glyphs make snapcompact unsafe", "aimlapi", AIML_CLAUDE, undefined, "context-full", 1, "glyphs"],
	] as const)("uses %s", async (_name, provider, id, methodOrder, action, calls, variant) => {
		const seed: Message[] | undefined =
			variant === "glyphs" ? [{ role: "user", content: UNRENDERABLE, timestamp: Date.now() }] : undefined;
		const harness = createHarness({ provider, id, methodOrder, seed });
		if (variant === "reject") harness.compact.mockRejectedValue(new Error("server compaction unavailable"));
		harness.triggerThreshold();

		expect(await harness.ended()).toEqual({ action, errorMessage: undefined });
		expect(harness.compact).toHaveBeenCalledTimes(calls);
		const entry = harness.sessionManager.getBranch().find(e => e.type === "compaction");
		expect(entry).toMatchObject(action === "context-full" ? { summary: "compacted" } : { type: "compaction" });
		if (variant === "glyphs") {
			const notice = harness.notices.find(m => m.startsWith("snapcompact disabled: no installed font covers"));
			expect(notice).toContain("trying the next preferred compaction method.");
		}
	});

	const RATE_LIMIT = "429 rate_limit_error retry-after-ms=";
	it.each([
		[
			"advances past a long retry-after to the next method",
			["remote", "soft"],
			{ "retry.maxDelayMs": 100 },
			`${RATE_LIMIT}60144000`,
			undefined,
		],
		["waits out a retry-after within retry.maxDelayMs", ["remote"], {}, `${RATE_LIMIT}45000`, 45_000],
		[
			"waits through a usage reset with retry.waitForUsageReset",
			["remote"],
			{ "retry.waitForUsageReset": true },
			"429 usage limit reached; quota exceeded retry-after-ms=7200000",
			7_200_000,
		],
	] as const)("Anthropic native compaction %s", async (_name, methodOrder, settings, error, waited) => {
		const harness = createHarness({ provider: "anthropic", id: "claude-sonnet-4-6", methodOrder, settings });
		const wait = mockSchedulerWaitWithClock();
		harness.compact.mockRejectedValueOnce(new compactionModule.NativeCompactionError(new Error(error)));
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(harness.compact).toHaveBeenCalledTimes(2);
		if (waited === undefined) {
			expect(result.action).toBe("context-full");
			expect(harness.failures.some(m => m.includes("trying the next preferred compaction method"))).toBe(true);
			expect(wait).not.toHaveBeenCalled();
		} else {
			expect(result.errorMessage).toBeUndefined();
			const waitedMs = wait.mock.calls.reduce((total, [delayMs]) => total + delayMs, 0);
			expect(Math.abs(waitedMs - waited)).toBeLessThan(1_000);
		}
	});

	it("resumes a compaction waiting out a usage limit when a new account is signed in", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["remote"],
			settings: { "retry.waitForUsageReset": true },
		});
		const auth = harness.registry.authStorage;
		const login = (key: string) => ({ type: "api_key" as const, key, source: "login" as const });
		auth.keys.removeRuntime("anthropic");
		await auth.credentials.set("anthropic", [login("spent-key")]);
		const wait = mockSchedulerWaitWithClock();
		const advanceClock = wait.getMockImplementation()!;
		let waitedMs = 0;
		wait.mockImplementation(async (delayMs, options) => {
			await advanceClock(delayMs, options);
			if (waitedMs < 60_000 && waitedMs + delayMs >= 60_000) {
				await auth.credentials.set("anthropic", [login("spent-key"), login("fresh-key")]);
			}
			waitedMs += delayMs;
		});
		harness.compact.mockRejectedValueOnce(
			new compactionModule.NativeCompactionError(
				new Error("429 usage limit reached; quota exceeded retry-after-ms=7200000"),
			),
		);
		harness.triggerThreshold();

		expect((await harness.ended()).errorMessage).toBeUndefined();
		await harness.session.waitForIdle();
		expect(harness.compact).toHaveBeenCalledTimes(2);
		expect(waitedMs).toBeGreaterThanOrEqual(60_000);
		expect(waitedMs).toBeLessThan(120_000);
	});

	it("resumes a compaction waiting out a usage limit when the account's block is lifted early", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["remote"],
			settings: { "retry.waitForUsageReset": true },
		});
		const auth = harness.registry.authStorage;
		auth.keys.removeRuntime("anthropic");
		await auth.credentials.set("anthropic", [{ type: "api_key", key: "spent-key", source: "login" }]);
		const wait = mockSchedulerWaitWithClock();
		const advanceClock = wait.getMockImplementation()!;
		let waitedMs = 0;
		wait.mockImplementation(async (delayMs, options) => {
			await advanceClock(delayMs, options);
			if (waitedMs < 60_000 && waitedMs + delayMs >= 60_000) {
				// What a saved reset redeemed by another process does to the shared store.
				for (const row of auth.credentials.list("anthropic")) auth.blocks.deleteAll(row.id);
			}
			waitedMs += delayMs;
		});
		harness.compact.mockImplementationOnce(async () => {
			// The request's auth retry records the block before compaction sees the error.
			await auth.limits.markReached("anthropic", harness.session.sessionId, {
				apiKey: "spent-key",
				retryAfterMs: 7_200_000,
				providerTimed: true,
			});
			throw new compactionModule.NativeCompactionError(
				new Error("429 usage limit reached; quota exceeded retry-after-ms=7200000"),
			);
		});
		harness.triggerThreshold();

		expect((await harness.ended()).errorMessage).toBeUndefined();
		await harness.session.waitForIdle();
		expect(harness.compact).toHaveBeenCalledTimes(2);
		expect(waitedMs).toBeGreaterThanOrEqual(60_000);
		expect(waitedMs).toBeLessThan(120_000);
	});

	const TRANSPORT_LOST =
		"Anthropic compaction failed: Connection error: connection lost after 12.5s, after the 5.7MB request body was written to the socket, before any response (ETIMEDOUT).";
	it.each([
		// The transport already retried; replaying multiplies its budget while `soft` waits.
		{ transportRetried: true, remote: [true, false] },
		// A single-shot transport (V1 `/responses/compact`) did not, so the configured retry still runs.
		{ transportRetried: false, remote: [true, true] },
	])("native transport failure with a later method ($transportRetried)", async ({ transportRetried, remote }) => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["remote", "soft"],
			seed: [userMsg("first question"), assistantMsg("first answer"), userMsg("second question")],
			settings: { "contextPromotion.enabled": false },
		});
		const wait = mockSchedulerWaitWithClock();
		vi.spyOn(harness.session.agent, "continue").mockResolvedValue();
		harness.compact.mockRejectedValueOnce(
			new compactionModule.NativeCompactionError(new Error(TRANSPORT_LOST), transportRetried),
		);
		harness.triggerThreshold();

		await harness.ended();
		await harness.session.waitForIdle();
		expect(harness.compact.mock.calls.map(call => call[0].settings.remoteEnabled)).toEqual([...remote]);
		expect(wait).toHaveBeenCalledTimes(transportRetried ? 0 : 1);
	});

	it("surfaces the Anthropic error when no preferred method remains", async () => {
		const harness = createHarness({ provider: "anthropic", id: "claude-sonnet-4-6", methodOrder: ["remote"] });
		const wait = mockSchedulerWaitWithClock();
		harness.compact.mockRejectedValue(new compactionModule.NativeCompactionError(new Error(`${RATE_LIMIT}60144000`)));
		const end = Promise.withResolvers<string | undefined>();
		harness.session.subscribe(event => {
			if (event.type === "auto_compaction_end") end.resolve(event.errorMessage);
		});
		harness.triggerThreshold();
		expect(await end.promise).toContain(`${RATE_LIMIT}60144000`);
		expect(harness.compact).toHaveBeenCalledTimes(1);
		expect(wait).not.toHaveBeenCalled();
	});

	it("uses soft compaction for a default manual pass when no face covers the transcript", async () => {
		const seed: Message[] = [
			{ role: "user", content: UNRENDERABLE, timestamp: 1 },
			{ role: "user", content: "Keep this turn.", timestamp: 2 },
		];
		const harness = createHarness({ provider: "aimlapi", id: AIML_CLAUDE, seed });
		expect((await harness.session.compact()).summary).toBe("compacted");
		expect(harness.compact).toHaveBeenCalledTimes(1);
		expect(harness.notices.some(m => m.includes("no installed font covers the whole transcript"))).toBe(true);
	});
});

describe("automatic soft-compaction summary retry ownership", () => {
	const LONG_RATE_LIMIT = "429 rate_limit_error retry-after-ms=60144000";

	it("advances a long usage-limit failure to the next candidate without an inner retry", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft"],
			settings: { "models.offline": true, "retry.maxDelayMs": 100 },
		});
		const current = harness.session.model!;
		const fallback = getBundledModel("anthropic", "claude-opus-4-6")!;
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([current, fallback]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([current, fallback]);
		const wait = mockSchedulerWaitWithClock();
		const soft = harness.stubSoftSummarizer(request => (request === 1 ? LONG_RATE_LIMIT : undefined));
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(result.errorMessage).toBeUndefined();
		expect(soft.requests).toEqual([`${current.provider}/${current.id}`, `${fallback.provider}/${fallback.id}`]);
		expect(soft.policies).toHaveLength(2);
		expect(soft.policies[0]).toBe(false);
		expect(wait).not.toHaveBeenCalled();
	});

	it("advances a long usage-limit failure to the next method without an inner retry", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft", "snapcompact"],
			settings: { "models.offline": true, "retry.maxDelayMs": 100 },
		});
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([harness.session.model!]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([
			harness.session.model!,
		]);
		const wait = mockSchedulerWaitWithClock();
		const soft = harness.stubSoftSummarizer(() => LONG_RATE_LIMIT);
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(result.action).toBe("snapcompact");
		expect(soft.requests).toHaveLength(1);
		expect(soft.policies).toEqual([false]);
		expect(wait).not.toHaveBeenCalled();
	});

	it("leaves an over-cap usage reset to the outer wait policy", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft"],
			settings: {
				"models.offline": true,
				"retry.maxRetries": 3,
				"retry.maxDelayMs": 100,
				"retry.waitForUsageReset": true,
			},
		});
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([harness.session.model!]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([
			harness.session.model!,
		]);
		const wait = mockSchedulerWaitWithClock();
		const soft = harness.stubSoftSummarizer(request =>
			request === 1 ? "429 usage limit reached; quota exceeded retry-after-ms=120000" : undefined,
		);
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(result.errorMessage).toBeUndefined();
		expect(soft.requests).toHaveLength(2);
		expect(harness.compact).toHaveBeenCalledTimes(2);
		expect(soft.retries).toHaveLength(0);
		const waitedMs = wait.mock.calls.reduce((total, [delayMs]) => total + delayMs, 0);
		expect(Math.abs(waitedMs - 120_000)).toBeLessThan(1_000);
	});

	it("recovers a final soft summary through a 12-second outage with the configured retry budget", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft"],
			settings: {
				"models.offline": true,
				"retry.maxRetries": 3,
				"retry.baseDelayMs": 5_000,
				"retry.maxDelayMs": 300_000,
			},
		});
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([harness.session.model!]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([
			harness.session.model!,
		]);
		vi.useFakeTimers();
		vi.spyOn(Math, "random").mockReturnValue(0);
		const startedAt = performance.now();
		const soft = harness.stubSoftSummarizer(() =>
			performance.now() - startedAt < 12_000 ? "overloaded_error: temporary transport failure" : undefined,
		);
		const ended = harness.ended();
		harness.triggerThreshold();
		const flush = async () => {
			for (let turn = 0; turn < 100; turn++) await Promise.resolve();
		};
		await flush();
		for (const delayMs of [3_750, 6_000, 6_000, 6_000]) {
			vi.advanceTimersByTime(delayMs);
			await flush();
		}

		const result = await ended;
		await harness.session.waitForIdle();
		expect(result.errorMessage).toBeUndefined();
		expect(soft.requests).toHaveLength(4);
		expect(harness.compact).toHaveBeenCalledTimes(1);
		expect(soft.policies[0]).toMatchObject({ maxAttempts: 4, baseDelayMs: 5_000, maxDelayMs: 300_000 });
		expect(soft.retries.map(retry => retry.delayMs)).toEqual([3_750, 6_000, 6_000]);
		expect(performance.now() - startedAt).toBeGreaterThanOrEqual(12_000);
	});
});
