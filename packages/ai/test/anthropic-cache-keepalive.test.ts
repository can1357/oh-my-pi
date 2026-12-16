import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	armClaudeCacheKeepalive,
	claudeCacheKeepaliveHeldUntil,
	isClaudeCacheKeepaliveAvailable,
	noteClaudeCacheActivity,
	resetClaudeCacheKeepaliveForTesting,
	settleClaudeCacheKeepalive,
} from "@oh-my-pi/pi-ai/providers/anthropic-cache-keepalive";
import type { Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";

withOfficialAnthropicEndpoint();

const KEEPALIVE_BETA = "cache-keepalive-2026-09-03";
const MINUTE = 60_000;

const MODEL = buildModel({
	id: "claude-sonnet-4-6",
	name: "Claude Sonnet 4.6",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const CONTEXT: Context = {
	messages: [{ role: "user", content: "Hi", timestamp: 1 }],
	tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
};

function reply(headers: Record<string, string>): Response {
	const events = [
		{ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const body = `${events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream", ...headers } });
}

/** Flush the promise chains a fake-timer tick starts. */
const settle = async () => {
	for (let i = 0; i < 10; i++) await Promise.resolve();
};

afterEach(() => {
	resetClaudeCacheKeepaliveForTesting();
	vi.useRealTimers();
});

describe("Anthropic cache keepalive", () => {
	it("touches the record of a request the server keeps alive", async () => {
		vi.useFakeTimers();
		const touches: Array<{ url: string; body: unknown; betas: string | null }> = [];
		let requestBetas = "";
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/v1/messages/cache_touch")) {
				touches.push({
					url,
					body: JSON.parse(requestBodyText(init) ?? "{}"),
					betas: new Headers(init?.headers).get("anthropic-beta"),
				});
				return new Response("{}", { status: 200 });
			}
			requestBetas = new Headers(init?.headers).get("anthropic-beta") ?? "";
			return reply({ "request-id": "req_keep", "anthropic-cache-keepalive": "active" });
		};

		await streamAnthropic(MODEL, CONTEXT, {
			apiKey: "sk-ant-oat01-test",
			isOAuth: true,
			sessionId: "sess-keep",
			anthropicCacheKeepalive: true,
			fetch,
		}).result();
		vi.advanceTimersByTime(30_000);
		await settle();

		expect(requestBetas).toContain(KEEPALIVE_BETA);
		expect(touches).toEqual([
			{
				url: "https://api.anthropic.com/v1/messages/cache_touch",
				body: { request_id: "req_keep" },
				betas: `oauth-2025-04-20,${KEEPALIVE_BETA}`,
			},
		]);
	});

	it("stops renewing once the session has been idle for an hour", async () => {
		vi.useFakeTimers();
		let touches = 0;
		armClaudeCacheKeepalive("sess-idle", "req_idle", async () => {
			touches++;
		});
		settleClaudeCacheKeepalive("sess-idle", "req_idle");

		for (let elapsed = 0; elapsed < 59 * MINUTE; elapsed += 30_000) {
			vi.advanceTimersByTime(30_000);
			await settle();
		}
		const whileActive = touches;
		for (let elapsed = 0; elapsed < 20 * MINUTE; elapsed += 30_000) {
			vi.advanceTimersByTime(30_000);
			await settle();
		}

		expect(whileActive).toBeGreaterThan(100);
		expect(touches - whileActive).toBeLessThanOrEqual(2);
		// Activity after the record lapsed does not revive it.
		noteClaudeCacheActivity("sess-idle");
		vi.advanceTimersByTime(5 * MINUTE);
		await settle();
		expect(touches - whileActive).toBeLessThanOrEqual(2);
	});

	it("holds only the live record's request, five minutes past its last renewal", async () => {
		vi.useFakeTimers();
		armClaudeCacheKeepalive("sess-hold", "req_old", async () => {});
		armClaudeCacheKeepalive("sess-hold", "req_new", async () => {});
		settleClaudeCacheKeepalive("sess-hold", "req_new");
		vi.advanceTimersByTime(30_000);
		await settle();

		// The later request replaced the earlier one's record.
		expect(claudeCacheKeepaliveHeldUntil("sess-hold", "req_old")).toBeUndefined();
		expect(claudeCacheKeepaliveHeldUntil("sess-hold", "req_new")).toBe(Date.now() + 5 * MINUTE);
	});

	it("turns keepalive off when the touch route refuses the login", async () => {
		vi.useFakeTimers();
		armClaudeCacheKeepalive("sess-refused", "req_refused", async () => {
			throw Object.assign(new Error("refused"), { status: 403 });
		});

		vi.advanceTimersByTime(30_000);
		await settle();

		expect(isClaudeCacheKeepaliveAvailable()).toBe(false);
	});
});
