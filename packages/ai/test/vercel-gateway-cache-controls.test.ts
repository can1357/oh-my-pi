import { expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { StreamOptions, VercelGatewayRouting } from "@oh-my-pi/pi-ai/types";
import { withEnv } from "./helpers";
import { testModel, userMessage } from "./helpers/uai7";

const context = { messages: [userMessage("Hello")] };
const provider = "vercel-ai-gateway";
const baseUrl = "https://ai-gateway.vercel.sh/v1";
const gateway = { only: ["anthropic"], order: ["anthropic", "bedrock"] };
const routing: VercelGatewayRouting = { ...gateway, caching: "auto", cacheAnchorItems: 1, cacheTtl: "1h" };
const spec = { id: "anthropic/claude-sonnet-4.6", provider, baseUrl, maxTokens: 16_384 };
const chatModel = testModel({ ...spec, api: "openai-completions", compat: { vercelGatewayRouting: routing } });
const responsesModel = testModel({ ...spec, api: "openai-responses", compat: { vercelGatewayRouting: routing } });

type Retention = StreamOptions["cacheRetention"];

type Payload = Record<string, unknown>;
async function capture(start: (options: StreamOptions) => { result(): Promise<unknown> }, cacheRetention?: Retention) {
	let captured: Payload | undefined;
	await start({
		apiKey: "test-key",
		signal: AbortSignal.abort(),
		cacheRetention,
		onPayload: payload => {
			captured = payload as Payload;
		},
	}).result();
	if (!captured) throw new Error("No request payload");
	return captured;
}

const chat = (retention?: Retention) =>
	capture(options => streamOpenAICompletions(chatModel, context, options), retention);
const responses = (retention?: Retention) =>
	capture(options => streamOpenAIResponses(responsesModel, context, options), retention);

function expectCacheFields(payload: Payload, caching?: "auto", ttl?: "1h") {
	expect(payload.caching).toBe(caching);
	expect(payload.cache_anchor_items).toBe(caching ? 1 : undefined);
	expect(payload.cache_ttl).toBe(ttl);
}

it("places Chat and Responses caching fields in their documented locations", async () => {
	const [completions, response] = await Promise.all([chat(), responses("long")]);
	expect(completions.providerOptions).toEqual({ gateway: { ...gateway, caching: "auto" } });
	expectCacheFields(completions);
	expect(response.providerOptions).toEqual({ gateway });
	expectCacheFields(response, "auto", "1h");
});

it.each([
	["default", undefined, undefined],
	["explicit short", "short", undefined],
	["environment short", undefined, "short"],
] as const)("omits the TTL with %s retention", async (_name, option, env) => {
	await withEnv({ PI_CACHE_RETENTION: env }, async () => {
		const payload = await responses(option);
		expect(payload.providerOptions).toEqual({ gateway });
		expectCacheFields(payload, "auto");
	});
});

it.each([
	["explicit none", "none", undefined],
	["environment none", undefined, "none"],
] as const)("preserves routing but omits automatic cache controls with %s retention", async (_name, option, env) => {
	await withEnv({ PI_CACHE_RETENTION: env }, async () => {
		for (const payload of await Promise.all([chat(option), responses(option)])) {
			expect(payload.providerOptions).toEqual({ gateway });
			expectCacheFields(payload);
		}
	});
});

it.each([
	testModel({ ...spec, api: "openai-responses" }),
	testModel({
		...spec,
		api: "openai-responses",
		provider: "custom",
		baseUrl: "https://api.example.com/v1",
		compat: { vercelGatewayRouting: routing },
	}),
])("omits Vercel fields on %j without active routing", async model => {
	const payload = await capture(options => streamOpenAIResponses(model, context, options));
	expect(payload.providerOptions).toBeUndefined();
	expectCacheFields(payload);
});
