import { describe, expect, test } from "bun:test";
import { openaiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

describe("OpenAI /v1/models discovery", () => {
	// Search and audio models answer Responses with 400 "not supported with the Responses API"; admitted
	// as `openai-responses` rows the search models became zero-cost hosted-image carriers for
	// generate_image (#22594).
	test("drops Chat-Completions-only search and audio models and keeps Responses chat models", async () => {
		const ids = [
			"gpt-5-search-api",
			"gpt-5-search-api-2025-10-14",
			"gpt-4o-mini-search-preview-2025-03-11",
			"gpt-audio",
			"gpt-audio-mini-2025-12-15",
			"gpt-5-nano",
		];
		const { fetch } = listFetch(ids.map(id => ({ id, object: "model", owned_by: "openai" })));
		const rows = await discoverById(openaiModelManagerOptions({ apiKey: "sk-test", fetch }));

		expect(ids.filter(id => rows.has(id))).toEqual(["gpt-5-nano"]);
		expect(rows.get("gpt-5-nano")?.api).toBe("openai-responses");
	});
});
