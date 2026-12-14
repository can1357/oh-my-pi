import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { hopscotchModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.hopscotchlabs.ai/v1";

function rosterFetch(
	rows: Array<Record<string, unknown>>,
	calls?: Array<{ url: string; authorization: string | null }>,
): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify({ object: "list", data: rows }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as FetchImpl;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("Hopscotch provider support", () => {
	test("live discovery is authoritative and keeps the serving-provider prefix", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hopscotch-"));
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const { models } = await resolveProviderModels(
			{
				...hopscotchModelManagerOptions({
					apiKey: "hopscotch-key",
					fetch: rosterFetch(
						[{ id: "google-aistudio/gemini-4-neon", object: "model", owned_by: "google" }],
						calls,
					),
				}),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer hopscotch-key" }]);
		expect(models.map(model => model.id)).toEqual(["google-aistudio/gemini-4-neon"]);
		expect(models[0]?.provider).toBe("hopscotch");
		expect(models[0]?.baseUrl).toBe(BASE_URL);
	});

	test("a prefixed id borrows the bundled row of its model part", async () => {
		const bundled = getBundledModels("anthropic").find(model => (model.contextWindow ?? 0) > 0);
		expect(bundled).toBeDefined();
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hopscotch-"));
		const id = `anthropic-direct/${bundled!.id}`;
		const { models } = await resolveProviderModels(
			{
				...hopscotchModelManagerOptions({
					apiKey: "hopscotch-key",
					fetch: rosterFetch([{ id, object: "model", owned_by: "anthropic" }]),
				}),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		const model = models.find(candidate => candidate.id === id);
		expect(model?.provider).toBe("hopscotch");
		expect(model?.contextWindow).toBe(bundled!.contextWindow);
		expect(model?.reasoning).toBe(bundled!.reasoning);
	});
});
