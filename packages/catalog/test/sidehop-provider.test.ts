import { describe, expect, test } from "bun:test";
import { sidehopModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

// Mirrors live `api.sidehop.com/v1/models` rows; `sidehop-test-` ids are never bundled.
const CHAT_ROW = {
	id: "sidehop-test-chat",
	object: "model",
	owned_by: "Z.ai",
	context_length: 1048576,
	pricing: { input: 0.35, output: 1.4, unit: "USD per 1M tokens" },
	endpoint: "/v1/chat/completions",
	capabilities: { tool_calls: true, streaming: true },
};

describe("Sidehop provider discovery", () => {
	test("maps context, pricing, and tool support, and keeps only chat rows", async () => {
		const { fetch, calls } = listFetch([
			CHAT_ROW,
			{ ...CHAT_ROW, id: "sidehop-test-no-tools", capabilities: { tool_calls: false, streaming: true } },
			{ ...CHAT_ROW, id: "sidehop-test-decisions", endpoint: "/v1/decisions" },
			{ id: "sidehop-test-bare", object: "model", owned_by: "Sidehop" },
		]);
		const models = await discoverById(sidehopModelManagerOptions({ apiKey: "sk-sidehop-test", fetch }));

		expect(calls[0]).toMatchObject({
			url: "https://api.sidehop.com/v1/models",
			authorization: "Bearer sk-sidehop-test",
		});
		expect(models.get("sidehop-test-chat")).toMatchObject({
			provider: "sidehop",
			api: "openai-completions",
			baseUrl: "https://api.sidehop.com/v1",
			supportsTools: true,
			contextWindow: 1048576,
			cost: { input: 0.35, output: 1.4, cacheRead: 0, cacheWrite: 0 },
		});
		expect(models.get("sidehop-test-no-tools")?.supportsTools).toBe(false);
		// Non-chat rows (the decisions endpoint) are not chat models.
		expect(models.has("sidehop-test-decisions")).toBe(false);
		// A metadata-less row invents no prices or tool support.
		const bare = models.get("sidehop-test-bare");
		expect(bare).toMatchObject({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
		expect(bare?.supportsTools).toBeUndefined();
	});
});
