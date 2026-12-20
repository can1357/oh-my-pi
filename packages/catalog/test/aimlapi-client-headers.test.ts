import { describe, expect, test } from "bun:test";
import { usesAimlapiClientHeaders } from "@oh-my-pi/pi-catalog/compat/aimlapi";
import { aimlapiClientHeaders, AIMLAPI_API_BASE_URL, isAimlapiOrigin } from "@oh-my-pi/pi-catalog/wire/aimlapi";

describe("aimlapi client headers", () => {
	test("sends nothing anywhere else", () => {
		// A repointed base URL must not hand our client identity to somebody
		// else's gateway.
		for (const baseUrl of [
			"https://api.openai.com/v1",
			"http://127.0.0.1:8813/v1",
			"https://api.aimlapi.com.example.net/v1", // suffix look-alike
			"http://api.aimlapi.com/v1", // plaintext would expose the bearer too
			"not a url",
			undefined,
		]) {
			expect(aimlapiClientHeaders(baseUrl)).toEqual({});
			expect(isAimlapiOrigin(baseUrl)).toBe(false);
		}
	});

	test("the source header matches the gateway's documented shape", () => {
		const headers = aimlapiClientHeaders(AIMLAPI_API_BASE_URL);
		expect(headers["X-AIMLAPI-Source"]).toMatch(/^(web|agent|mcp)\/[a-z0-9-]{1,32}$/);
	});

	test("the opt-in is declared for the aimlapi provider only", () => {
		const model = { id: "openai/gpt-4o-mini", api: "openai-completions" as const, reasoning: false };
		expect(usesAimlapiClientHeaders({ ...model, provider: "aimlapi" })).toBe(true);
		expect(usesAimlapiClientHeaders({ ...model, provider: "openrouter" })).toBe(false);
	});
});
