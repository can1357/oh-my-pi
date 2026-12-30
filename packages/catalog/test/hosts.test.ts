import { expect, test } from "bun:test";
import {
	hostMatchesUrl,
	isVertexExpressOpenAIUrl,
	isVertexPublisherResponsesUrl,
	isVertexRawPredictUrl,
	modelMatchesHost,
	resolveVertexEndpointHost,
} from "@oh-my-pi/pi-catalog/hosts";

type HostFamily = Parameters<typeof hostMatchesUrl>[1];

test.each<[string | undefined, HostFamily, boolean]>([
	["https://openrouter.ai/api/v1", "openrouter", true],
	["https://api.openai.com/v1", "openrouter", false],
	[undefined, "openrouter", false],
	["https://API.Z.AI/api/paas/v4", "zai", true],
	// DeepSeek direct is narrower than the DeepSeek family.
	["https://api.deepseek.com/v1", "deepseekDirect", true],
	["https://api.deepseek.com/v1", "deepseekFamily", true],
	["https://chat.deepseek.com/api", "deepseekFamily", true],
	["https://chat.deepseek.com/api", "deepseekDirect", false],
	["https://api.minimax.cn/anthropic", "minimax", true],
])("hostMatchesUrl(%s, %s) is %p", (url, host, expected) => {
	expect(hostMatchesUrl(url, host)).toBe(expected);
});

test.each<[string, string, HostFamily, boolean]>([
	["openrouter", "https://example.com/v1", "openrouter", true],
	["xiaomi-token-plan-eu", "https://example.com/v1", "xiaomi", true],
	// Fireworks matches by URL marker only.
	["fireworks", "https://example.com/v1", "fireworks", false],
	["custom", "https://api.fireworks.ai/inference/v1", "fireworks", true],
	["minimax-cn", "https://example.com/anthropic", "minimax", true],
])("modelMatchesHost(%s @ %s, %s) is %p", (provider, baseUrl, host, expected) => {
	expect(modelMatchesHost({ provider, baseUrl }, host)).toBe(expected);
});

test.each<[string, boolean]>([
	// Scheme and hostname are case-insensitive; the path is not (#19009).
	["HTTPS://AIPLATFORM.GOOGLEAPIS.COM/v1/projects/p/locations/global/publishers/meta/v1", true],
	["HtTpS://AIPLATFORM.EU.REP.GOOGLEAPIS.COM/v1/projects/p/locations/eu/publishers/openai/v1", true],
	["https://US-CENTRAL1-AIPLATFORM.GOOGLEAPIS.COM/v1/projects/p/locations/us-central1/publishers/meta/v1", true],
	["https://aiplatform.googleapis.com/V1/projects/p/locations/global/publishers/meta/v1", false],
	["https://aiplatform.googleapis.com/v1/projects/p/locations/global/Publishers/meta/v1", false],
	["HTTPS://PROXY.EXAMPLE.COM/v1/projects/p/locations/global/publishers/meta/v1", false],
	["https://aiplatform.googleapis.com.evil.com/v1/projects/p/locations/global/publishers/meta/v1", false],
	["https://user@aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/meta/v1", false],
	// Templated hosts keep matching, raw and percent-encoded.
	["https://{location}-aiplatform.googleapis.com/v1/projects/p/locations/{location}/publishers/meta/v1", true],
	["https://%7Blocation%7D-aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/meta/v1", true],
])("isVertexPublisherResponsesUrl(%s) is %p", (url, expected) => {
	expect(isVertexPublisherResponsesUrl(url)).toBe(expected);
});

test("Vertex URL shape predicates and endpoint hosts", () => {
	const vertex = "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us";
	expect(isVertexExpressOpenAIUrl(`${vertex}/endpoints/openapi`)).toBe(true);
	expect(isVertexExpressOpenAIUrl(`${vertex}/publishers/google/models/gemini`)).toBe(false);
	expect(isVertexRawPredictUrl(`${vertex}/publishers/anthropic/models/claude:rawPredict`)).toBe(true);
	expect(isVertexRawPredictUrl(`${vertex}/publishers/anthropic/models/claude:streamRawPredict`)).toBe(true);
	expect(["global", "eu", "us", "europe-west4"].map(resolveVertexEndpointHost)).toEqual([
		"aiplatform.googleapis.com",
		"aiplatform.eu.rep.googleapis.com",
		"aiplatform.us.rep.googleapis.com",
		"europe-west4-aiplatform.googleapis.com",
	]);
	// A location is expanded into the URL authority: only letters, digits and `-` may reach it.
	for (const location of ["a.evil.test#", "a.evil.test/x", "us@evil.test", "us\\evil"]) {
		expect(() => resolveVertexEndpointHost(location)).toThrow("Invalid Vertex AI location");
	}
});
