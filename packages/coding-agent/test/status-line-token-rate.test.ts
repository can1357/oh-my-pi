import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { calculateTokensPerSecond } from "@oh-my-pi/pi-coding-agent/utils/token-rate";
import { segmentText, statusFacts } from "./helpers/session-status-line";

function assistant(output: number, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4.5",
		usage: {
			input: 10,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10 + output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1_000,
		...overrides,
	};
}

describe("token_rate status-line segment", () => {
	it("renders per-second throughput without a numeric slash path, hidden while unknown", () => {
		const content = segmentText("token_rate", statusFacts({ tokensPerSecond: 35.5 }));
		expect(content).toContain("35.5");
		expect(content).toMatch(/(?:\/s|\bs\b|\bsec(?:ond)?s?\b|\btps\b)/i);
		expect(content).not.toMatch(/\b\d+(?:\.\d+)?\/s\b/);
		expect(segmentText("token_rate", statusFacts({ tokensPerSecond: null }))).toBeNull();
	});
});

describe("token rate calculation", () => {
	it.each<{ name: string; message: AssistantMessage; streaming?: boolean; now?: number; rate: number | null }>([
		{ name: "completed message duration metadata", message: assistant(120, { duration: 2_000 }), rate: 60 },
		{
			name: "elapsed time while streaming without duration metadata",
			message: assistant(45, { timestamp: 10_000 }),
			streaming: true,
			now: 13_000,
			rate: 15,
		},
		{ name: "a near-zero duration (unstable spike)", message: assistant(5, { duration: 50 }), rate: null },
		{
			name: "an interrupted stream without duration metadata",
			message: assistant(50, { stopReason: "aborted" }),
			rate: null,
		},
		{ name: "no output tokens", message: assistant(0), rate: null },
	])("rate from $name", ({ message, streaming = false, now, rate }) => {
		expect(calculateTokensPerSecond([message], streaming, now)).toBe(rate);
	});
});
