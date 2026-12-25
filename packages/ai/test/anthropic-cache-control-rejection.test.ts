/**
 * Regression: an Anthropic-compatible endpoint without prompt caching rejects
 * `cache_control` with a 400. The provider must replay without breakpoints and
 * remember the rejection per session, scoped to model + endpoint (or to the
 * injected client when it publishes no endpoint).
 *
 * A refusal of `ttl`/`scope` on the field sends the same 400, so recovery is a
 * ladder keyed on what the failing request asked for, not on its wording:
 *   1. Request carried `ttl`/`scope` → replay with breakpoints intact, options
 *      and their betas removed; success latches the narrow flag (5m caching).
 *   2. Refused again, or no options → replay without breakpoints; success
 *      latches `cacheControlUnsupported`.
 * Both latches are written on success, so an unrelated 400 costs one request.
 */
import { describe, expect, it } from "bun:test";
import { isCacheControlUnsupported } from "@oh-my-pi/pi-ai/error";
import { resetAccountScopedProviderSessionState } from "@oh-my-pi/pi-ai/provider-session-state";
import {
	buildAnthropicClientOptions,
	clearAnthropicFastModeFallback,
	type AnthropicOptions,
	streamAnthropic,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessagesClient, type AnthropicMessagesClientLike } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { CacheControlEphemeral, MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { AssistantMessage, Context, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";

const EXT_TTL = "extended-cache-ttl-2025-04-11";
const SCOPE = "prompt-caching-scope-2026-01-05";
/** Added by `compat.supportsPerMessageEffort`; forces a per-request override. */
const PER_MESSAGE_EFFORT = "mid-conversation-output-config-2026-07-01";
const CUSTOM = "custom-proxy-beta-2026-01-01";
const OTHER_CUSTOM = "custom-proxy-extra-2026-02-02";
const CLIENT_DEFAULT = "custom-client-default-2026-03-03";

const MODEL: Model<"anthropic-messages"> = buildModel({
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
	systemPrompt: ["You are a precise assistant.", "Follow the house style guide."],
	messages: [{ role: "user", content: "Say hi", timestamp: 1 }],
	tools: [
		{
			name: "lookup",
			description: "Lookup a value",
			parameters: { type: "object", properties: {}, additionalProperties: false },
		},
	],
};

/**
 * Three wordings for the same outcome; none says whether the field or the option
 * was refused, so all must reach the ladder and be settled by replaying.
 */
const FIELD_REFUSAL = "messages.0.content.0.cache_control: Extra inputs are not permitted";
const PATH_OPTION_REFUSAL = `messages.0.content.0.cache_control.ttl: unsupported value "1h"`;
const PROSE_OPTION_REFUSAL = "unsupported ttl in cache_control";

function reject400(message: string = FIELD_REFUSAL): Response {
	return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), {
		status: 400,
		headers: { "Content-Type": "application/json" },
	});
}

function successResponse(): Response {
	const events: Array<Record<string, unknown>> = [
		{ type: "message_start", message: { id: "msg_ok", usage: { input_tokens: 10, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const body = `${events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

interface Capture {
	bodies: MessageCreateParams[];
	betaHeaders: string[];
}

const newCapture = (): Capture => ({ bodies: [], betaHeaders: [] });
const newStates = () => new Map<string, ProviderSessionState>();

/** Records each request's body and beta header, then answers via `respond`. */
function capturingFetch(capture: Capture, respond: (body: MessageCreateParams) => Response): FetchImpl {
	return async (input, init) => {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
		capture.bodies.push(body);
		capture.betaHeaders.push(headers.get("anthropic-beta") ?? "");
		return respond(body);
	};
}

/** Answers request N with the Nth scripted outcome. */
function scriptedFetch(capture: Capture, modes: Array<"reject" | "ok">): FetchImpl {
	return capturingFetch(capture, () => {
		const mode = modes[capture.bodies.length - 1];
		if (mode === undefined) throw new Error(`unexpected request #${capture.bodies.length}`);
		return mode === "reject" ? reject400() : successResponse();
	});
}

/** Implements caching but refuses `ttl`/`scope`, answering with the field-shaped 400. */
const optionRejectingFetch = (capture: Capture, message?: string) =>
	capturingFetch(capture, body =>
		collectCacheControls(body).some(cc => cc.ttl !== undefined || cc.scope !== undefined)
			? reject400(message)
			: successResponse(),
	);

/**
 * Refuses any body with a breakpoint; then fails `failBreakpointFree`
 * breakpoint-free requests for an unrelated reason.
 */
function breakpointRejectingFetch(capture: Capture, failBreakpointFree = 0): FetchImpl {
	let failuresLeft = failBreakpointFree;
	return capturingFetch(capture, body => {
		if (countBreakpoints(body) > 0) return reject400();
		if (failuresLeft-- > 0) return reject400("max_tokens: must be greater than 0");
		return successResponse();
	});
}

/** Refuses `speed` like Anthropic does without the entitlement; optionally breakpoints too. */
const fastModeRejectingFetch = (capture: Capture, alsoRejectBreakpoints = false) =>
	capturingFetch(capture, body => {
		if (body.speed !== undefined) return reject400(`'${MODEL.id}' does not support the \`speed\` parameter.`);
		if (alsoRejectBreakpoints && countBreakpoints(body) > 0) return reject400();
		return successResponse();
	});

function turn(options: AnthropicOptions, model: Model<"anthropic-messages"> = MODEL): Promise<AssistantMessage> {
	return streamAnthropic(model, CONTEXT, options).result();
}

/** `short` retention: breakpoints carry no `ttl`/`scope`, so only the field rung applies. */
const shortTurn = (fetch: FetchImpl, states: Map<string, ProviderSessionState>, model = MODEL) =>
	turn({ apiKey: "sk-ant-api-test", cacheRetention: "short", providerSessionState: states, fetch }, model);

/** `long` retention: the API-key path that puts `ttl` on breakpoints and the ext-ttl beta on the header. */
const longTurn = (fetch: FetchImpl, states: Map<string, ProviderSessionState>) =>
	turn({ apiKey: "sk-ant-api-test", cacheRetention: "long", providerSessionState: states, fetch });

const clientTurn = (client: AnthropicMessagesClientLike, states?: Map<string, ProviderSessionState>) =>
	turn({ client, providerSessionState: states });

const priorityTurn = (client: AnthropicMessagesClientLike, states: Map<string, ProviderSessionState>) =>
	turn({ client, serviceTier: "priority", providerSessionState: states });

function transportAt(baseURL: string, fetch: FetchImpl, defaultHeaders?: Record<string, string>) {
	return new AnthropicMessagesClient({ apiKey: "sk-ant-api-test", baseURL, fetch, defaultHeaders });
}

/** Real transport, unknowable routing: publishes no `baseURL`, like a caller-owned proxy wrapper. */
function opaqueClient(baseURL: string, fetch: FetchImpl): AnthropicMessagesClientLike {
	return { messages: transportAt(baseURL, fetch).messages };
}

function collectCacheControls(body: MessageCreateParams): CacheControlEphemeral[] {
	// `type` keeps this structurally compatible with blocks that declare no `cache_control`.
	const holders: Array<{ type?: string; cache_control?: CacheControlEphemeral | null }> = [];
	for (const block of body.system ?? []) if (typeof block !== "string") holders.push(block);
	for (const tool of body.tools ?? []) holders.push(tool);
	for (const message of body.messages ?? []) if (Array.isArray(message.content)) holders.push(...message.content);
	return holders.flatMap(holder => (holder.cache_control != null ? [holder.cache_control] : []));
}

const countBreakpoints = (body: MessageCreateParams) => collectCacheControls(body).length;
/** Breakpoint counts per request, for asserting a whole sequence at once. */
const breakpointCounts = (capture: Capture) => capture.bodies.map(body => (countBreakpoints(body) > 0 ? "bp" : "none"));

/** Distinct `ttl`s, with an omitted `ttl` spelled `"default"` so `[]` never equals `[undefined]`. */
function breakpointTtls(body: MessageCreateParams): string[] {
	return [...new Set(collectCacheControls(body).map(cc => cc.ttl ?? "default"))];
}

withOfficialAnthropicEndpoint();

describe("Anthropic cache_control rejection fallback", () => {
	it("replays once without breakpoints and omits them on later turns of the session", async () => {
		const capture = newCapture();
		const states = newStates();
		const fetch = scriptedFetch(capture, ["reject", "ok", "ok"]);

		const message = await shortTurn(fetch, states);
		const second = await shortTurn(fetch, states);

		expect(message.stopReason).toBe("stop");
		expect(message.errorMessage).toBeUndefined();
		// No `ttl`/`scope` requested, so no retention rung is spent.
		expect(breakpointTtls(capture.bodies[0])).toEqual(["default"]);
		expect(breakpointCounts(capture)).toEqual(["bp", "none", "none"]);
		expect(second.stopReason).toBe("stop");
		expect(message.disabledFeatures).toContain("prompt-cache");
		expect(message.disabledFeatures).not.toContain("prompt-cache-retention");
	});

	it.each([
		["a field-shaped refusal", FIELD_REFUSAL],
		["a path-shaped refusal naming the option", PATH_OPTION_REFUSAL],
		["a prose refusal naming the option first", PROSE_OPTION_REFUSAL],
	])("keeps 5m caching when an endpoint refusing only the options answers with %s", async (_shape, message) => {
		const capture = newCapture();
		const states = newStates();
		const fetch = optionRejectingFetch(capture, message);

		const first = await longTurn(fetch, states);
		const second = await longTurn(fetch, states);

		expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
		// 1h refused, same breakpoints without `ttl` accepted, next turn pays nothing.
		expect(capture.bodies).toHaveLength(3);
		expect(breakpointTtls(capture.bodies[0])).toEqual(["1h"]);
		for (const body of capture.bodies.slice(1)) {
			expect(countBreakpoints(body)).toBe(countBreakpoints(capture.bodies[0]));
			expect(breakpointTtls(body)).toEqual(["default"]);
		}
		expect(capture.betaHeaders[1]).not.toContain(EXT_TTL);
		expect(first.disabledFeatures).toContain("prompt-cache-retention");
		expect(first.disabledFeatures).not.toContain("prompt-cache");
		expect(second.disabledFeatures).toContain("prompt-cache-retention");
	});

	it("falls through to stripping every breakpoint and drops the ext-ttl beta from the first retry", async () => {
		const capture = newCapture();
		const states = newStates();
		const fetch = breakpointRejectingFetch(capture);

		const first = await longTurn(fetch, states);
		const second = await longTurn(fetch, states);

		expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
		expect(breakpointTtls(capture.bodies[0])).toEqual(["1h"]);
		expect(breakpointTtls(capture.bodies[1])).toEqual(["default"]);
		// The field latch won, so the next turn starts breakpoint-free.
		expect(breakpointCounts(capture)).toEqual(["bp", "bp", "none", "none"]);
		expect(first.disabledFeatures).toContain("prompt-cache");
		expect(first.disabledFeatures).not.toContain("prompt-cache-retention");
		expect(capture.betaHeaders[0]).toContain(EXT_TTL);
		for (const header of capture.betaHeaders.slice(1)) expect(header).not.toContain(EXT_TTL);
	});

	it("asks for retention again after the session-close sweep", async () => {
		const capture = newCapture();
		const states = newStates();
		const fetch = optionRejectingFetch(capture);

		await longTurn(fetch, states);
		for (const state of states.values()) state.close();
		const after = await longTurn(fetch, states);

		expect(after.stopReason).toBe("stop");
		expect(capture.bodies.map(breakpointTtls)).toEqual([["1h"], ["default"], ["1h"], ["default"]]);
	});

	it("leaves the rejection unlearned when the breakpoint-free replay never completes", async () => {
		const capture = newCapture();
		const states = newStates();
		const fetch = breakpointRejectingFetch(capture, 1);

		const failed = await shortTurn(fetch, states);
		const next = await shortTurn(fetch, states);

		expect(failed.stopReason).toBe("error");
		expect(next.stopReason).toBe("stop");
		// An unconfirmed parse costs one request, not a session of suppressed caching.
		expect(breakpointCounts(capture)).toEqual(["bp", "none", "bp", "none"]);
		expect(next.disabledFeatures).toContain("prompt-cache");
	});

	it("drops caller-supplied cache betas from the breakpoint-free retry", async () => {
		const capture = newCapture();
		const message = await turn({
			apiKey: "sk-ant-api-test",
			betas: [EXT_TTL, SCOPE],
			providerSessionState: newStates(),
			fetch: scriptedFetch(capture, ["reject", "ok"]),
		});

		expect(message.stopReason).toBe("stop");
		expect(capture.betaHeaders[0]).toContain(EXT_TTL);
		expect(capture.betaHeaders[0]).toContain(SCOPE);
		expect(capture.betaHeaders[1]).not.toContain(EXT_TTL);
		expect(capture.betaHeaders[1]).not.toContain(SCOPE);
	});

	// Both shapes publish an endpoint and must key learning by it, not by the model's routing.
	it.each([
		[
			"an SDK-shaped wrapper",
			(baseURL: string, fetch: FetchImpl) => ({ baseURL, messages: transportAt(baseURL, fetch).messages }),
		],
		["a real AnthropicMessagesClient", (baseURL: string, fetch: FetchImpl) => transportAt(baseURL, fetch)],
	])("keeps a rejection from %s scoped to that client endpoint", async (_label, create) => {
		const capture = newCapture();
		const states = newStates();
		const fetch = scriptedFetch(capture, ["reject", "ok", "ok"]);

		const first = await clientTurn(create("https://rejecting.example/v1", fetch), states);
		const other = await clientTurn(create("https://caching.example/v1", fetch), states);

		expect([first.stopReason, other.stopReason]).toEqual(["stop", "stop"]);
		expect(breakpointCounts(capture)).toEqual(["bp", "none", "bp"]);
	});

	it("scopes an opaque client's rejection to that client object", async () => {
		const capture = newCapture();
		const states = newStates();
		const fetch = scriptedFetch(capture, ["reject", "ok", "ok", "ok", "ok"]);
		const rejecting = opaqueClient("https://opaque-rejecting.example/v1", fetch);

		await clientTurn(rejecting, states);
		// Same client: seeded, so its next turn starts breakpoint-free.
		await clientTurn(rejecting, states);
		// Another opaque client and the official endpoint cannot be spoken for.
		await clientTurn(opaqueClient("https://opaque-caching.example/v1", fetch), states);
		const direct = await shortTurn(fetch, states);

		expect(direct.stopReason).toBe("stop");
		expect(breakpointCounts(capture)).toEqual(["bp", "none", "none", "bp", "bp"]);
		expect(direct.disabledFeatures ?? []).not.toContain("prompt-cache");
	});

	it("keeps a shared opaque client's learning per session, at one anchor entry each", async () => {
		const capture = newCapture();
		const first = newStates();
		const second = newStates();
		// One transport handed to two agents: shared client, separate session state.
		const shared = opaqueClient("https://opaque-shared.example/v1", breakpointRejectingFetch(capture));

		await clientTurn(shared, first);
		await clientTurn(shared, second);
		const again = await clientTurn(shared, first);

		expect(again.stopReason).toBe("stop");
		// Each session takes the refusal itself; the first stays sticky.
		expect(breakpointCounts(capture)).toEqual(["bp", "none", "bp", "none", "none"]);
		expect(first.size).toBe(1);
		expect(second.size).toBe(1);
	});

	it("keeps the caller's session map at one entry however many opaque clients learn a rejection", async () => {
		const capture = newCapture();
		const states = newStates();
		const fetch = breakpointRejectingFetch(capture);

		// An SDK that rebuilds its client per request must not grow the map per client.
		for (const host of ["a", "b", "c"]) {
			const message = await clientTurn(opaqueClient(`https://opaque-${host}.example/v1`, fetch), states);
			expect(message.stopReason).toBe("stop");
			expect(states.size).toBe(1);
		}
		// Every client took (and learned from) its own rejection.
		expect(capture.bodies).toHaveLength(6);
	});

	it("lets the session-close sweep reset a still-live opaque client", async () => {
		const capture = newCapture();
		const states = newStates();
		const client = opaqueClient("https://opaque-proxy.example/v1", breakpointRejectingFetch(capture));

		await clientTurn(client, states);
		for (const state of states.values()) state.close();
		const after = await clientTurn(client, states);

		expect(after.stopReason).toBe("stop");
		expect(breakpointCounts(capture)).toEqual(["bp", "none", "bp", "none"]);
		// The swept anchor was reused rather than stranded.
		expect(states.size).toBe(1);
	});

	it("mints no endpoint-keyed entry for an opaque client", async () => {
		const states = newStates();
		const fetch = scriptedFetch(newCapture(), ["ok", "ok"]);

		expect((await clientTurn(opaqueClient("https://opaque-proxy.example/v1", fetch), states)).stopReason).toBe(
			"stop",
		);
		// A synthetic `anthropic-messages:` key would be swept by the fast-mode re-arm
		// and let an unknowable proxy answer for an endpoint it forged.
		expect(states.size).toBe(1);
		expect([...states.keys()].filter(key => key.startsWith("anthropic-messages"))).toEqual([]);
		// The same map does take an endpoint entry for a nameable request.
		await shortTurn(fetch, states);
		expect([...states.keys()].filter(key => key.startsWith("anthropic-messages:"))).toHaveLength(1);
	});

	it("holds nothing for an opaque client when the caller passes no session map", async () => {
		const capture = newCapture();
		const client = opaqueClient("https://opaque-proxy.example/v1", breakpointRejectingFetch(capture));

		await clientTurn(client);
		expect((await clientTurn(client)).stopReason).toBe("stop");
		expect(breakpointCounts(capture)).toEqual(["bp", "none", "bp", "none"]);
	});

	it("keeps the rejection scoped to the rejecting endpoint", async () => {
		const capture = newCapture();
		const states = newStates();
		const fetch = scriptedFetch(capture, ["reject", "ok", "ok"]);

		await shortTurn(fetch, states);
		const other = await shortTurn(fetch, states, buildModel({ ...MODEL, baseUrl: "https://gateway.example/v1" }));

		expect(other.stopReason).toBe("stop");
		expect(countBreakpoints(capture.bodies[2])).toBeGreaterThan(0);
	});

	it("strips the OAuth identity block's default breakpoint on the last rung", async () => {
		const capture = newCapture();
		const message = await turn({
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			providerSessionState: newStates(),
			fetch: breakpointRejectingFetch(capture),
		});

		expect(message.stopReason).toBe("stop");
		expect(message.errorMessage).toBeUndefined();
		// OAuth on an official endpoint defaults to 1h, so the retention rung goes first.
		expect(breakpointTtls(capture.bodies[0])).toEqual(["1h"]);
		expect(breakpointCounts(capture)).toEqual(["bp", "bp", "none"]);
		// prompt-caching-scope governs `scope`, so neither rung may keep claiming it.
		expect(capture.betaHeaders[0]).toContain(SCOPE);
		expect(capture.betaHeaders[1]).not.toContain(SCOPE);
		expect(capture.betaHeaders[2]).not.toContain(SCOPE);
	});

	interface OverrideRow {
		label: string;
		modelHeaders: Record<string, string>;
		optionHeaders?: Record<string, string>;
		dropped: string;
		expected: string;
	}
	// OAuth against a non-official endpoint with header overrides: the one shape where
	// the caller's own `anthropic-beta` reaches the wire verbatim.
	it.each<OverrideRow>([
		{
			label: "model.headers",
			modelHeaders: { "anthropic-beta": `${CUSTOM},${EXT_TTL},${OTHER_CUSTOM},${SCOPE}` },
			dropped: EXT_TTL,
			expected: `${CUSTOM},${OTHER_CUSTOM}`,
		},
		{
			label: "options.headers (mixed-case name)",
			modelHeaders: {},
			optionHeaders: { "Anthropic-Beta": `${SCOPE},${CUSTOM}` },
			dropped: SCOPE,
			expected: CUSTOM,
		},
	])(
		"drops cache betas supplied through $label from the replay",
		async ({ modelHeaders, optionHeaders, dropped, expected }) => {
			const capture = newCapture();
			const model = buildModel({
				...MODEL,
				provider: "custom-anthropic",
				baseUrl: "https://override-proxy.example/anthropic",
				headers: modelHeaders,
				compat: { allowAnthropicHeaderOverrides: true },
			});
			const message = await turn(
				{
					apiKey: "sk-ant-oat-test",
					isOAuth: true,
					headers: optionHeaders,
					providerSessionState: newStates(),
					fetch: scriptedFetch(capture, ["reject", "ok"]),
				},
				model,
			);

			expect(message.stopReason).toBe("stop");
			expect(capture.betaHeaders[0]).toContain(dropped);
			expect(capture.betaHeaders[1]).toBe(expected);
		},
	);

	it("keeps a caller-header cache beta out of an injected client's per-request override", async () => {
		const capture = newCapture();
		// The effort beta forces a per-request `anthropic-beta`, which replaces the
		// client's defaults wholesale and seeds itself from the caller header.
		const client = transportAt("https://injected.example/v1", scriptedFetch(capture, ["reject", "ok"]), {
			"anthropic-beta": CLIENT_DEFAULT,
		});
		const message = await turn(
			{ client, headers: { "anthropic-beta": `${EXT_TTL},${CUSTOM}` }, providerSessionState: newStates() },
			buildModel({ ...MODEL, compat: { supportsPerMessageEffort: true } }),
		);

		expect(message.stopReason).toBe("stop");
		expect(capture.betaHeaders[0]).toContain(EXT_TTL);
		expect(capture.betaHeaders[1]).toBe(`${CUSTOM},${PER_MESSAGE_EFFORT}`);
	});

	it("keeps a caller-header cache beta out of an injected client's legacy-compaction override", async () => {
		const capture = newCapture();
		const client = transportAt("https://injected.example/v1", scriptedFetch(capture, ["reject", "ok"]));
		const message = await turn({
			client,
			headers: { "anthropic-beta": `${EXT_TTL},${CUSTOM}` },
			providerSessionState: newStates(),
			onPayload: params =>
				Object.assign({}, params, {
					context_management: {
						edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 50_000 } }],
					},
				}),
		});

		expect(message.stopReason).toBe("stop");
		expect(capture.betaHeaders[0]).toContain(EXT_TTL);
		expect(capture.betaHeaders[1]).not.toContain(EXT_TTL);
		expect(capture.betaHeaders[1]).toContain(CUSTOM);
	});

	it("passes an injected client's own default beta header through unchanged", async () => {
		const capture = newCapture();
		// No caller headers or control beta: no per-request override, so the
		// client's unreadable defaults survive; dropping them is the caller's job.
		const client = transportAt("https://injected-defaults.example/v1", scriptedFetch(capture, ["reject", "ok"]), {
			"anthropic-beta": `${CUSTOM},${EXT_TTL}`,
		});
		const message = await clientTurn(client, newStates());

		expect(message.stopReason).toBe("stop");
		expect(countBreakpoints(capture.bodies[1])).toBe(0);
		expect(capture.betaHeaders[1]).toBe(`${CUSTOM},${EXT_TTL}`);
	});

	it("strips a caller cache beta from the GitHub Copilot default headers", () => {
		const options = buildAnthropicClientOptions({
			model: buildModel({
				...MODEL,
				provider: "github-copilot",
				baseUrl: "https://api.githubcopilot.com",
				headers: { "anthropic-beta": `${CUSTOM},${EXT_TTL}` },
			}),
			apiKey: "ghu_test_token_12345",
			stream: true,
			dropPromptCacheBetas: true,
		});

		expect(options.defaultHeaders["anthropic-beta"]).toBe(CUSTOM);
	});
});

/**
 * An opaque client's state lives in a WeakMap `clearAnthropicFastModeFallback`
 * cannot walk; the anchor carries a re-arm generation picked up on next request.
 */
describe("Anthropic fast-mode re-arm through an opaque injected client", () => {
	it("asks for fast mode again on the next request after a re-arm", async () => {
		const capture = newCapture();
		const states = newStates();
		const client = opaqueClient("https://opaque-fast.example/v1", fastModeRejectingFetch(capture));

		await priorityTurn(client, states);
		clearAnthropicFastModeFallback(states);
		const after = await priorityTurn(client, states);

		expect(after.stopReason).toBe("stop");
		expect(capture.bodies.map(body => body.speed)).toEqual(["fast", undefined, "fast", undefined]);
	});

	it("re-arms fast mode without clearing the same client's cache_control learning", async () => {
		const capture = newCapture();
		const states = newStates();
		const client = opaqueClient("https://opaque-fast-and-cache.example/v1", fastModeRejectingFetch(capture, true));

		// `speed` refused, then breakpoints, then accepted.
		await priorityTurn(client, states);
		expect(capture.bodies).toHaveLength(3);

		clearAnthropicFastModeFallback(states);
		const after = await priorityTurn(client, states);

		expect(after.stopReason).toBe("stop");
		expect(capture.bodies[3].speed).toBe("fast");
		expect(countBreakpoints(capture.bodies[3])).toBe(0);
		expect(capture.bodies).toHaveLength(5);
	});
});

it("withholds the betas a 400 names as unexpected until the credential rotates", async () => {
	const refused = ["tool-provenance-2026-10-26", "cache-diagnosis-2026-04-07"];
	const capture = newCapture();
	const states = newStates();
	const fetch = capturingFetch(capture, () => {
		const sent = capture.betaHeaders.at(-1)!.split(",");
		if (!refused.some(beta => sent.includes(beta))) return successResponse();
		const named = [...refused, "oauth-2025-04-20"].filter(beta => sent.includes(beta));
		return reject400(
			`Unexpected value(s) ${named.map(beta => `\`${beta}\``).join(", ")} for the \`anthropic-beta\` header. Please consult our documentation at platform.claude.com/docs or try again without the header.`,
		);
	});
	const send = () =>
		turn({ apiKey: "sk-ant-oat01-test", isOAuth: true, sessionId: "sess", providerSessionState: states, fetch });

	expect((await send()).stopReason).toBe("stop");
	expect(capture.bodies).toHaveLength(2);
	expect(capture.bodies[0].diagnostics).toBeDefined();
	expect(capture.bodies[1].diagnostics).toBeUndefined();
	for (const beta of refused) expect(capture.betaHeaders[1]).not.toContain(beta);
	expect(capture.betaHeaders[1]).toContain("oauth-2025-04-20");

	await send();
	expect(capture.bodies).toHaveLength(3);
	for (const beta of refused) expect(capture.betaHeaders[2]).not.toContain(beta);

	resetAccountScopedProviderSessionState(states);
	await send();
	expect(capture.bodies).toHaveLength(5);
	expect(capture.betaHeaders[3]).toContain("tool-provenance-2026-10-26");
});

describe("isCacheControlUnsupported", () => {
	it.each([
		[400, "messages.0.content.0.cache_control: Extra inputs are not permitted", true],
		// Go `DisallowUnknownFields`
		[400, 'json: unknown field "cache_control"', true],
		[400, "unknown_parameter: messages[0].content[0].cache_control", true],
		[400, "invalid_request_error: The property 'cache_control' was not recognized.", true],
		[400, "invalid_request_error: cache_control is not a valid field for this endpoint", true],
		[400, "invalid_request_error: Invalid parameter: cache_control", true],
		// Snake_cased codes: `_` is a word char, so prose word boundaries never fire.
		[400, "invalid_parameter: messages[0].content[0].cache_control", true],
		[400, "unsupported_parameter: messages[0].content[0].cache_control", true],
		[400, `unrecognized_keys: ["cache_control"]`, true],
		[400, "invalid_argument: messages[0].content[0].cache_control", true],
		[400, `Invalid JSON payload received. Unknown name "cache_control": Cannot find field.`, true],
		// Member refusals are admitted: only replaying can tell field from option.
		[400, `unrecognized member: ${PATH_OPTION_REFUSAL}`, true],
		[400, `unrecognized member: ${PROSE_OPTION_REFUSAL}`, true],
		[400, `unrecognized member: {"pointer":"/messages/0/cache_control/scope"}`, true],
		// Breakpoint cap: caching is supported.
		[400, "invalid_request_error: messages: at most 4 blocks with cache_control may be provided", false],
		// Refusing a value, not a member (`value`/`request` are not member nouns).
		[400, `invalid_request_error: cache_control: "2h" is not a valid value`, false],
		[400, "invalid_request_error: invalid_value: messages[0].content[0].cache_control", false],
		[400, "cache_control is not permitted on an empty text block", false],
		[429, "rate_limit_error: cache_control writes not permitted", false],
		[400, "invalid_request_error: tools.0.custom.strict: Extra inputs are not permitted", false],
	])("%d %s → %p", (status, message, expected) => {
		const error = Object.assign(new Error(`${status} ${message}`), { status });
		expect(isCacheControlUnsupported(error)).toBe(expected);
	});
});
