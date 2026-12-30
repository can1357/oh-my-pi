import { expect, test, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { aptibleModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, jsonFetch } from "./helpers/ucatalog2";

const root = "https://llm-gateway.aptible.com";

test("Aptible enriches only authorized streaming models and keeps the key off public metadata requests", async () => {
	const { fetch, calls } = jsonFetch(url => {
		if (url === `${root}/openai/v1/models`) {
			return { data: [{ id: "claude-sonnet-5" }, { id: "vector-only" }, { id: "gpt-5.4" }, { id: "kimi-k3" }] };
		}
		return {
			data: [
				{ id: "claude-opus-5", supported_modes: ["anthropic.responses_stream"] },
				{ id: "vector-only", supported_modes: ["openai.embedding"] },
				{
					id: "claude-sonnet-5",
					normalized_name: "Claude Sonnet 5",
					context_length: 750000,
					max_output_tokens: 32000,
					pricing: { prompt: "0.000002", completion: "0.000010", input_cache_read: "0.00000025" },
					supported_modes: ["anthropic.responses_stream", "openai.chat_completion_stream"],
				},
				{
					id: "gpt-5.4",
					context_length: 272000,
					supported_modes: ["openai.responses_stream", "openai.chat_completion_stream"],
				},
				{ id: "kimi-k3", supported_modes: ["openai.chat_completion_stream"] },
			],
		};
	});
	const models = await discoverById(aptibleModelManagerOptions({ apiKey: "key-a", fetch }));
	expect(Object.fromEntries(calls.map(call => [call.url, call.authorization]))).toEqual({
		[`${root}/openai/v1/models`]: "Bearer key-a",
		[`${root}/metadata/models`]: null,
	});
	expect(Object.fromEntries([...models].map(([id, model]) => [id, model.api]))).toEqual({
		"claude-sonnet-5": "anthropic-messages",
		"gpt-5.4": "openai-responses",
		"kimi-k3": "openai-completions",
	});
	expect(models.get("claude-sonnet-5")).toMatchObject({
		name: "Claude Sonnet 5",
		contextWindow: 750000,
		maxTokens: 32000,
		cost: { input: 2, output: 10, cacheRead: 0.25 },
	});
	// The class-level 1M window would delay compaction past the gateway's input limit.
	expect(buildModel(models.get("gpt-5.4")!).contextWindow).toBe(272000);
});

test("stalled public metadata cannot consume the caller's deadline and discard an authorized Aptible model", async () => {
	const caller = new AbortController();
	const stalled = Promise.withResolvers<Response>();
	const { fetch, calls } = jsonFetch(url =>
		url.endsWith("/metadata/models") ? stalled.promise : { data: [{ id: "claude-sonnet-5" }] },
	);
	vi.useFakeTimers();
	try {
		const options = aptibleModelManagerOptions({ apiKey: "key-a", fetch });
		const pending = options.fetchDynamicModels?.(caller.signal);
		vi.advanceTimersByTime(10_000);
		expect(calls.find(call => call.url.endsWith("/metadata/models"))?.init?.signal?.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
		expect(await pending).toMatchObject([{ id: "claude-sonnet-5", api: "anthropic-messages" }]);
	} finally {
		stalled.resolve(Response.json({ data: [] }));
		vi.useRealTimers();
	}
});

test("Aptible never substitutes public models for a rejected or empty key roster", async () => {
	for (const status of [401, 200]) {
		const { fetch } = jsonFetch(url =>
			url.endsWith("/metadata/models")
				? { data: [{ id: "claude-sonnet-5" }] }
				: Response.json({ data: [] }, { status }),
		);
		const options = aptibleModelManagerOptions({ apiKey: "limited", fetch });
		expect(await options.fetchDynamicModels?.()).toEqual(status === 401 ? null : []);
	}
});

test("Aptible keeps authorized chat models and excludes embeddings when public metadata fails", async () => {
	const { fetch } = jsonFetch(url =>
		url.endsWith("/metadata/models")
			? new Response(null, { status: 503 })
			: { data: [{ id: "text-embedding-3-large" }, { id: "gpt-5-search-api" }] },
	);
	const options = aptibleModelManagerOptions({ apiKey: "key-a", fetch });
	expect(await options.fetchDynamicModels?.()).toMatchObject([
		{ id: "gpt-5-search-api", api: "openai-completions", pricingStatus: "unknown" },
	]);
});
