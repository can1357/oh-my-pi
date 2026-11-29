import { afterEach, describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	type AnthropicClientOptions,
	AnthropicMessagesClient,
	type AnthropicRequestOptions,
} from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { MessageCreateParamsStreaming } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { nestedChain, nestedChainJson } from "./helpers/deep-nesting";

const params: MessageCreateParamsStreaming = {
	model: "claude-sonnet-4-5",
	messages: [{ role: "user", content: "hi" }],
	max_tokens: 64,
	stream: true,
};

function fixture(responses: Array<Response | Error>, options: AnthropicClientOptions = {}) {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push({ url: String(input), init });
		const response = responses[Math.min(calls.length - 1, responses.length - 1)];
		if (response instanceof Error) throw response;
		return responses.length > 1 || !response.body ? (response.clone() as Response) : response;
	};
	const client = new AnthropicMessagesClient({ apiKey: "sk-test", maxRetries: 0, fetch, ...options });
	return {
		client,
		calls,
		send: (request?: AnthropicRequestOptions) => client.messages.create(params, request).asResponse(),
	};
}

async function apiError(pending: Promise<Response>) {
	const error: unknown = await pending.catch((err: unknown) => err);
	if (!(error instanceof AIError.AnthropicApiError)) throw new Error("Expected AnthropicApiError", { cause: error });
	return error;
}

function rejected(status: number, body: Bun.BodyInit | null, headers?: ResponseInit["headers"]) {
	return new Response(body, { status, headers });
}

describe("AnthropicMessagesClient request and errors", () => {
	it.each([
		[400, "invalid_request_error", "The compiled grammar is too large.", undefined],
		[403, "permission_error", "OAuth is not allowed.", "oauth_not_allowed_for_organization"],
	] as const)("maps HTTP %i to a structured API error", async (status, type, message, code) => {
		const body = JSON.stringify({ type: "error", error: { type, message, details: code && { error_code: code } } });
		const { calls, send } = fixture([rejected(status, body, { "request-id": "req_bad" })], { maxRetries: 2 });
		const error = await apiError(send());
		expect(error).toMatchObject({ status, requestId: "req_bad" });
		expect(error.code).toBe(code ?? type);
		expect(error.message).toStartWith(`${status} `);
		expect(error.message).toContain(type);
		expect(error.message).toContain(message);
		expect(calls).toHaveLength(1);
	});

	it("does not invent a body for an empty HTTP error", async () => {
		const error = await apiError(fixture([rejected(500, null)]).send());
		expect(error.message).toBe("500 status code (no body)");
	});

	it("names the host and cause when the transport rejects", async () => {
		const cause = Object.assign(new TypeError("getaddrinfo ETIMEOUT api.anthropic.com"), { code: "ETIMEOUT" });
		const { calls, send } = fixture([cause]);
		const error: unknown = await send().catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.AnthropicConnectionError);
		expect(error).toMatchObject({
			cause,
			message: expect.stringContaining("couldn't reach api.anthropic.com (getaddrinfo ETIMEOUT)"),
		});
		expect(calls).toHaveLength(1);
	});

	it("sends the beta URL and JSON with auth, ignoring overrides of the POST and internal signal", async () => {
		const { calls, client } = fixture([new Response()], {
			authToken: "oauth-token",
			defaultHeaders: { "Anthropic-Version": "2023-06-01" },
			fetchOptions: { method: "GET", signal: AbortSignal.abort() },
		});
		await client.beta.messages.create(params).asResponse();
		const { url, init } = calls[0];
		expect(url).toBe("https://api.anthropic.com/v1/messages?beta=true");
		expect(init?.method).toBe("POST");
		expect(init?.signal?.aborted).toBe(false);
		expect(init?.headers).toMatchObject({ Authorization: "Bearer oauth-token", "Anthropic-Version": "2023-06-01" });
		expect(JSON.parse(String(init?.body))).toEqual(params);
	});

	it("preserves explicit auth headers on the standard URL regardless of casing", async () => {
		const { calls, send } = fixture([new Response()], {
			authToken: "wrong-token",
			defaultHeaders: { "X-Api-Key": "sk-right", authorization: "Bearer right-token" },
		});
		await send();
		const headers = calls[0].init?.headers;
		expect(calls[0].url).toBe("https://api.anthropic.com/v1/messages");
		expect(headers).toMatchObject({ "X-Api-Key": "sk-right", authorization: "Bearer right-token" });
		expect(headers).not.toHaveProperty("Authorization");
	});

	it("sends a conversation whose tool input nests past JSON.stringify's reach", async () => {
		const { calls, client } = fixture([new Response("{}", { status: 200 })]);
		const toolUse = { type: "tool_use", id: "toolu_1", name: "read", input: nestedChain() } as const;

		await client.messages
			.create({ ...params, messages: [...params.messages, { role: "assistant", content: [toolUse] }] })
			.asResponse();

		expect(String(calls[0].init?.body)).toBe(
			`{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"read","input":${nestedChainJson()}}]}],"max_tokens":64,"stream":true}`,
		);
	});

	// A proxy's `has` trap is the caller's code, which `JSON.stringify` never calls: a depth check that asked it for a
	// `toJSON` before the body was written threw, and the request was not sent.
	it("sends a tool input held in a proxy whose has trap throws", async () => {
		const { calls, client } = fixture([new Response("{}", { status: 200 })]);
		const input = new Proxy(
			{ path: "a.ts" },
			{
				has() {
					throw new Error("has trap called");
				},
			},
		);
		const toolUse = { type: "tool_use", id: "toolu_1", name: "read", input } as const;

		await client.messages
			.create({ ...params, messages: [...params.messages, { role: "assistant", content: [toolUse] }] })
			.asResponse();

		expect(String(calls[0].init?.body)).toBe(
			'{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"read","input":{"path":"a.ts"}}]}],"max_tokens":64,"stream":true}',
		);
	});

	it("reports a connection timeout if fetch never returns headers", async () => {
		const { send } = fixture([], {
			fetch: (_input, init) => {
				const { promise, reject } = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				return promise;
			},
		});
		const error: unknown = await send({ timeout: 5 }).catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.AnthropicConnectionTimeoutError);
		expect(error).toMatchObject({ message: expect.stringMatching(/timed out/i) });
	});

	it("maps a caller abort during fetch to AbortError without retrying", async () => {
		const controller = new AbortController();
		let attempts = 0;
		const { send } = fixture([], {
			maxRetries: 5,
			fetch: async () => {
				attempts++;
				controller.abort();
				throw new Error("network down");
			},
		});
		await expect(send({ signal: controller.signal })).rejects.toThrow("Request was aborted.");
		expect(attempts).toBe(1);
	});
});

describe("AnthropicMessagesClient retries", () => {
	it.each([undefined, -1])("retries a 429 with retry-after-ms and cap %s", async maxRetryDelayMs => {
		const { calls, send } = fixture([rejected(429, "overloaded", { "retry-after-ms": "1" }), new Response()], {
			maxRetries: 2,
		});
		expect((await send({ maxRetryDelayMs })).status).toBe(200);
		expect(calls).toHaveLength(2);
	});

	it.each([
		[{ "x-should-retry": "false" }, 1],
		[{ "retry-after-ms": "1" }, 3],
	] as const)("obeys retry headers and stops within the budget: %j", async (headers, attempts) => {
		const { calls, send } = fixture([rejected(503, "first", headers), rejected(503, "last", headers)], {
			maxRetries: 2,
		});
		const error = await apiError(send());
		expect(error.status).toBe(503);
		expect(error.message).toBe(attempts === 1 ? "503 first" : "503 last");
		expect(calls).toHaveLength(attempts);
	});

	it.each([undefined, 60_000])(
		"preserves the original error when retry-after exceeds cap %s",
		async maxRetryDelayMs => {
			const { calls, send } = fixture(
				[rejected(429, "overloaded", { "retry-after": "120", "request-id": "req_cap" })],
				{ maxRetries: 5 },
			);
			const error = await apiError(send({ maxRetryDelayMs }));
			expect(error).toMatchObject({ status: 429, message: "429 overloaded" });
			expect(error.headers.get("request-id")).toBe("req_cap");
			expect(calls).toHaveLength(1);
		},
	);
});

const encode = (text: string) => new TextEncoder().encode(text);
const bodyLimit = 64 * 1024;
const truncated = "\n[Response body truncated after 64 KiB]";

function streamedError(
	chunks: Uint8Array[],
	end: "close" | "reject" | "stall" | Uint8Array,
	status = 500,
	headers?: ResponseInit["headers"],
) {
	const reading = Promise.withResolvers<void>();
	const stalled = Promise.withResolvers<void>();
	const state = { cancelled: false, pulls: 0 };
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			if (end === "close") controller.close();
		},
		pull(controller) {
			state.pulls++;
			reading.resolve();
			if (end === "reject") controller.error(new Error("socket closed"));
			if (end === "stall") return stalled.promise;
			if (end instanceof Uint8Array) controller.enqueue(end);
		},
		cancel() {
			state.cancelled = true;
			stalled.resolve();
		},
	});
	return { ...fixture([rejected(status, body, headers)]), body, state, reading: reading.promise };
}

describe("Anthropic error-body reader", () => {
	afterEach(() => AIError.__anthropicApiErrorForTesting.setBodyReadTimeoutMs(undefined));

	it("cancels and unlocks a blocked reader after caller abort", async () => {
		const controller = new AbortController();
		const { send, body, state, reading } = streamedError([encode("overloaded")], "stall", 429);
		const pending = send({ signal: controller.signal });
		await reading;
		controller.abort();
		const error: unknown = await pending.catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.AbortError);
		expect(error).toMatchObject({ message: "Request was aborted." });
		expect(state.cancelled).toBe(true);
		expect(body.locked).toBe(false);
	});

	it("retains complete partial error details when a read rejects", async () => {
		const { send, body, state } = streamedError([encode("partial detail")], "reject", 502, {
			"request-id": "req_read",
		});
		const error = await apiError(send());
		expect(error).toMatchObject({ status: 502, message: "502 partial detail" });
		expect(error.headers.get("request-id")).toBe("req_read");
		expect(state.pulls).toBe(1);
		expect(body.locked).toBe(false);
	});

	it.each([
		["close", "partial �", false],
		["reject", "partial ", false],
		["stall", "partial ", true],
	] as const)("only flushes incomplete UTF-8 on clean EOF, not %s", async (end, expected, cancelled) => {
		AIError.__anthropicApiErrorForTesting.setBodyReadTimeoutMs(5);
		const { send, body, state } = streamedError([new Uint8Array([...encode("partial "), 0xe2, 0x82])], end);
		const error = await apiError(send());
		expect(error.message).toBe(`500 ${expected.trimEnd()}`);
		expect(state.cancelled).toBe(cancelled);
		expect(body.locked).toBe(false);
	});

	it.each([
		["exact limit", [new Uint8Array(bodyLimit).fill(120)], "close", bodyLimit, false],
		["one byte over", [new Uint8Array(bodyLimit).fill(120), new Uint8Array([120])], "stall", bodyLimit, true],
		["continuously ready", [], new Uint8Array(1024).fill(120), bodyLimit, true],
		[
			"split UTF-8",
			[new Uint8Array([...new Uint8Array(bodyLimit - 1).fill(120), 0xe2, 0x82, 0xac])],
			"stall",
			bodyLimit - 1,
			true,
		],
	] as const)("enforces the byte limit at %s", async (_, chunks, end, bytes, cancelled) => {
		const { send, body, state } = streamedError([...chunks], end, 400);
		const started = performance.now();
		const error = await apiError(send());
		expect(error.message).toBe(`400 ${"x".repeat(bytes)}${cancelled ? truncated : ""}`);
		expect(state.cancelled).toBe(cancelled);
		expect(body.locked).toBe(false);
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it.each([
		["empty chunks", new Uint8Array(), 5],
		["immediate deadline", new Uint8Array([120]), 0],
	] as const)("bounds continuously ready bodies with %s", async (_, chunk, deadline) => {
		AIError.__anthropicApiErrorForTesting.setBodyReadTimeoutMs(deadline);
		const { send, body, state } = streamedError([], chunk);
		const started = performance.now();
		const error = await apiError(send());
		expect(error.message).toBe("500 status code (no body)");
		expect(state.pulls).toBeGreaterThan(0);
		expect(state.pulls).toBeLessThan(100_000);
		expect(state.cancelled).toBe(true);
		expect(body.locked).toBe(false);
		expect(performance.now() - started).toBeLessThan(1000);
	});
});
