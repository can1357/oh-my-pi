import { expect, it } from "bun:test";
import { fireworksNexusModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const discover = (body: unknown) =>
	fireworksNexusModelManagerOptions({
		apiKey: "fw",
		fetch: async () => Response.json(body),
	}).fetchDynamicModels!();

const row = (model: string, mode: string, input?: string, extra?: object) => ({
	id: `accounts/fireworks/models/${model}`,
	serverless_mode: mode,
	display_name: model,
	output_modalities: ["text"],
	pricing: input ? [{ sku: "LLM input tokens (uncached)", amount: input }] : [],
	...extra,
});
const priority = { service_tier: "priority" };

it("lists the plan's chat models, with each serving lane and Priority price", async () => {
	const models = await discover({
		data: [
			{ id: "firerouter/auto", kind: "router", usage_identifier: "auto" },
			row("kimi-k3p1", "priority", "3", priority),
			row("kimi-k3p1", "standard", "2"),
			row("kimi-k3p1", "ultrafast", "5", { usage_identifier: "accounts/fireworks/routers/kimi-k3p1-ultrafast" }),
			row("kimi-k3p1", "flex-spot", "1", { usage_identifier: "accounts/fireworks/routers/kimi-k3p1-flex-spot" }),
			row("glm-5p3", "standard", "1"),
			row("glm-5p3", "priority", undefined, priority),
			row("qwen3-embedding-8b", "standard", "1", { output_modalities: ["embeddings"] }),
			row("rune", "standard", "1"),
		],
	});
	expect(
		models?.map(m => [m.id, m.requestModelId, m.name, m.cost.input, m.serviceTiers, m.serviceTierCost?.priority]),
	).toEqual([
		["auto", undefined, "Nexus Auto", 0, undefined, undefined],
		["glm-5.3", "accounts/fireworks/models/glm-5p3", "glm-5p3", 1, ["priority"], undefined],
		["kimi-k3.1", "accounts/fireworks/models/kimi-k3p1", "kimi-k3p1", 2, ["priority"], 1.5],
		[
			"kimi-k3.1-ultrafast",
			"accounts/fireworks/routers/kimi-k3p1-ultrafast",
			"kimi-k3p1 (Ultrafast)",
			5,
			undefined,
			undefined,
		],
	]);
});

it("tells an empty plan from a response without a model list, which must not replace the cache", async () => {
	expect(await discover({ data: [] })).toEqual([]);
	expect(await discover({})).toBeNull();
});
