import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveResponsesWebSocketPreference as prefer } from "@oh-my-pi/pi-catalog/compat/responses-websocket";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

const responses = (overrides: Partial<ModelSpec<Api>> = {}) =>
	buildModel({
		...spec("openai-responses", "openai", "gpt-5.4", { baseUrl: "https://api.openai.com/v1" }),
		...overrides,
	});

describe("standard Responses WebSocket catalog policy", () => {
	test("supported official models stay on SSE until opted in; an explicit false always wins", () => {
		const model = responses();
		expect([prefer(model), prefer(model, true)]).toEqual([false, true]);
		const optedIn = responses({ preferWebsockets: true });
		expect([prefer(optedIn), prefer(optedIn, false)]).toEqual([true, false]);
		expect(prefer(responses({ preferWebsockets: false }), true)).toBe(false);
	});

	test.each<Partial<ModelSpec<Api>>>([
		{ provider: "unknown-gateway" },
		{ provider: "github-copilot" },
		{ provider: "openrouter" },
		{ provider: "openrouter", api: "openrouter" },
		{ api: "openai-completions" },
		{ api: "openai-codex-responses" },
	])("cannot opt %p into WebSockets without an enabling rule", overrides => {
		const model = responses({ ...overrides, preferWebsockets: true });
		expect([prefer(model, false), prefer(model), prefer(model, true)]).toEqual([false, false, false]);
	});

	test("inherits providerType policy only in its declared API scope", () => {
		const scoped = { provider: "custom-openai", providerType: "openai" } as const;
		const gateway = responses({ ...scoped, baseUrl: "https://gateway.example/v1" });
		expect([prefer(gateway), prefer(gateway, true), prefer({ ...gateway, preferWebsockets: true })]).toEqual([
			false,
			true,
			true,
		]);
		for (const api of ["openai-completions", "openai-codex-responses"] as const) {
			expect(prefer(responses({ ...scoped, api }), true)).toBe(false);
		}
		expect(prefer(responses({ provider: "custom-copilot", providerType: "github-copilot" }), true)).toBe(false);
	});
});
