/**
 * The status line's context usage: it surfaces `session.getContextUsage()`,
 * which anchors on the last assistant's real provider prompt-token count — so
 * the bar matches the provider and the `/context` panel instead of an
 * independent estimate that drifted past 100%.
 *
 * Painting is not an input: the facts re-read usage when the session reports a
 * change (an event, or `refresh()` for changes that emit none), and repeated
 * paints in between reuse the snapshot — the per-paint recompute is what
 * previously froze large sessions.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ContextUsage } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import {
	disposeStatusLines,
	flushStatus,
	lineText,
	type StatusSessionStub,
	segmentText,
	statusFacts,
	statusLine,
	statusRows,
	statusSession,
} from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** A session reporting `usage()` for a model with `contextWindow`. */
function usageSession(usage: () => ContextUsage | undefined, contextWindow = 200_000) {
	const model = { id: "test-model", provider: "test", contextWindow, input: ["text"] };
	return statusSession({ model, state: { messages: [], model }, getContextUsage: usage });
}

/** A session the test emits events to; `overrides` supply what it reports. */
function emittingSession(overrides: StatusSessionStub) {
	let emit!: (event: { type: string }) => void;
	const session = statusSession({
		subscribe: (listener: typeof emit) => {
			emit = listener;
			return () => {};
		},
		...overrides,
	});
	return { session, emit: (type: string) => emit({ type }) };
}

describe("status line context usage", () => {
	it("surfaces the provider-anchored usage, falling back to the model window with 0 tokens", () => {
		const line = statusLine(usageSession(() => ({ tokens: 5000, contextWindow: 272_000, percent: 1.8 })));
		expect(line.contextBreakdown()).toEqual({ usedTokens: 5000, contextWindow: 272_000 });
		expect(line.facts().context).toMatchObject({ tokens: 5000, window: 272_000 });

		const fallback = statusLine(usageSession(() => undefined, 128_000));
		expect(fallback.contextBreakdown()).toEqual({ usedTokens: 0, contextWindow: 128_000 });
	});

	it("re-reads usage when the session reports a change, not on every paint", () => {
		let usage = { tokens: 100, contextWindow: 200_000, percent: 0.05 };
		const getUsage = vi.fn(() => usage);
		const line = statusLine(usageSession(getUsage), {
			preset: "custom",
			leftSegments: ["context_pct"],
			rightSegments: [],
		});
		lineText(line);
		lineText(line);
		expect(getUsage).toHaveBeenCalledTimes(1);

		usage = { tokens: 250, contextWindow: 200_000, percent: 0.125 };
		line.refresh();
		expect(line.facts().context.tokens).toBe(250);
		expect(getUsage).toHaveBeenCalledTimes(2);
	});

	it("refreshes token-dependent facts on deltas, and the full snapshot on the next session event", async () => {
		vi.useFakeTimers();
		const readName = vi.fn(() => "live session");
		let tokens = 100;
		let window = 20_000;
		const boundaries = vi.spyOn(statusLineHost, "computeCompactionBoundaries");
		const { session, emit } = emittingSession({
			sessionManager: { getSessionName: readName },
			getContextUsage: () => ({ tokens, contextWindow: window, percent: 0 }),
			getPromptCacheStatus: (_now: number, nextTokens: number) => ({ nextTokens }),
		});
		const line = statusLine(session, { preset: "custom", leftSegments: ["cache"], rightSegments: [] });
		const delta = async () => {
			emit("message_update");
			vi.advanceTimersByTime(100);
			await flushStatus();
		};
		line.facts();
		readName.mockClear();
		tokens = 200;
		emit("message_update");
		await delta();
		expect(line.facts()).toMatchObject({ context: { tokens }, promptCache: { nextTokens: tokens } });
		expect(readName).not.toHaveBeenCalled();
		expect(boundaries).toHaveBeenCalledTimes(1);

		window = 40_000;
		await delta();
		expect(line.facts().context.window).toBe(window);
		expect(boundaries).toHaveBeenCalledTimes(2);

		emit("message_end");
		await flushStatus();
		expect(line.facts().sessionName).toBe("live session");
		expect(readName).toHaveBeenCalled();
	});

	it("matches a full repaint throughout a stream without publishing unchanged facts", async () => {
		vi.useFakeTimers();
		let tokens = 100;
		let rate: number | null = null;
		let running = false;
		let accountLabel: string | undefined;
		const getUsage = vi.fn(() => ({ tokens, contextWindow: 1_000, percent: tokens / 10 }));
		const { session, emit } = emittingSession({
			getContextUsage: getUsage,
			tokenRate: { rate: () => rate },
			getAsyncJobSnapshot: () => ({ running: running ? [{ type: "bash" }] : [] }),
			getAnthropicSlowModeLabel: () => accountLabel,
		});
		const settings: StatusLineSettings = { preset: "custom", leftSegments: ["context_pct"], rightSegments: [] };
		const reference = statusLine(session, settings);
		const live = statusLine(session, settings);
		const step = async (type: string) => {
			emit(type);
			vi.advanceTimersByTime(100);
			await flushStatus();
			reference.refresh();
			expect(statusRows(settings, live.facts())).toEqual(statusRows(settings, reference.facts()));
		};

		const initial = live.facts();
		expect(live.composerRate()).toBeUndefined();
		rate = 17.34;
		await step("message_update");
		expect(live.composerRate()).toBe(17.3);
		expect(live.facts()).toBe(initial);

		tokens = 250;
		await step("message_update");
		expect(live.facts().context.tokens).toBe(250);
		const changed = live.facts();
		getUsage.mockClear();
		await step("tool_stream_update");
		expect(live.facts()).toBe(changed);
		expect(getUsage).toHaveBeenCalledTimes(1); // reference only

		running = true;
		accountLabel = "low priority";
		await step("tool_execution_update");
		expect(live.facts()).toMatchObject({ jobs: 1, slowModeLabel: accountLabel });
		running = false;
		accountLabel = undefined;
		await step("tool_execution_update");
		expect(live.facts().slowModeLabel).toBeUndefined();
		tokens = 420;
		await step("message_end");
		expect(live.facts()).toMatchObject({ jobs: 0, context: { tokens } });
	});

	it("reads the prompt-cache status for a built-in preset that shows the cache segment (#20911)", () => {
		const session = statusSession({
			getContextUsage: () => ({ tokens: 300, contextWindow: 20_000, percent: 1.5 }),
			getPromptCacheStatus: (_now: number, nextTokens: number) => ({ nextTokens }),
		});
		// Stored custom lists without `cache` must not hide the preset's own `cache` segment.
		const line = statusLine(session, { preset: "nerd", leftSegments: ["model"], rightSegments: [] });
		expect(line.facts()).toMatchObject({ promptCache: { nextTokens: 300 } });
		line.previewSettings({ preset: "custom" });
		expect(line.facts().promptCache).toBeUndefined();
	});

	it.each([
		// 5000 / 272000 → 1.8%, window formatted as 272K (matches the footer gauge).
		{ context: { tokens: 5000, window: 272_000, percent: 1.8 }, text: "1.8%/272K" },
		// A speculative post-compaction estimate.
		{ context: { tokens: 1234, window: 272_000, percent: 0.45 }, text: "0.5%/272K" },
		// Unknown model window.
		{ context: { tokens: 5000, window: 0, percent: null }, text: "5K/?" },
	])("renders $text in the context segment", ({ context, text }) => {
		expect(segmentText("context_pct", statusFacts({ context }))).toContain(text);
	});
});
