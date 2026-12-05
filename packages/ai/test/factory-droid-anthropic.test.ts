import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { streamAnthropic } from "../src/providers/anthropic";
import type { FactoryDroidOptions } from "../src/providers/factory-droid";
import { streamFactoryDroid } from "../src/providers/factory-droid";
import { streamSimple } from "../src/stream";
import type { AnthropicFallbackCreditHandle, AssistantMessage, Context, Message, Model } from "../src/types";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	factoryModel,
	factoryRegistryModel,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";
import { eventTypes, factoryTurn, prompt } from "./helpers/tai6";
import { assistantMessage } from "./helpers/tai8";

const FALLBACK_BETAS = ["server-side-fallback-2026-06-01", "fallback-credit-2026-06-01"];
const betas = (request: CapturedRequest) => request.headers["anthropic-beta"] ?? "";
const readTool = [{ name: "Read", description: "Read file", parameters: type({ path: "string" }) }];

/** One anthropic-wire Factory request; returns its first captured request. */
async function send(
	model: Model<"factory-droid-agent">,
	options: FactoryDroidOptions = {},
	context: Context | string = "hello",
): Promise<CapturedRequest> {
	return (await factoryTurn(model, anthropicChunks("OK"), options, context)).request;
}

/** The `ttl` of every cache breakpoint in a request body, `5m` where none is set. */
function breakpointTtls(body: unknown): string[] {
	if (Array.isArray(body)) return body.flatMap(breakpointTtls);
	if (typeof body !== "object" || body === null) return [];
	return Object.entries(body).flatMap(([key, value]) => {
		if (key !== "cache_control") return breakpointTtls(value);
		if (typeof value !== "object" || value === null) return [];
		return "ttl" in value && typeof value.ttl === "string" ? [value.ttl] : ["5m"];
	});
}

/** The shared anthropic fixture with a chosen served-model id in `message_start`. */
function anthropicChunksFrom(modelId: string, text: string): string[] {
	return anthropicChunks(text).map(chunk => {
		const parsed = JSON.parse(chunk) as { type?: string; message?: { model?: string } };
		if (parsed.type === "message_start" && parsed.message) parsed.message.model = modelId;
		return JSON.stringify(parsed);
	});
}

/** A per-call (`disableServerSideFallback`) Factory request for `requested` answered by `chunks`. */
function perCallStream(requested: string, chunks: string[]) {
	return streamFactoryDroid(factoryModel(requested), prompt("hello"), {
		apiKey: WORKOS_TOKEN,
		fetch: captureFetch([], chunks),
		disableServerSideFallback: true,
	});
}

/** Fetch that answers the first captured request with `failure`, every later one normally. */
function failFirst(captured: CapturedRequest[], failure: () => Response): typeof fetch {
	const respond = captureFetch(captured, anthropicChunks("OK"));
	return (async (url: string | URL | Request, init?: RequestInit) => {
		const response = await respond(url, init);
		return captured.length === 1 ? failure() : response;
	}) as typeof fetch;
}

describe("Factory Droid anthropic wire (Claude)", () => {
	it("does not invent effort when the registry default leaves thinking off", async () => {
		const request = await send(factoryModel("claude-sonnet-4-5-20250929"));
		expect((request.body.output_config as Record<string, unknown> | undefined)?.effort).toBeUndefined();
		expect(betas(request)).not.toContain("effort-2025-11-24");
		expect(betas(request)).not.toContain("interleaved-thinking");
	});

	it.each<{
		name: string;
		id: string;
		upstream: string;
		options?: FactoryDroidOptions;
		available?: string[];
		offered: boolean;
	}>([
		{ name: "Fable 5 on Anthropic by default", id: "claude-fable-5", upstream: "anthropic", offered: true },
		{
			name: "Fable 5 per call (disableServerSideFallback)",
			id: "claude-fable-5",
			upstream: "anthropic",
			options: { disableServerSideFallback: true },
			offered: false,
		},
		// Vertex/bedrock rotations gate the beta themselves.
		{ name: "Fable 5 on vertex", id: "claude-fable-5", upstream: "vertex_anthropic", offered: false },
		{
			name: "Opus 5.5 while the account runs Opus 5",
			id: "claude-opus-5-5",
			upstream: "anthropic",
			available: ["claude-opus-5"],
			offered: true,
		},
		{
			name: "Opus 5.5 without an available fallback",
			id: "claude-opus-5-5",
			upstream: "anthropic",
			available: [],
			offered: false,
		},
		{
			name: "Opus 5.5 fast",
			id: "claude-opus-5-5-fast",
			upstream: "anthropic",
			available: ["claude-opus-5"],
			offered: false,
		},
	])(
		"offers the refusal fallback chain for $name: $offered",
		async ({ id, upstream, options, available, offered }) => {
			const model = factoryModel(id, [upstream]);
			if (available) model.factoryDroidRefusalFallbacks = available;
			const request = await send(model, { reasoning: Effort.High, ...options });
			expect(request.headers["x-api-provider"]).toBe(upstream);
			expect(request.body.fallbacks).toEqual(offered ? [{ model: "claude-opus-5" }] : undefined);
			for (const beta of FALLBACK_BETAS) expect(betas(request).includes(beta)).toBe(offered);
		},
	);

	it.each([
		["claude-fable-5", "claude-opus-5"],
		// Neither dot normalization nor the fast-tier base variant widens to a sibling or the other direction.
		["claude-fable-5", "claude-fable-5-1"],
		["claude-fable-5.1", "claude-fable-5"],
		["claude-opus-5-5-fast", "claude-opus-5"],
		["claude-opus-5-5", "claude-opus-5-5-fast"],
	])("fails a per-call response for %s served by %s before forwarding content", async (requested, served) => {
		const stream = perCallStream(requested, anthropicChunksFrom(served, "Wrong model"));
		expect(await eventTypes(stream)).toEqual(["error"]);
		const { errorMessage } = await stream.result();
		expect(errorMessage).toContain(`served by ${served}`);
		expect(errorMessage).toContain(`request on ${requested}`);
	});

	it("fails a per-call response carrying a fallback handoff block before forwarding content", async () => {
		const chunks = anthropicChunksFrom("claude-fable-5", "Wrong model");
		const content_block = { type: "fallback", from: { model: "claude-fable-5" }, to: { model: "claude-opus-5" } };
		chunks.splice(1, 0, JSON.stringify({ type: "content_block_start", index: 0, content_block }));
		const stream = perCallStream("claude-fable-5", chunks);
		expect(await eventTypes(stream)).toEqual(["error"]);
		expect((await stream.result()).errorMessage).toContain("fallback handoff");
	});

	it("accepts Factory's wire aliases: hyphenated dots in any case, and the registry baseVariant", async () => {
		const dotted = await perCallStream("claude-fable-5.1", anthropicChunksFrom("CLAUDE-FABLE-5-1", "OK")).result();
		expect(dotted.stopReason).toBe("stop");
		const baseId = factoryRegistryModel("claude-opus-5-fast").policy.entitlement.baseVariant;
		const fast = await perCallStream("claude-opus-5-fast", anthropicChunksFrom(baseId!.toUpperCase(), "OK")).result();
		expect(fast.stopReason).toBe("stop");
	});

	it("withholds a discovered refusal fallback from another organization's credential", async () => {
		const discovered = () => {
			const model = factoryModel("claude-opus-5-5", ["anthropic"]);
			model.factoryDroidOrgId = "org-a";
			model.factoryDroidRefusalFallbacks = ["claude-opus-5"];
			return model;
		};
		const orgA = { apiKey: "token-a", credentialId: 1, oauthIdentity: { orgId: "org-a", region: "global" } };
		const orgB = { apiKey: "token-b", credentialId: 2, oauthIdentity: { orgId: "org-b", region: "global" } };
		// Org A's credential is refused, so the same model rotates to org B's.
		const rotated: CapturedRequest[] = [];
		const forbidden = () =>
			Response.json({ error: { message: "Forbidden", type: "authentication_error" } }, { status: 403 });
		const result = await streamSimple(discovered(), prompt("hello"), {
			apiKey: async context => (context.error ? orgB : orgA),
			fetch: failFirst(rotated, forbidden),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(rotated.map(request => [request.headers["x-factory-org-id"], request.body.fallbacks])).toEqual([
			["org-a", [{ model: "claude-opus-5" }]],
			["org-b", undefined],
		]);
		expect(betas(rotated[1])).not.toContain(FALLBACK_BETAS[0]);
		// Org B's credential on the first attempt gets none either.
		expect((await send(discovered(), orgB)).body.fallbacks).toBeUndefined();
	});

	it.each([
		["anthropic", "1h"],
		["vertex_anthropic", "1h"],
		["bedrock_anthropic", "1h"],
		["azure_anthropic", "1h"],
		["snowflake", "5m"],
	] as const)(
		"writes long retention on the %s upstream as ttl %p without the extended-cache beta",
		async (upstream, ttl) => {
			const request = await send(
				factoryModel("claude-opus-4-6", [upstream]),
				{ cacheRetention: "long" },
				{
					systemPrompt: ["Stay concise."],
					...prompt("hello"),
				},
			);
			expect(request.headers["x-api-provider"]).toBe(upstream);
			const ttls = breakpointTtls(request.body);
			expect(ttls.length).toBeGreaterThan(0);
			expect(ttls.filter(written => written !== ttl)).toEqual([]);
			expect(betas(request)).not.toContain("extended-cache-ttl-2025-04-11");
		},
	);

	it.each([
		["required", () => ({ type: "any" })],
		[{ type: "function", function: { name: "Read" } }, (toolName: string) => ({ type: "tool", name: toolName })],
	] as const)("maps caller tool choice %j onto Anthropic's tool_choice", async (toolChoice, expected) => {
		const request = await send(
			factoryModel("claude-sonnet-4-5-20250929"),
			{ toolChoice },
			{
				messages: [{ role: "user", content: "read it", timestamp: 1 }],
				tools: readTool,
			},
		);
		const tools = request.body.tools as Array<{ name: string }>;
		expect(request.body.tool_choice).toEqual(expected(tools[0].name));
	});

	it.each([
		["claude-opus-5-5", "azure_anthropic", "high", "adaptive", true],
		["claude-sonnet-5-5", "azure_anthropic", "high", "adaptive", true],
		// Haiku 5.5 is the third prefix-bound model droid serves on Azure.
		["claude-haiku-5-5", "azure_anthropic", "high", "adaptive", true],
		["claude-opus-5-5", "anthropic", "high", "adaptive", true],
		["claude-haiku-5-5", "anthropic", "high", "adaptive", true],
		["claude-fable-5.1", "anthropic", "high", "adaptive", true],
		["claude-sonnet-5-5", "vertex_anthropic", "high", "adaptive", false],
		["claude-opus-4-8", "azure_anthropic", "high", "adaptive", false],
		// At Off the binding and its beta travel together with the thinking mode.
		["claude-sonnet-5-5", "azure_anthropic", "off", "between_tools", false],
		["claude-opus-5-5", "azure_anthropic", "off", "adaptive", true],
	] as const)(
		"%s via %s at %s sends %s thinking bound to drop stale blocks: %p",
		async (id, upstream, effort, type, bound) => {
			const request = await send(
				factoryModel(id, [upstream]),
				effort === "off" ? { disableReasoning: true } : { reasoning: Effort.High },
			);
			const thinking = request.body.thinking as { type: string; block_binding?: unknown };
			expect(thinking.type).toBe(type);
			expect(thinking.block_binding).toEqual(bound ? { prefix_mismatch_behavior: "drop_block" } : undefined);
			expect(betas(request).includes("thinking-binding-controls-2026-08-01")).toBe(bound);
		},
	);
});

const signed = { type: "thinking", thinking: "prior reasoning", thinkingSignature: "sig-1" } as const;
const redacted = { type: "redactedThinking", data: "opaque" } as const;

/** Conversation histories keyed by which native strip predicate they trip. */
function history(
	kind: "thinkingless" | "turn-after-user" | "thinking-led",
	stamp: Pick<AssistantMessage, "provider" | "model">,
): Message[] {
	const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
	const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") => ({
		role: "assistant" as const,
		content,
		api: "anthropic-messages" as const,
		...stamp,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	});
	const thinkingLed = [user("one"), assistant([signed, redacted, { type: "text", text: "answer" }]), user("two")];
	switch (kind) {
		// No assistant turn opens with thinking.
		case "thinkingless":
			return [user("one"), assistant([{ type: "text", text: "answer" }, signed, redacted]), user("two")];
		// History opens thinking-led, but the turn after the last user does not.
		case "turn-after-user":
			return [
				...thinkingLed,
				assistant(
					[
						{ type: "text", text: "checking" },
						{ type: "toolCall", id: "toolu_1", name: "Read", arguments: { path: "a" } },
					],
					"toolUse",
				),
				{
					role: "toolResult",
					toolCallId: "toolu_1",
					toolName: "Read",
					content: [{ type: "text", text: "file" }],
					isError: false,
					timestamp: 1,
				},
			];
		case "thinking-led":
			return thinkingLed;
	}
}

/** Block types replayed in the wire history. */
function replayedBlockTypes(body: Record<string, unknown>): string[] {
	return (body.messages as Array<{ content: unknown }>).flatMap(message =>
		Array.isArray(message.content) ? message.content.map((block: { type: string }) => block.type) : [],
	);
}

/** Fallback-credit redemption for a saved Sonnet 5.5 request. */
function redemption(
	token: string,
	params: Omit<AnthropicFallbackCreditHandle["params"], "model" | "max_tokens" | "stream">,
): AnthropicFallbackCreditHandle {
	return {
		token,
		prefillClaim: false,
		params: { model: "claude-sonnet-5-5", max_tokens: 1024, stream: true, ...params },
		betas: [FALLBACK_BETAS[1]],
		betaHeader: FALLBACK_BETAS[1],
		expiresAt: Date.now() + 60_000,
	};
}

describe("Factory Droid native thinking-history boundary", () => {
	it.each([
		["claude-opus-4-5-20251101", "thinkingless", Effort.High, "omitted"],
		["claude-opus-4-5-20251101", "turn-after-user", Effort.High, "omitted"],
		["claude-opus-4-5-20251101", "thinking-led", Effort.High, "enabled"],
		["claude-opus-4-8", "thinkingless", Effort.High, "adaptive"],
		["claude-opus-4-5-20251101", "thinkingless", "off", "omitted"],
	] as const)("%s with %s history at effort %s sends thinking %s", async (id, kind, reasoning, thinkingType) => {
		const { body } = await send(factoryModel(id), reasoning === "off" ? { disableReasoning: true } : { reasoning }, {
			messages: history(kind, { provider: "factory-droid", model: id }),
			tools: readTool,
		});
		expect((body.thinking as { type?: string } | undefined)?.type ?? "omitted").toBe(thinkingType);
		// Only an active budget config that the history no longer leads stops replaying thinking.
		const stripped = reasoning !== "off" && thinkingType === "omitted";
		expect(replayedBlockTypes(body).includes("thinking")).toBe(!stripped);
		expect(replayedBlockTypes(body).includes("redacted_thinking")).toBe(!stripped);
		if (stripped) expect(body.output_config).toEqual({ effort: "high" });
	});

	it("omits both budget thinking and its interleaved beta after a whitespace-only assistant error", async () => {
		const id = "claude-sonnet-4-5-20250929";
		const error = assistantMessage([{ type: "text", text: " \t\n" }], {
			api: "anthropic-messages",
			provider: "factory-droid",
			model: id,
			stopReason: "error",
			timestamp: 2,
		});
		const request = await send(
			factoryModel(id),
			{ reasoning: Effort.High },
			{
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					error,
					{ role: "user", content: "two", timestamp: 3 },
				],
				tools: readTool,
			},
		);
		expect(request.body.thinking).toBeUndefined();
		expect(
			betas(request)
				.split(",")
				.map(beta => beta.trim()),
		).not.toContain("interleaved-thinking-2025-05-14");
	});

	it("leaves direct Anthropic budget thinking and its history untouched", async () => {
		const model = buildModel({
			id: "claude-opus-4-5",
			name: "Claude Opus 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		streamAnthropic(
			model,
			{ messages: history("thinkingless", { provider: "anthropic", model: model.id }), tools: readTool },
			{
				apiKey: "sk-ant-api-test",
				signal: AbortSignal.abort(),
				thinkingEnabled: true,
				thinkingBudgetTokens: 4096,
				onPayload: payload => resolve(payload as Record<string, unknown>),
			},
		);
		const payload = await promise;
		expect(payload.thinking).toMatchObject({ type: "enabled" });
		expect(replayedBlockTypes(payload)).toEqual(expect.arrayContaining(["thinking", "redacted_thinking"]));
	});

	it.each([
		["claude-opus-4-8", "anthropic"],
		["claude-sonnet-4-6", "vertex_anthropic"],
		["claude-opus-5", "snowflake"],
		["claude-haiku-5-5", "bedrock_anthropic"],
	] as const)("%s via %s at Off sends disabled thinking and replays no thinking", async (id, upstream) => {
		const { body } = await send(
			factoryModel(id, [upstream]),
			{ disableReasoning: true },
			{
				messages: history("thinking-led", { provider: "factory-droid", model: id }),
				tools: readTool,
			},
		);
		expect(body.thinking).toEqual({ type: "disabled" });
		expect(body.output_config).toBeUndefined();
		expect(replayedBlockTypes(body)).not.toContain("thinking");
		expect(replayedBlockTypes(body)).not.toContain("redacted_thinking");
	});

	// Bedrock and Vertex reject `output_config` without the effort beta.
	it.each([
		["anthropic", false],
		["bedrock_anthropic", true],
		["vertex_anthropic", true],
	] as const)(
		"sends Sonnet 5.5 Off via %s as between_tools pinned to high effort, effort beta %p",
		async (upstream, beta) => {
			const request = await send(factoryModel("claude-sonnet-5-5", [upstream]), { disableReasoning: true });
			expect(request.body.thinking).toEqual({ type: "between_tools" });
			expect(request.body.output_config).toEqual({ effort: "high" });
			expect(betas(request).includes("effort-2025-11-24")).toBe(beta);
		},
	);

	it("sends the effort beta when a forfeited Sonnet 5.5 Off redemption rebuilds on Bedrock", async () => {
		const captured: CapturedRequest[] = [];
		const expired = { error: { type: "invalid_request_error", message: "invalid fallback_credit_token expired" } };
		await streamFactoryDroid(factoryModel("claude-sonnet-5-5", ["bedrock_anthropic"]), prompt("hello"), {
			apiKey: WORKOS_TOKEN,
			disableReasoning: true,
			fallbackCreditRedemption: redemption("fct_review", {
				messages: [{ role: "user", content: "hello" }],
				thinking: { type: "between_tools" },
				output_config: { effort: "high" },
			}),
			// An expired token forfeits the redemption; the retry rebuilds a fresh body.
			fetch: failFirst(captured, () => Response.json(expired, { status: 400 })),
		}).result();
		expect(captured).toHaveLength(2);
		const rebuilt = captured[1];
		expect(rebuilt.body.fallback_credit_token).toBeUndefined();
		expect(rebuilt.body.output_config).toEqual({ effort: "high" });
		expect(betas(rebuilt)).toContain("effort-2025-11-24");
	});

	it("builds a fresh request when the redemption expires while the request is prepared", async () => {
		// The first expiry read (at entry) is live; any later read sees it expired, as when preparation outlasts the token.
		let expiryReads = 0;
		const late = redemption("fct_late", { messages: [{ role: "user", content: "saved" }] });
		Object.defineProperty(late, "expiresAt", {
			get: () => (expiryReads++ === 0 ? Date.now() + 60_000 : Date.now() - 1),
		});
		const { captured } = await factoryTurn(
			factoryModel("claude-sonnet-5-5", ["bedrock_anthropic"]),
			anthropicChunks("OK"),
			{
				reasoning: Effort.High,
				fallbackCreditRedemption: late,
			},
		);
		expect(captured).toHaveLength(1);
		expect(captured[0].body.fallback_credit_token).toBeUndefined();
		expect(captured[0].body.messages).not.toEqual([{ role: "user", content: "saved" }]);
	});
});
