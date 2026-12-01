import { describe, expect, it } from "bun:test";
import {
	applyOpenAIGatewayRouting,
	type OpenAIGatewayRoutingCompat,
	type OpenAIGatewayRoutingParams,
	type ResolveOpenAIOutputTokenInput,
	resolveOpenAIOutputTokenParam,
} from "@oh-my-pi/pi-ai/providers/openai-shared";

const CEILING = 64_000;
const DEFAULT: ResolveOpenAIOutputTokenInput = {
	field: "max_completion_tokens",
	maxTokens: undefined,
	maxTokensExplicit: false,
	modelMaxTokens: 131_072,
	omitMaxOutputTokens: false,
	isOpenRouterHost: false,
	alwaysSendMaxTokens: false,
};

describe("resolveOpenAIOutputTokenParam", () => {
	const router = { isOpenRouterHost: true };
	const required = { alwaysSendMaxTokens: true };
	const cases: { name: string; input: Partial<ResolveOpenAIOutputTokenInput>; cap?: number }[] = [
		{ name: "provider ceiling", input: { maxTokens: 200_000 }, cap: CEILING },
		{ name: "lower model ceiling", input: { maxTokens: 50_000, modelMaxTokens: 32_000 }, cap: 32_000 },
		{
			name: "raised ceiling for GLM-5.2 reasoning",
			input: { maxTokens: 120_000, providerOutputClamp: 131_072 },
			cap: 120_000,
		},
		{ name: "legacy field", input: { field: "max_tokens", maxTokens: 1024 }, cap: 1024 },
		{ name: "Responses field", input: { field: "max_output_tokens", maxTokens: 1024 }, cap: 1024 },
		{ name: "absent optional cap", input: {} },
		{ name: "null optional cap", input: { maxTokens: null } },
		{ name: "required cap with known model limit", input: required, cap: CEILING },
		{
			name: "required cap with unknown model limit",
			input: { ...required, modelMaxTokens: undefined },
			cap: CEILING,
		},
		{ name: "OpenRouter catalog default", input: { ...router, maxTokens: 131_072 } },
		{ name: "OpenRouter explicit cap", input: { ...router, maxTokens: 2048, maxTokensExplicit: true }, cap: 2048 },
		{
			name: "OpenRouter required field",
			input: { ...router, ...required, field: "max_output_tokens", maxTokens: 131_072 },
			cap: CEILING,
		},
		{ name: "proxy that rejects the field", input: { maxTokens: 4096, omitMaxOutputTokens: true } },
	];

	it.each(cases)("handles $name", ({ input, cap }) => {
		const opts = { ...DEFAULT, ...input };
		const field = resolveOpenAIOutputTokenParam(opts);
		expect(field).toEqual(cap === undefined ? undefined : { field: opts.field, value: cap });
	});
});

describe("applyOpenAIGatewayRouting", () => {
	const openRouterRouting = { only: ["anthropic"], order: ["anthropic", "openai"] };
	const gateway = { only: ["bedrock"], order: ["bedrock", "anthropic"] };
	const cases: { name: string; compat: OpenAIGatewayRoutingCompat; expected: OpenAIGatewayRoutingParams }[] = [
		{
			name: "OpenRouter",
			compat: { isOpenRouterHost: true, openRouterRouting },
			expected: { provider: openRouterRouting },
		},
		{ name: "non-OpenRouter", compat: { isOpenRouterHost: false, openRouterRouting }, expected: {} },
		{
			name: "Vercel gateway",
			compat: { isOpenRouterHost: false, isVercelGatewayHost: true, vercelGatewayRouting: gateway },
			expected: { providerOptions: { gateway } },
		},
		{
			name: "Vercel gateway with automatic caching",
			compat: {
				isOpenRouterHost: false,
				isVercelGatewayHost: true,
				vercelGatewayRouting: { ...gateway, caching: "auto" },
			},
			expected: { providerOptions: { gateway: { ...gateway, caching: "auto" } } },
		},
		{
			name: "Vercel gateway without routing preferences",
			compat: { isOpenRouterHost: false, isVercelGatewayHost: true, vercelGatewayRouting: {} },
			expected: {},
		},
		{
			name: "non-Vercel host",
			compat: { isOpenRouterHost: false, isVercelGatewayHost: false, vercelGatewayRouting: gateway },
			expected: {},
		},
	];

	it.each(cases)("writes only the wire routing for $name", ({ compat, expected }) => {
		const params: OpenAIGatewayRoutingParams = {};
		applyOpenAIGatewayRouting(params, compat);
		expect(params).toEqual(expected);
	});
});
