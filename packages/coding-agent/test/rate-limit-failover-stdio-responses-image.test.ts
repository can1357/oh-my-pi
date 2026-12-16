/**
 * `omp auth-gateway stdio` on `/v1/responses`: a tool output that references an
 * OpenAI image file id needs a Responses-compatible upstream, and the gateway
 * refuses any other model for that request before sending anything. A fallback
 * the gateway refuses is no route, so the primary keeps its provider retries,
 * and the walk does not return the fallback's refusal in place of the
 * primary's answer.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createSelectorRouter } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const OPENAI = "image-openai";
/** The key both fixture providers send; the local server does not check it. */
const FIXTURE_KEY = "fixture-key";
const ANTHROPIC = "image-anthropic";
const A = "model-a";
const B = "model-b";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

function served(model: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${model}`,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `served by ${model}` } },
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
		headers: { "content-type": "text/event-stream" },
	});
}

/** A (OpenAI Responses) refuses every request with a 429; B (Anthropic Messages) serves. */
function setup() {
	mockSchedulerWaitWithClock();
	const requests: Record<string, number> = {};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests[body.model] = (requests[body.model] ?? 0) + 1;
			if (body.model === A) {
				return Response.json(
					{ error: { type: "rate_limit_error", message: "Rate limit reached for requests" } },
					{ status: 429, headers: { "retry-after": "2" } },
				);
			}
			return served(body.model);
		},
	});
	cleanups.push(() => server.stop(true));
	const kit = new LeanSessionKit("pi-stdio-image-", { keys: [OPENAI, ANTHROPIC] });
	cleanups.push(() => kit[Symbol.asyncDispose]());
	const spec = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const, "image" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4_096,
	});
	kit.modelRegistry.registerProvider(OPENAI, {
		api: "openai-responses",
		apiKey: FIXTURE_KEY,
		baseUrl: server.url.origin,
		models: [spec(A)],
	});
	kit.modelRegistry.registerProvider(ANTHROPIC, {
		api: "anthropic-messages",
		apiKey: FIXTURE_KEY,
		baseUrl: server.url.origin,
		models: [spec(B)],
	});
	const settings = Settings.isolated({
		"retry.maxRetries": 3,
		"retry.maxDelayMs": 310_000,
		"retry.fallbackChains": { [`${OPENAI}/${A}`]: [`${ANTHROPIC}/${B}`] },
	});
	const router = createSelectorRouter(kit.authStorage, settings, kit.modelRegistry);
	cleanups.push(() => router.close());
	return { requests, router };
}

function responsesBody(model: string, withImageFile: boolean) {
	return {
		model,
		stream: false,
		input: [
			{ type: "message", role: "user", content: "Look at the screenshot" },
			{ type: "function_call", call_id: "call_1", name: "screenshot", arguments: "{}" },
			{
				type: "function_call_output",
				call_id: "call_1",
				output: withImageFile ? [{ type: "input_image", file_id: "file-abc123" }] : "no image",
			},
		],
	};
}

function post(body: unknown): Request {
	return new Request("http://stdio/v1/responses", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("omp auth-gateway stdio on /v1/responses", () => {
	it("hands the primary's 429 to a fallback the gateway admits, after one request", async () => {
		const { requests, router } = setup();
		const response = await router.route(post(responsesBody(`${OPENAI}/${A}`, false)));
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${B}`);
		expect(requests[A]).toBe(1);
	});

	it("keeps the primary's retries and its 429 when the gateway refuses the fallback for an image file id", async () => {
		const { requests, router } = setup();
		const response = await router.route(post(responsesBody(`${OPENAI}/${A}`, true)));
		expect(response.status).toBe(429);
		expect(requests[A]).toBeGreaterThan(1);
		expect(requests[B] ?? 0).toBe(0);
	});

	// Only a refused fallback is passed over: the model the client named is
	// always sent, so the client gets the gateway's own refusal.
	it("returns the gateway's refusal of the selected model for an image file id", async () => {
		const { requests, router } = setup();
		const response = await router.route(post(responsesBody(`${ANTHROPIC}/${B}`, true)));
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("Responses-compatible");
		expect(requests[B] ?? 0).toBe(0);
	});
});
