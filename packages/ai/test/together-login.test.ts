import { describe, expect, test } from "bun:test";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";
import { mockFetch } from "./helpers/fetch-mock";

const loginTogether = getProviderDefinition("together")!.login!;

describe("together login", () => {
	test("validates a valid key against the models endpoint, not a hardcoded model", async () => {
		// Together 400s (`model_not_available`) on chat completions for dedicated-only
		// models even with a valid key, so validation must probe the model-agnostic listing.
		const requests: Array<{ url: string; method: string | undefined }> = [];
		const fetch = mockFetch((input, init) => {
			const url = String(input);
			requests.push({ url, method: init?.method });
			if (url.endsWith("/chat/completions")) {
				return Response.json({ error: { code: "model_not_available" } }, { status: 400 });
			}
			if (url.endsWith("/models")) return Response.json({ object: "list", data: [] });
			return Response.json({ error: "unexpected" }, { status: 500 });
		});

		expect(await loginTogether({ onPrompt: async () => "  together-valid-key  ", fetch })).toBe("together-valid-key");
		expect(requests).toEqual([{ url: "https://api.together.xyz/v1/models", method: "GET" }]);
	});

	test("still rejects an invalid key", async () => {
		const fetch = mockFetch(() => Response.json({ error: { message: "Invalid API key provided" } }, { status: 401 }));
		await expect(loginTogether({ onPrompt: async () => "bad-key", fetch })).rejects.toThrow(
			"together API key validation failed (401)",
		);
	});
});
