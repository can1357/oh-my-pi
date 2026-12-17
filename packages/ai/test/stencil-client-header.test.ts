import { describe, expect, it } from "bun:test";
import { completeSimple } from "@oh-my-pi/pi-ai";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";

/** Each router protocol with the first-party provider that also speaks it, which sends no `x-session-id`. */
const ROUTER_APIS = [
	["openai-completions", "openai", "https://api.openai.com/v1"],
	["openai-responses", "openai", "https://api.openai.com/v1"],
	["anthropic-messages", "anthropic", "https://api.anthropic.com"],
] as const;

function model(api: Api, provider: string, baseUrl: string): Model<Api> {
	return buildModel({
		provider,
		id: "router-model",
		name: "router-model",
		api,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});
}

/** Headers of every request one `completeSimple` turn sent; Cloud answers 401 so no stream parsing is involved. */
async function sentHeaders(target: Model<Api>): Promise<Headers[]> {
	const seen: Headers[] = [];
	const fetch: FetchImpl = async (input, init) => {
		seen.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
		return Response.json({ error: { type: "authentication_error", message: "Unauthorized" } }, { status: 401 });
	};
	await completeSimple(
		target,
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{ apiKey: "key", sessionId: "session-1", fetch },
	);
	expect(seen.length).toBeGreaterThan(0);
	return seen;
}

describe("Stencil Cloud client identity", () => {
	for (const [api, thirdParty, thirdPartyUrl] of ROUTER_APIS) {
		it(`sends X-Stencil-Client and X-Session-ID to the stencil provider over ${api}`, async () => {
			for (const headers of await sentHeaders(model(api, "stencil", "https://cloud.example.test/v1"))) {
				expect(headers.get("x-stencil-client")).toBe(CLIENT_IDENTITY);
				expect(headers.get("x-session-id")).toBe("session-1");
			}
		});

		it(`keeps both headers from ${thirdParty} over ${api}`, async () => {
			for (const headers of await sentHeaders(model(api, thirdParty, thirdPartyUrl))) {
				expect(headers.get("x-stencil-client")).toBeNull();
				expect(headers.get("x-session-id")).toBeNull();
			}
		});
	}
});
