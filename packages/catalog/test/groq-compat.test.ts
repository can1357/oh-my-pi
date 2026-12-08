import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { spec } from "./helpers/ucatalog2";

// Groq validates request properties strictly: `reasoning_content` on an assistant turn and Qwen's
// `enable_thinking` both answer 400 "property ... is unsupported".
const discovered = (id: string, reasoning: boolean) =>
	spec("openai-completions", "groq", id, { baseUrl: "https://api.groq.com/openai/v1", reasoning });
const NO_REPLAY = { requiresReasoningContentForToolCalls: false };
const QWEN_EFFORT = { thinkingFormat: "openai", reasoningDisableMode: "none-effort" };

describe("Groq wire compat", () => {
	it("never replays reasoning_content on Kimi tool-call turns, unlike other hosts", () => {
		expect(getBundledModel("groq", "moonshotai/kimi-k2-instruct").compat).toMatchObject(NO_REPLAY);
		expect(getBundledModel("groq", "moonshotai/kimi-k2-instruct-0905").compat).toMatchObject(NO_REPLAY);
		expect(resolveModelPolicy(discovered("moonshotai/kimi-k2-instruct-1205", false)).compat).toMatchObject(NO_REPLAY);
		expect(getBundledModel("moonshot", "kimi-k2-0905-preview").compat).toMatchObject({
			requiresReasoningContentForToolCalls: true,
		});
	});

	it("drives Qwen through reasoning_effort with only the values Groq accepts", () => {
		const qwen = getBundledModel("groq", "qwen/qwen3.8-27b");
		expect(qwen.compat).toMatchObject(QWEN_EFFORT);
		expect(qwen.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		// Documented Qwen ladder is low/medium/high; `minimal` is a 400.
		expect(resolveModelPolicy(discovered("qwen/qwen3.9-32b", true)).compat).toMatchObject(QWEN_EFFORT);
		expect(buildModel(discovered("qwen/qwen3.9-32b", true)).thinking?.efforts).toEqual([
			Effort.Low,
			Effort.Medium,
			Effort.High,
		]);
		// Qwen 3.6 takes only `default` (thinking on) or `none`.
		const qwen36 = getBundledModel("groq", "qwen/qwen3.6-27b");
		expect(qwen36.thinking).toMatchObject({ efforts: [Effort.High], effortMap: { high: "default" } });
	});
});
