/**
 * Issue #18673: NanoGPT publishes a model's thinking route as a separate `<id>:thinking` row, so its
 * base row carries `reasoning: false`. When that base row wins the global reference on limits, a
 * same-id row from another provider keeps its own `reasoning: true` only if the reference's
 * provider also lists a `:thinking` sibling.
 */
import { expect, it } from "bun:test";
import { applyGlobalModelsDevFallback } from "../scripts/generate-models";
import type { Api, ModelSpec } from "../src/types";
import { spec } from "./helpers/ucatalog2";

const row = (provider: string, id: string, reasoning: boolean, contextWindow = 999_999) =>
	spec("openai-completions", provider, id, { reasoning, contextWindow, maxTokens: 65_536 }) as ModelSpec<Api>;

it.each<[string, ModelSpec<Api>[], boolean]>([
	[
		"a :thinking sibling marks the winning base reasoning-capable",
		[
			row("nanogpt", "acme/model", false, 262_144),
			row("nanogpt", "acme/model:thinking", true, 262_144),
			row("kilo", "acme/model", true, 256_000),
		],
		true,
	],
	[
		"leveled suffixes (:thinking:low) count as siblings",
		[row("nanogpt", "acme/model", false), row("nanogpt", "acme/model:thinking:low", true)],
		true,
	],
	[
		"another provider's :thinking sibling does not promote the base",
		[row("nanogpt", "acme/model", false), row("other", "acme/model:thinking", true)],
		false,
	],
])("%s (#18673)", (_label, modelsDev, reasoning) => {
	const [live] = applyGlobalModelsDevFallback([row("nvidia", "acme/model", true, 262_144)], modelsDev);
	expect(live.reasoning).toBe(reasoning);
});
