import { expect, test } from "bun:test";
import { vllmModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

test("lights up the reasoning dial for Qwen 3.8+ despite silent /v1/models metadata", async () => {
	// vLLM never advertises reasoning; without the id-based upgrade a served Qwen3.8 loses its effort dial.
	const { fetch } = listFetch([
		{ id: "qwen3.8-27b", max_model_len: 262144 },
		{ id: "qwen2.5-coder-7b", max_model_len: 131072 },
	]);
	const models = await discoverById(vllmModelManagerOptions({ fetch }));
	expect(models.get("qwen3.8-27b")).toMatchObject({
		provider: "vllm",
		api: "openai-completions",
		reasoning: true,
		contextWindow: 262144,
	});
	// Older Qwen generations keep the wire's silence: no reasoning evidence either way.
	expect(models.get("qwen2.5-coder-7b")?.reasoning).toBeUndefined();
});
