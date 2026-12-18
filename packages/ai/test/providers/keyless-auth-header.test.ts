import { describe, expect, test } from "bun:test";
import { NO_AUTH_SENTINEL } from "../../src/auth-retry";
import { resolveOpenAIRequestSetup } from "../../src/providers/openai-shared";

describe("resolveOpenAIRequestSetup keyless auth", () => {
	test.each([
		[
			"omits Authorization for the keyless sentinel, keeping custom headers",
			NO_AUTH_SENTINEL,
			{ "x-api-key": "real-key" },
			undefined,
		],
		["still injects Bearer for a real key", "sk-real", undefined, "Bearer sk-real"],
		[
			"preserves a caller Authorization in model.headers when keyless",
			NO_AUTH_SENTINEL,
			{ Authorization: "Bearer custom-token" },
			"Bearer custom-token",
		],
	])("%s", (_case, apiKey, headers: Record<string, string> | undefined, authorization) => {
		const setup = resolveOpenAIRequestSetup(
			{
				provider: "qwen",
				id: "m",
				api: "openai-completions",
				reasoning: false,
				baseUrl: "http://localhost:8788",
				headers,
			},
			{ apiKey, messages: [] },
		);
		if (authorization === undefined) expect(setup.headers.Authorization).toBeUndefined();
		else expect(setup.headers.Authorization).toBe(authorization);
		if (headers?.["x-api-key"]) expect(setup.headers["x-api-key"]).toBe("real-key");
	});
});
