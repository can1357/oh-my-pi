import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Message } from "@oh-my-pi/pi-ai";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction-methods";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestRegistry, createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const UNRENDERABLE = "\u{10FFFF}".repeat(100);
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

	return { session, sessionManager, compact, notices, failures, triggerThreshold, ended: () => end.promise };
}

afterEach(async () => {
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
		expect(harness.compact).toHaveBeenCalledTimes(2);
		if (waited === undefined) {
			expect(result.action).toBe("context-full");
			expect(harness.failures.some(m => m.includes("trying the next preferred compaction method"))).toBe(true);
			expect(wait).not.toHaveBeenCalled();
		} else {
			expect(result.errorMessage).toBeUndefined();
			expect(wait).toHaveBeenCalledWith(waited, expect.anything());
		}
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
