import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { stavModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.stav.ai/v1";

// Rows shaped like Stav's `GET /v1/models` (OpenRouter keys plus `stav_*` extensions).
const AUTO = {
	id: "auto",
	object: "model",
	created: 0,
	owned_by: "stav",
	name: "Smart Router",
	context_length: null,
	max_completion_tokens: null,
	pricing: null,
	architecture: { input_modalities: ["text"], output_modalities: ["text"] },
	stav_supports_thinking: null,
	stav_surfaces: ["chat", "messages", "responses"],
};
const AUTO_EEA = { ...AUTO, id: "auto:eea", name: "Smart Router (EEA)" };
const NAMED_ROUTER = { ...AUTO, id: "@acme/support", name: "Router @acme/support" };
// A Router whose limits the gateway does state keeps them.
const STATED_ROUTER = {
	...AUTO,
	id: "@acme/small",
	name: "Router @acme/small",
	context_length: 64000,
	max_completion_tokens: 8000,
};
const CHAT = {
	id: "zai-org/glm-5-3",
	object: "model",
	created: 1794299769,
	owned_by: "zai-org",
	name: "GLM 5.3",
	context_length: 202752,
	max_completion_tokens: 131072,
	// Per token, in the workspace's currency: never dollars per million.
	pricing: { currency: "NOK", prompt: "0.000006", completion: "0.000022" },
	architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
	stav_supports_thinking: true,
	stav_surfaces: ["chat", "messages", "responses"],
};
const EMBEDDING = {
	id: "baai/bge-m3",
	object: "model",
	created: 1795160211,
	owned_by: "baai",
	name: "bge-m3",
	context_length: 8192,
	max_completion_tokens: null,
	pricing: { currency: "NOK", prompt: "0.0000001", completion: "0" },
	architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] },
	stav_supports_thinking: false,
	stav_surfaces: ["embeddings"],
};

function rosterFetch(rows: object[], calls?: Array<{ url: string; authorization: string | null }>): FetchImpl {
	return async (input, init) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify({ object: "list", data: rows }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};
}

/** Fails the test if discovery reaches the network. */
const noFetch: FetchImpl = async () => {
	throw new Error("unexpected fetch");
};

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("Stav provider support", () => {
	test("discovery keeps chat rows and maps limits and capabilities", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stav-"));
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const { models } = await resolveProviderModels(
			{
				...stavModelManagerOptions({
					apiKey: "stav-key",
					fetch: rosterFetch([AUTO, AUTO_EEA, NAMED_ROUTER, STATED_ROUTER, CHAT, EMBEDDING], calls),
				}),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer stav-key" }]);
		expect(models.map(model => model.id).sort()).toEqual([
			"@acme/small",
			"@acme/support",
			"auto",
			"auto:eea",
			"zai-org/glm-5-3",
		]);

		const glm = models.find(model => model.id === "zai-org/glm-5-3");
		expect(glm?.name).toBe("GLM 5.3");
		expect(glm?.contextWindow).toBe(202752);
		expect(glm?.maxTokens).toBe(131072);
		expect(glm?.input).toEqual(["text", "image"]);
		expect(glm?.reasoning).toBe(true);

		// Routers state no limits; the KDL fallbacks fill them. Thinking follows the
		// gateway's `stav_supports_thinking`, which these rows leave unset.
		for (const id of ["auto", "auto:eea", "@acme/support"]) {
			const router = models.find(model => model.id === id);
			expect(router?.contextWindow).toBe(128_000);
			expect(router?.maxTokens).toBe(32_000);
			expect(router?.reasoning).toBe(false);
		}
		const stated = models.find(model => model.id === "@acme/small");
		expect(stated?.contextWindow).toBe(64000);
		expect(stated?.maxTokens).toBe(8000);
	});

	test("prices stay zero: Stav quotes per token in the workspace's currency", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stav-"));
		const { models } = await resolveProviderModels(
			{
				...stavModelManagerOptions({ apiKey: "stav-key", fetch: rosterFetch([AUTO, CHAT]) }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		for (const model of models) {
			expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		}
	});

	test("a second workspace key never reads the first key's cached roster", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stav-"));
		const cacheDbPath = path.join(tempDir, "shared.db");
		const first = await resolveProviderModels(
			{ ...stavModelManagerOptions({ apiKey: "key-a", fetch: rosterFetch([CHAT]) }), cacheDbPath },
			"online",
		);
		expect(first.models.map(model => model.id)).toEqual(["zai-org/glm-5-3"]);

		// Key A's roster is cached: an offline read with no network returns it.
		const cached = await resolveProviderModels(
			{ ...stavModelManagerOptions({ apiKey: "key-a", fetch: noFetch }), cacheDbPath },
			"offline",
		);
		expect(cached.models.map(model => model.id)).toEqual(["zai-org/glm-5-3"]);

		const calls: Array<{ url: string; authorization: string | null }> = [];
		const second = await resolveProviderModels(
			{ ...stavModelManagerOptions({ apiKey: "key-b", fetch: rosterFetch([AUTO], calls) }), cacheDbPath },
			"online-if-uncached",
		);
		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer key-b" }]);
		expect(second.models.map(model => model.id)).toEqual(["auto"]);
	});
});
