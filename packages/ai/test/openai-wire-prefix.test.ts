import { describe, expect, test } from "bun:test";
import { OpenAIResponsesTransportSessions } from "@oh-my-pi/pi-ai/providers/openai-responses-session";
import {
	extendOpenAIWirePrefix,
	extractOpenAIWireCacheRoot,
	freezeOpenAIWirePrefix,
} from "@oh-my-pi/pi-ai/providers/openai-wire-prefix";

describe("OpenAIWirePrefix radix-tree invariants", () => {
	const baseBody = {
		model: "gpt-6-luna",
		instructions: "base system prompt",
		prompt_cache_key: "session-1",
		store: true,
		max_output_tokens: 4096,
		stream_options: { include_obfuscation: false },
		input: [{ role: "user", content: "hello" }],
	};

	test("extending a frozen prefix preserves root fields (including stream_options) and cache root without mutating parent", () => {
		const parent = freezeOpenAIWirePrefix(baseBody);
		const extendedBody = extendOpenAIWirePrefix(parent, [{ type: "compaction_trigger" }], {
			store: false,
			stream: true,
		});
		const child = freezeOpenAIWirePrefix(extendedBody);

		expect(extendedBody.instructions).toBe("base system prompt");
		expect(extendedBody.stream_options).toEqual({ include_obfuscation: false });
		expect(extendedBody.store).toBe(false);
		expect(extendedBody.input).toEqual([{ role: "user", content: "hello" }, { type: "compaction_trigger" }]);
		expect(parent.input).toEqual([{ role: "user", content: "hello" }]);
		expect(extractOpenAIWireCacheRoot(child.root)).toEqual(extractOpenAIWireCacheRoot(parent.root));
		expect(child.input.slice(0, parent.input.length)).toEqual([...parent.input]);
	});

	test("extractOpenAIWireCacheRoot excludes ephemeral dispatch keys without freezing body.input", () => {
		const mutableInput = [{ role: "user", content: "hello" }];
		const cacheRoot = extractOpenAIWireCacheRoot({ ...baseBody, input: mutableInput });
		expect(cacheRoot).toEqual({
			model: "gpt-6-luna",
			instructions: "base system prompt",
			prompt_cache_key: "session-1",
		});
		expect(Object.isFrozen(mutableInput)).toBe(false);
	});
});

describe("OpenAIResponsesTransportSessions cursor isolation", () => {
	test("fork cursor shares lineage state without evicting an idle main cursor socket and never resurrects released sessions", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				return srv.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 });
			},
			websocket: {
				message(socket) {
					socket.send(
						JSON.stringify({
							type: "response.completed",
							response: { id: "resp_1", status: "completed", output: [] },
						}),
					);
				},
			},
		});
		const pool = new OpenAIResponsesTransportSessions();
		const scope = { url: `${server.url.origin}/v1/responses`, modelId: "gpt-6-luna", sessionId: "sess-1" };
		const headers = { authorization: "Bearer k" };
		try {
			const main1 = pool.acquire({ scope, headers, connectTimeoutMs: 2000, role: "main" });
			await main1.session.connection.connect();
			main1.recordActiveTransport("websocket");
			// Complete one exchange so the socket is reusable, then release it so it sits IDLE in the pool.
			for await (const _ of main1.session.events(
				{ model: "gpt-6-luna", input: [{ role: "user", content: "hi" }] } as never,
				{ signal: new AbortController().signal, chain: false },
			)) {
				// consume
			}
			main1.release();
			expect(pool.getActiveTransport(scope)).toBe("websocket");

			// Acquire and release a fork cursor while main1's socket is idle: must not evict main1's socket.
			const fork = pool.acquire({ scope, headers, connectTimeoutMs: 2000, role: "fork" });
			expect(fork.session).not.toBe(main1.session);
			fork.release();

			// Re-acquiring main must reuse the exact same idle session instance.
			const main2 = pool.acquire({ scope, headers, connectTimeoutMs: 2000, role: "main" });
			expect(main2.session).toBe(main1.session);

			// Releasing the logical session clears lineage; late recordActiveTransport on an old lease must not resurrect it.
			pool.releaseSession("sess-1");
			expect(pool.getActiveTransport(scope)).toBeUndefined();
			main2.recordActiveTransport("websocket");
			expect(pool.getActiveTransport(scope)).toBeUndefined();
			main2.release();
		} finally {
			pool.close();
			await server.stop(true);
		}
	});
});
