import { expect, it } from "bun:test";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureRequest } from "./helpers/tai4";

const model = getBundledModel("openai", "gpt-4o-mini") as Model<"openai-responses">;
const ctx: Context = { systemPrompt: ["hi"], messages: [{ role: "user", content: "ping", timestamp: 1 }] };

it("sends max_output_tokens = model.maxTokens unless model.omitMaxOutputTokens is set", async () => {
	expect(model.maxTokens).toBeGreaterThan(0);
	expect((await captureRequest(model, ctx)).max_output_tokens).toBe(model.maxTokens);
	expect(await captureRequest({ ...model, omitMaxOutputTokens: true }, ctx)).not.toHaveProperty("max_output_tokens");
});
