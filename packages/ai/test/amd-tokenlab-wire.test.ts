// AMD Token Lab's Qwen3.8 template takes reasoning_effort none/low/medium/xhigh and answers 400 for `high`.
import { expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { scriptedChat } from "./helpers/uai7";

const qwen = getBundledModel("amd-tokenlab", "Qwen3.8-27B") as Model<"openai-completions">;

it.each([
	// A session at `high` clamps to the model's ladder before the request is built.
	["high", { reasoning: clampThinkingLevelForModel(qwen, Effort.High) }, "medium"],
	["off", { disableReasoning: true }, "none"],
] as const)(
	"Qwen3.8-27B at %s sends reasoning_effort %p and no Qwen template switch",
	async (_level, options, effort) => {
		const { url, payload, result } = await scriptedChat(qwen, { apiKey: "tl-key", ...options });
		expect(result.stopReason).toBe("stop");
		expect(url).toBe("https://api.tokenlab.amd.com/v1/chat/completions");
		expect(payload).toMatchObject({ model: "Qwen3.8-27B", reasoning_effort: effort });
		for (const field of ["enable_thinking", "chat_template_kwargs", "thinking"]) {
			expect(payload).not.toHaveProperty(field);
		}
	},
);
