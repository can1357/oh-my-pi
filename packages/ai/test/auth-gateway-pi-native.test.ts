import { describe, expect, it, vi } from "bun:test";
import { noStoreErrorResponse } from "@oh-my-pi/pi-ai/auth-gateway/http";
import { TUNNEL_MIN_BUN_VERSION } from "@oh-my-pi/pi-ai/providers/delta-tunnel-frame";
import { encodeStream, parseRequest } from "@oh-my-pi/pi-ai/providers/pi-native-server";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getAppName } from "@oh-my-pi/pi-utils";
import {
	assistant,
	eventsFor,
	GW_TOKEN,
	rawStream,
	readSse,
	startGateway,
	startMockGateway,
	usage,
} from "./helpers/tai7";

const context: Context = {
	systemPrompt: ["you are helpful"],
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
};
const parseOptions = (options: object) => parseRequest({ modelId: "x", context, options }).options;

/** Wire payloads of an encoded stream; `[DONE]` stays a string. */
async function wire(stream: AssistantMessageEventStream): Promise<unknown[]> {
	return (await readSse(encodeStream(stream))).map(frame => (frame.raw === "[DONE]" ? "[DONE]" : frame.data));
}
const replay = (events: AssistantMessageEvent[], final: AssistantMessage) =>
	rawStream(
		(async function* () {
			yield* events;
		})(),
		final,
	);

describe("pi-native parseRequest", () => {
	it.each([
		{
			name: "modelId + context",
			body: { modelId: "claude-sonnet-4-5", stream: false },
			id: "claude-sonnet-4-5",
			stream: false,
		},
		{
			name: "model.id (streamProxy compat)",
			body: { model: { id: "claude-opus-4-1", provider: "anthropic" } },
			id: "claude-opus-4-1",
			stream: true,
		},
		{ name: "a top-level string model", body: { model: "gpt-5" }, id: "gpt-5", stream: true },
	])("takes the id from $name, defaulting stream to true", ({ body, id, stream }) => {
		const parsed = parseRequest({ context, ...body });
		expect(parsed).toMatchObject({ modelId: id, stream });
		expect(parsed.context).toEqual(context);
	});

	it("drops server-controlled and unknown option keys", () => {
		expect(
			parseOptions({
				temperature: 0.2,
				cachedContent: "cachedContents/caller-owned-corpus",
				apiKey: "should-be-stripped",
				signal: {},
				fetch: () => {},
				onPayload: () => {},
				onResponse: () => {},
				onSseEvent: () => {},
				execHandlers: {},
				providerSessionState: new Map(),
				notARealField: "ignored",
			}),
		).toEqual({ temperature: 0.2, cachedContent: "cachedContents/caller-owned-corpus" });
	});

	it("preserves the client-settable stream options", () => {
		const options: SimpleStreamOptions = {
			reasoning: Effort.High,
			// The remote cook pass disables the server-side guard.
			loopGuard: { enabled: false },
			// A passive Google advisor accepts silence server-side.
			acceptEmptyResponse: true,
			// A stripped retry leaves other models' reasoning out server-side.
			omitDemotedReasoning: true,
			headers: { "x-foo": "bar" },
			metadata: { user_id: "u" },
			sessionId: "explicit-session",
			thinkingBudgets: { high: 8192 },
			hideThinkingSummary: true,
			stopSequences: ["\n\n"],
			toolChoice: "required",
			serviceTier: "priority",
			cacheRetention: "long",
			guardrailIdentifier: "arn:aws:bedrock:eu-west-1:123456789012:guardrail/example",
			guardrailVersion: "7",
			guardrailTrace: "enabled_full",
			requestMetadata: { team: "growth" },
		};
		expect(parseOptions(options)).toEqual(options);
	});

	it.each([
		{ body: { context }, error: /modelId/ },
		{ body: { modelId: "x" }, error: /context/ },
		{ body: { modelId: "x", context: { systemPrompt: [] } }, error: /messages/ },
		{ body: { modelId: "x", context: { systemPrompt: "not array", messages: [] } }, error: /systemPrompt/ },
		{ body: { modelId: "x", context: { messages: [], tools: "not array" } }, error: /tools/ },
		{ body: null, error: undefined },
		{ body: "hello", error: undefined },
		{ body: [], error: undefined },
	])("rejects malformed body %#", ({ body, error }) => {
		expect(() => parseRequest(body)).toThrow(error);
	});

	it("skips null and undefined option values", () => {
		expect(parseOptions({ temperature: null, topP: undefined, maxTokens: 100 })).toEqual({ maxTokens: 100 });
	});
});

describe("pi-native gateway route", () => {
	it.each([
		{ name: "statefulResponses false", options: { promptCacheKey: "bench-cache-pair", statefulResponses: false } },
		// Dropping the flag would silently re-enable thinking on a gateway-routed side turn.
		{ name: "a forced reasoning-off", options: { reasoning: Effort.Medium, forceReasoningOff: true } },
	])("delivers $name to the provider stream", async ({ options }) => {
		await using gw = await startMockGateway({
			provider: "openrouter",
			id: "pi-native",
			responses: [{ content: ["ok"] }],
		});
		const response = await gw.post("/v1/pi/stream", { modelId: "pi-native", context, options, stream: false });
		expect(response.status).toBe(200);
		await response.json();
		expect(gw.mock.calls).toHaveLength(1);
		expect(gw.mock.calls[0]?.options).toMatchObject(options);
	});

	it("serves model facts without the gateway's routing or account state", async () => {
		const served = buildModel({
			id: "gpt-gateway-only",
			name: "Gateway Only",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 500_000,
			maxContextWindow: 922_000,
			maxTokens: 128_000,
			headers: { "chatgpt-account-id": "acct-1" },
			accountAccess: { "acct-1": {} },
		});
		await using gw = await startGateway({ models: [served], listModels: () => [served] });
		expect((await fetch(`${gw.url}/v1/pi/models`)).status).toBe(401);
		const response = await gw.get("/v1/pi/models");
		expect(response.status).toBe(200);
		const { models } = (await response.json()) as { models: Array<Record<string, unknown>> };
		expect(models).toHaveLength(1);
		expect(models[0]).toMatchObject({
			id: "gpt-gateway-only",
			provider: "openai-codex",
			contextWindow: 500_000,
			maxContextWindow: 922_000,
			thinking: { efforts: served.thinking?.efforts },
		});
		for (const key of ["baseUrl", "headers", "accountAccess"]) expect(models[0]).not.toHaveProperty(key);
	});

	it("limits upstream OpenAI requests on persistent 429", async () => {
		const model = buildModel({
			id: "memory-429",
			name: "Memory 429",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.test/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_000,
			maxTokens: 4096,
		});
		await using gw = await startGateway({
			keys: { openai: "test-key" },
			models: [model],
			upstream: () =>
				Response.json(
					{ error: { message: "rate limited", type: "rate_limit_error" } },
					{ status: 429, headers: { "retry-after": "0" } },
				),
		});
		const response = await gw.post("/v1/pi/stream", {
			modelId: "openai/memory-429",
			context,
			options: { maxHttpAttempts: 3 },
			stream: false,
		});
		expect(response.ok).toBe(false);
		expect(gw.calls).toHaveLength(3);
	});

	// `tunnelFetch` stays on HTTP on Bun older than TUNNEL_MIN_BUN_VERSION (package engines still permit 1.4.4).
	const itTunnel = it.skipIf(Bun.semver.order(Bun.version, TUNNEL_MIN_BUN_VERSION) < 0);
	itTunnel("streams pi-native turns through the gateway's delta tunnel under the client's attribution", async () => {
		await using gw = await startMockGateway({ provider: "openrouter", id: "pi-native-tunnel" });
		const recorded: Array<{ client?: { app?: string } }> = [];
		vi.spyOn(gw.storage.usage, "observe").mockImplementation(entry => {
			recorded.push(entry);
		});
		const model = buildModel({
			id: "pi-native-tunnel",
			name: "pi-native tunnel",
			api: "openai-completions",
			provider: "gateway",
			baseUrl: gw.url,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1_024,
			transport: "pi-native",
		});
		let httpPosts = 0;
		const http: FetchImpl = (input, init) => {
			httpPosts++;
			return fetch(input, init);
		};
		const messages: Context["messages"] = [{ role: "user", content: "hi", timestamp: 0 }];
		try {
			for (const text of ["one", "two"]) {
				gw.mock.push({ content: [text], usage: { input: 10, output: 2 } });
				const reply = await streamSimple(
					model,
					{ messages },
					{ apiKey: GW_TOKEN, sessionId: "pi-native-tunnel", deltaTunnel: true, fetch: http },
				).result();
				expect(reply.content).toEqual([{ type: "text", text }]);
				messages.push(reply, { role: "user", content: "again", timestamp: 0 });
			}
			expect(httpPosts).toBe(0);
			expect(gw.mock.calls.map(call => call.context.messages.length)).toEqual([1, 3]);
			// The x-omp-* identity rode the upgrade: without it the gateway books the turns to itself.
			expect(recorded.map(entry => entry.client?.app)).toEqual([getAppName(), getAppName()]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("records observed usage under the caller's x-omp-* identity, host-fallback when absent", async () => {
		await using gw = await startMockGateway({ provider: "openrouter", id: "pi-native-usage" });
		const recorded: Array<{ client?: { installId: string; app?: string } }> = [];
		vi.spyOn(gw.storage.usage, "observe").mockImplementation(entry => {
			recorded.push(entry);
		});
		const turn = async (turnUsage: object | undefined, headers?: Record<string, string>) => {
			gw.mock.push({ content: ["ok"], usage: turnUsage });
			const response = await gw.post(
				"/v1/pi/stream",
				{ modelId: "pi-native-usage", context, stream: false },
				headers,
			);
			expect(response.status).toBe(200);
			await response.json();
		};
		const turnUsage = { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, cost: { total: 0.75 } };
		try {
			await turn(turnUsage, {
				"x-omp-install-id": "robomp-install",
				"x-omp-hostname": "robomp-box",
				"x-omp-app": "robomp",
			});
			expect(recorded).toMatchObject([
				{
					provider: "openrouter",
					model: "pi-native-usage",
					usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 2 },
					costUsd: 0.75,
					client: { installId: "robomp-install", hostname: "robomp-box", app: "robomp" },
				},
			]);
			// No identity headers: the gateway host's own install id under the `gateway` app label.
			await turn(turnUsage);
			expect(recorded[1]?.client?.app).toBe("gateway");
			expect(recorded[1]?.client?.installId.length).toBeGreaterThan(0);
			// Zero-usage turns (pre-flight failures) never record.
			await turn(undefined);
			expect(recorded).toHaveLength(2);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("pi-native encodeStream", () => {
	it("ships every AssistantMessageEvent verbatim, terminated by [DONE]", async () => {
		// The client feeds parsed events straight into its own event stream, so
		// the wire IS the canonical event type: no partial-stripping or re-shaping.
		const events = eventsFor(
			assistant([{ type: "text", text: "hi" }], { usage: usage({ input: 4, output: 2, totalTokens: 6 }) }),
		);
		expect(await wire(replay(events, assistant()))).toEqual([...JSON.parse(JSON.stringify(events)), "[DONE]"]);
	});

	it.each([
		{ type: "done", reason: "stop", message: assistant() },
		{
			type: "error",
			reason: "error",
			error: assistant([], { stopReason: "error", errorMessage: "upstream blew up" }),
		},
	] satisfies AssistantMessageEvent[])(
		"ends the stream after a terminal `$type` event with one [DONE]",
		async terminal => {
			// A trailing event must not reach the wire, so the client iterator resolves cleanly.
			const ghost: AssistantMessageEvent = {
				type: "text_delta",
				contentIndex: 0,
				delta: "ghost",
				partial: assistant(),
			};
			expect(await wire(replay([terminal, ghost], assistant()))).toEqual([
				JSON.parse(JSON.stringify(terminal)),
				"[DONE]",
			]);
		},
	);

	it("emits a synthetic error envelope when the source iterator throws", async () => {
		// A network drop after streamSimple returned must not hang the client.
		const broken = (async function* () {
			yield { type: "start", partial: assistant() } satisfies AssistantMessageEvent;
			throw new Error("connection reset");
		})();
		expect(await wire(rawStream(broken, assistant()))).toMatchObject([
			{ type: "start" },
			{ type: "error", reason: "error", errorMessage: "connection reset" },
			"[DONE]",
		]);
	});

	it("puts a keepalive on the wire before a silent source yields its first event", async () => {
		// Bun fetch and proxies cut silent responses at ~300 s (issue #17363).
		const { promise: firstEvent, resolve: releaseFirstEvent } = Promise.withResolvers<void>();
		const final = assistant();
		const silent = (async function* () {
			await firstEvent;
			yield { type: "done", reason: "stop", message: final } satisfies AssistantMessageEvent;
		})();
		const reader = encodeStream(rawStream(silent, final)).getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe(": keepalive\n\n");

		releaseFirstEvent();
		let rest = "";
		for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
			rest += new TextDecoder().decode(chunk.value);
		}
		expect(rest).toBe(
			`data: ${JSON.stringify({ type: "done", reason: "stop", message: final })}\n\ndata: [DONE]\n\n`,
		);
	});

	describe("with a reader slower than the provider", () => {
		const reply = () => {
			const block = { type: "text" as const, text: "" };
			const partial = assistant([block]);
			const events = new AssistantMessageEventStream();
			const say = (delta: string) => {
				block.text += delta;
				events.push({ type: "text_delta", contentIndex: 0, delta, partial });
			};
			return { partial, events, say };
		};

		it("sends the deltas that waited as one frame instead of a full snapshot each", async () => {
			const { partial, events, say } = reply();
			events.push({ type: "text_start", contentIndex: 0, partial });
			for (let i = 0; i < 200; i++) say(`${i},`);
			const text = Array.from({ length: 200 }, (_, i) => `${i},`).join("");
			events.push({ type: "text_end", contentIndex: 0, content: text, partial });
			events.push({ type: "done", reason: "stop", message: partial });

			expect(await wire(events)).toMatchObject([
				{ type: "text_start" },
				{ type: "text_delta", contentIndex: 0, delta: text, partial: { content: [{ text }] } },
				{ type: "text_end", content: text },
				{ type: "done" },
				"[DONE]",
			]);
		});

		it("never merges deltas across blocks or event types, and keeps their order", async () => {
			const { partial, events } = reply();
			const push = (type: "text_delta" | "thinking_delta" | "toolcall_delta", contentIndex: number, delta: string) =>
				events.push({ type, contentIndex, delta, partial });
			push("thinking_delta", 0, "a");
			push("thinking_delta", 0, "b");
			push("text_delta", 0, "c");
			push("text_delta", 1, "d");
			push("text_delta", 1, "e");
			push("toolcall_delta", 2, "{");
			push("toolcall_delta", 2, "}");
			push("toolcall_delta", 3, "[]");
			events.push({ type: "done", reason: "stop", message: partial });

			expect(await wire(events)).toMatchObject([
				{ type: "thinking_delta", contentIndex: 0, delta: "ab" },
				{ type: "text_delta", contentIndex: 0, delta: "c" },
				{ type: "text_delta", contentIndex: 1, delta: "de" },
				{ type: "toolcall_delta", contentIndex: 2, delta: "{}" },
				{ type: "toolcall_delta", contentIndex: 3, delta: "[]" },
				{ type: "done" },
				"[DONE]",
			]);
		});

		it("delivers waiting text before the error envelope when the provider fails", async () => {
			const { events, say } = reply();
			say("so ");
			say("far");
			events.fail(new Error("connection reset"));
			expect(await wire(events)).toMatchObject([
				{ type: "text_delta", delta: "so far" },
				{ type: "error", errorMessage: "connection reset" },
				"[DONE]",
			]);
		});

		it("cancels upstream and closes the source while the reader is stalled", async () => {
			const { promise: closed, resolve: markClosed } = Promise.withResolvers<string>();
			const source = (async function* () {
				try {
					for (;;) {
						yield { type: "text_delta", contentIndex: 0, delta: "x", partial: assistant() } as const;
					}
				} finally {
					markClosed("closed");
				}
			})();
			const reasons: unknown[] = [];
			const reader = encodeStream(rawStream(source, assistant()), undefined, undefined, {
				onCancel: reason => reasons.push(reason),
			}).getReader();
			await reader.read();
			await reader.read();
			await reader.cancel("client gone");
			expect(reasons).toEqual(["client gone"]);
			expect(await closed).toBe("closed");
		});

		it("keeps a silent connection alive without queueing keepalives nobody reads", async () => {
			vi.useFakeTimers();
			try {
				const { partial, events } = reply();
				const reader = encodeStream(events).getReader();
				const read = async () => new TextDecoder().decode((await reader.read()).value);
				// Unread: the opening keepalive is still waiting, so no more join it.
				vi.advanceTimersByTime(60_000);
				expect(await read()).toBe(": keepalive\n\n");
				const next = read();
				vi.advanceTimersByTime(15_000);
				expect(await next).toBe(": keepalive\n\n");
				events.push({ type: "done", reason: "stop", message: partial });
				expect(await read()).toStartWith('data: {"type":"done"');
			} finally {
				vi.useRealTimers();
			}
		});
	});

	it("error envelope emits { error: { type, message } } with the given status", async () => {
		const res = noStoreErrorResponse(401, "authentication_error", "no credential");
		expect(res.status).toBe(401);
		expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
		expect(await res.json()).toEqual({ error: { type: "authentication_error", message: "no credential" } });
	});
});
