import { describe, expect, it } from "bun:test";
import type { Api, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { applyCanonicalLimitFallback } from "../scripts/generated-policies";
import { spec } from "./helpers/ucatalog2";

const row = (provider: Provider, id: string, contextWindow: number | null, maxTokens: number | null, input = 1) =>
	spec("openai-completions", provider, id, {
		contextWindow,
		maxTokens,
		cost: { input, output: input, cacheRead: 0, cacheWrite: 0 },
	});
type Limits = [number | null, number | null];

describe("applyCanonicalLimitFallback", () => {
	// Each case: rows, then the [provider, id] whose limits are checked after the fallback.
	it.each<[string, ModelSpec<Api>[], Provider, string, Limits]>([
		[
			"fills a proxy's null maxTokens, keeping its provider-supplied context",
			[row("openai", "gpt-5.4-mini", 400000, 128000), row("venice", "openai-gpt-54-mini", 400000, null)],
			"venice",
			"openai-gpt-54-mini",
			[400000, 128000],
		],
		[
			"fills both null limits",
			[row("openai", "gpt-5.4-pro", 1050000, 128000), row("venice", "openai-gpt-54-pro", null, null)],
			"venice",
			"openai-gpt-54-pro",
			[1050000, 128000],
		],
		[
			"never sources limits from zero-cost xai-oauth subscription entries",
			[
				row("xai-oauth", "grok-4.3", 2000000, 1000000, 0),
				row("xai", "grok-4.3", 1000000, 30000),
				row("aimlapi", "x-ai/grok-4-3", null, null),
			],
			"aimlapi",
			"x-ai/grok-4-3",
			[1000000, 30000],
		],
		[
			"fills across org-namespace variance via the bare model segment",
			[row("groq", "qwen/qwen3-32b", 131072, 40960), row("aimlapi", "alibaba/qwen3-32b", null, null)],
			"aimlapi",
			"alibaba/qwen3-32b",
			[131072, 40960],
		],
		[
			"leaves holes null without a canonical reference",
			[row("custom", "bespoke-xyz", null, null)],
			"custom",
			"bespoke-xyz",
			[null, null],
		],
		[
			// The Provider API omits the limit; verified corrections arrive through KDL, never this fallback.
			"keeps a Command Code null limit when a canonical peer reports one",
			[row("commandcode", "mystery-model", null, null), row("openai", "mystery-model", 400000, 128000)],
			"commandcode",
			"mystery-model",
			[null, null],
		],
		[
			"clamps maxTokens to a smaller provider contextWindow",
			[row("deepseek", "deepseek-flash", 1000000, 384000), row("yolo-auto", "deepseek-flash-v4", 131072, null)],
			"yolo-auto",
			"deepseek-flash-v4",
			[131072, 131072],
		],
	])("%s", (_label, models, provider, id, limits) => {
		applyCanonicalLimitFallback(models);
		const model = models.find(m => m.provider === provider && m.id === id);
		expect([model?.contextWindow, model?.maxTokens]).toEqual(limits);
	});
});
