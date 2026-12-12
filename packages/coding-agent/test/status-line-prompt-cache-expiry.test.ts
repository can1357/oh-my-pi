/**
 * The `cache` marker turns cold when the prompt-cache entry lapses, even with no segment ticking the clock (#22211).
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { PromptCacheStatus } from "../src/modes/view-model/status-line/host";
import type { StatusLineSettings } from "../src/modes/view-model/status-line/types";
import { disposeStatusLines, statusLine, statusSession } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
	setSystemTime();
});

const CACHE_ONLY: StatusLineSettings = {
	preset: "custom",
	leftSegments: [],
	rightSegments: ["cache"],
	separator: "none",
	transparent: true,
};

const TTL_MS = 5 * 60_000;

function cacheSession(touchedAt: number) {
	return statusSession({
		getPromptCacheStatus: (nowMs: number): PromptCacheStatus => {
			const expiresAt = touchedAt + TTL_MS;
			const expired = nowMs >= expiresAt;
			return {
				state: expired ? "cold" : "warm",
				...(expired ? { reason: { kind: "expired", at: expiresAt } } : {}),
				inferred: false,
				tier: "short",
				touchedAt,
				ttlMs: TTL_MS,
				expiresAt,
				cachedTokens: 1000,
				nextTokens: 1000,
			};
		},
	});
}

describe("prompt cache marker expiry", () => {
	it("turns cold at the entry's expiry while idle without a time segment", () => {
		vi.useFakeTimers();
		const start = Date.UTC(2026, 0, 5, 12, 0, 0);
		setSystemTime(start);
		const line = statusLine(cacheSession(start), CACHE_ONLY);
		expect(line.facts().promptCache?.state).toBe("warm");

		setSystemTime(start + TTL_MS - 1);
		vi.advanceTimersByTime(TTL_MS - 1);
		expect(line.facts().promptCache?.state).toBe("warm");

		setSystemTime(start + TTL_MS);
		vi.advanceTimersByTime(1);
		expect(line.facts().promptCache?.state).toBe("cold");
	});
});
