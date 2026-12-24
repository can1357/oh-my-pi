import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { lmStudioModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { discoverById, jsonFetch, withTempDir } from "./helpers/ucatalog2";

const v1List = (...ids: string[]) => ({ data: ids.map(id => ({ id, object: "model" })) });

/** Discovers against a fake LM Studio answering `routes[path]`; unknown paths throw. */
async function discover(routes: Record<string, unknown>, fetch?: FetchImpl, baseUrl?: string) {
	const stub = jsonFetch(url => {
		const path = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "");
		if (!(path in routes)) throw new Error(`Unexpected URL: ${url}`);
		return routes[path];
	});
	return discoverById(lmStudioModelManagerOptions({ baseUrl, fetch: fetch ?? stub.fetch }));
}

describe("lm studio local provider discovery", () => {
	test("reads native metadata: VLM image input and the loaded context window over the architectural maximum", async () => {
		const models = await discover({
			"/v1/models": v1List("qwen/qwen3.6-27b", "plain-llm", "loaded-small", "unloaded"),
			"/api/v0/models": {
				data: [
					{ id: "qwen/qwen3.6-27b", type: "vlm", capabilities: ["tool_use"], max_context_length: 262144 },
					{ id: "plain-llm", type: "llm" },
					{
						id: "loaded-small",
						type: "llm",
						state: "loaded",
						max_context_length: 262144,
						loaded_context_length: 81920,
					},
					{
						id: "unloaded",
						type: "llm",
						state: "not-loaded",
						max_context_length: 262144,
						loaded_context_length: null,
					},
				],
			},
		});
		expect(Object.fromEntries(models)).toMatchObject({
			"qwen/qwen3.6-27b": { input: ["text", "image"], contextWindow: 262144 },
			"plain-llm": { input: ["text"] },
			"loaded-small": { contextWindow: 81920 },
			unloaded: { contextWindow: 262144 },
		});
	});

	test("routes v1-listed decision models to the Decisions runner as judges", async () => {
		// `/v1/models` lists decision models beside chat models with nothing to tell them apart.
		const decision = (
			key: string,
			decision_type: string,
			has_vision_adapter: boolean,
			id: string,
			context_length: number,
		) => ({
			type: "decision",
			key,
			max_context_length: 262144,
			decision_type,
			has_vision_adapter,
			loaded_instances: [{ id, config: { context_length } }],
		});
		const models = await discover({
			"/v1/models": v1List("d1-omni-600m", "kev-0.8b:2", "plain-llm"),
			"/api/v0/models": { data: [{ id: "plain-llm", type: "llm", max_context_length: 32768 }] },
			"/api/v1/models": {
				models: [
					decision("d1-omni-600m", "lfm2-d1-omni", true, "d1-omni-600m", 8192),
					decision("kev-0.8b", "kev", false, "kev-0.8b:2", 4096),
					{ type: "llm", key: "plain-llm", max_context_length: 32768, capabilities: { vision: false } },
				],
			},
		});
		expect([...models.values()].map(m => [m.id, m.api, m.kind, m.input, m.contextWindow])).toEqual([
			["d1-omni-600m", "openai-decisions", "judge", ["text", "image"], 8192],
			["kev-0.8b:2", "openai-decisions", "judge", ["text"], 4096],
			["plain-llm", "openai-completions", undefined, ["text"], 32768],
		]);
	});

	test("falls back to the OpenAI-compatible catalog when native metadata hangs", async () => {
		let nativeAborted = false;
		let catalogStartedBeforeAbort = false;
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/v0/models")) {
				const pending = Promise.withResolvers<Response>();
				const abort = () => {
					nativeAborted = true;
					pending.reject(new DOMException("Aborted", "AbortError"));
				};
				if (init?.signal?.aborted) abort();
				else init?.signal?.addEventListener("abort", abort, { once: true });
				return pending.promise;
			}
			if (url === "http://127.0.0.1:11434/v1/models") {
				catalogStartedBeforeAbort = !nativeAborted;
				return Response.json(v1List("omlx-model"));
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const models = await discover({}, fetch, "http://127.0.0.1:11434/v1");
		expect(catalogStartedBeforeAbort).toBe(true);
		expect(nativeAborted).toBe(true);
		expect(models.get("omlx-model")?.input).toEqual(["text"]);
	});

	test("a refresh drops cached media inputs when the same id now serves a text-only checkpoint", async () => {
		let capabilities = ["vision", "audio", "video"];
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url.endsWith("/api/v0/models")) {
				return Response.json({ data: [{ id: "local/omni", type: "llm", capabilities }] });
			}
			if (url.endsWith("/v1/models") && !url.includes("/api/")) return Response.json(v1List("local/omni"));
			return Response.json({ models: [] });
		};
		await withTempDir(async dir => {
			const resolve = async () =>
				(
					await resolveProviderModels(
						{ ...lmStudioModelManagerOptions({ fetch }), cacheDbPath: path.join(dir, "models.db") },
						"online",
					)
				).models.find(model => model.id === "local/omni")?.input;
			expect(await resolve()).toEqual(["text", "image", "audio", "video"]);
			capabilities = [];
			expect(await resolve()).toEqual(["text"]);
		});
	});
});
