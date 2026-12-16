// AMD Token Lab's Qwen templates take reasoning_effort, each from its own vocabulary: Qwen3.8
// none/low/medium/xhigh (it answers 400 for `high`), Qwen4 none/low/high/xhigh.
import { expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { scriptedChat } from "./helpers/uai7";

const model = (id: string) => getBundledModel("amd-tokenlab", id) as Model<"openai-completions">;

// A session's level clamps to the model's ladder before the request is built.
const at = (id: string, level: Effort) => ({ reasoning: clampThinkingLevelForModel(model(id), level) });

it.each([
	["Qwen3.8-27B", "high", at("Qwen3.8-27B", Effort.High), "medium"],
	["Qwen3.8-27B", "off", { disableReasoning: true }, "none"],
	["Qwen4-35B-A3B", "high", at("Qwen4-35B-A3B", Effort.High), "high"],
	// Off the ladder: medium climbs down to low, max caps at xhigh.
	["Qwen4-35B-A3B", "medium", at("Qwen4-35B-A3B", Effort.Medium), "low"],
	["Qwen4-35B-A3B", "max", at("Qwen4-35B-A3B", Effort.Max), "xhigh"],
	["Qwen4-35B-A3B", "off", { disableReasoning: true }, "none"],
] as const)("%s at %s sends reasoning_effort %p and no Qwen template switch", async (id, _level, options, effort) => {
	const { url, payload, result } = await scriptedChat(model(id), { apiKey: "tl-key", ...options });
	expect(result.stopReason).toBe("stop");
	expect(url).toBe("https://api.tokenlab.amd.com/v1/chat/completions");
	expect(payload).toMatchObject({ model: id, reasoning_effort: effort });
	for (const field of ["enable_thinking", "chat_template_kwargs", "thinking"]) {
		expect(payload).not.toHaveProperty(field);
	}
});
