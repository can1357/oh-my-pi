import { expect, test } from "bun:test";
import {
	hostMatchesUrl,
	isDashscopeCompatibleModeUrl,
	isVertexExpressOpenAIUrl,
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
])("hostMatchesUrl(%s, %s) is %p", (url, host, expected) => {
	expect(hostMatchesUrl(url, host)).toBe(expected);
});

test.each<[string, string, HostFamily, boolean]>([
	["openrouter", "https://example.com/v1", "openrouter", true],
	["xiaomi-token-plan-eu", "https://example.com/v1", "xiaomi", true],
	// Fireworks matches by URL marker only.
	["fireworks", "https://example.com/v1", "fireworks", false],
	["custom", "https://api.fireworks.ai/inference/v1", "fireworks", true],
])("modelMatchesHost(%s @ %s, %s) is %p", (provider, baseUrl, host, expected) => {
	expect(modelMatchesHost({ provider, baseUrl }, host)).toBe(expected);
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
});

test.each([
	["https://dashscope.aliyuncs.com/compatible-mode/v1", true],
	["https://example.aliyuncs.com/compatible-mode/v1", false],
	["https://dashscope.example.com/compatible-mode/v1", false],
	["https://dashscope.aliyuncs.com/api/v1", false],
])("isDashscopeCompatibleModeUrl(%s) requires every marker: %p", (url, expected) => {
	expect(isDashscopeCompatibleModeUrl(url)).toBe(expected);
});
