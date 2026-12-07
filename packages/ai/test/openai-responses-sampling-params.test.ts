import { describe, expect, it } from "bun:test";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureRequest } from "./helpers/tai4";

const ctx: Context = { systemPrompt: ["hi"], messages: [{ role: "user", content: "ping", timestamp: 1 }] };

describe("openai-responses sampling-param gating (#5606)", () => {
	it.each([
		["openai", "gpt-5", false],
		["github-copilot", "gpt-5.6-luna", false],
		["openai", "gpt-4o-mini", true],
	] as const)("%s/%s respects model support without sending non-standard top_k", async (provider, id, supported) => {
		const model = getBundledModel(provider, id) as Model<"openai-responses">;
		const body = await captureRequest(model, ctx, { temperature: 0, topP: 0.8, topK: 40 });
		expect(body).not.toHaveProperty("top_k");
		if (supported) {
			expect(body).toMatchObject({ temperature: 0, top_p: 0.8 });
		} else {
			expect(body).not.toHaveProperty("temperature");
			expect(body).not.toHaveProperty("top_p");
		}
	});

	it("disables native reasoning with effort none when an external scratchpad replaces it", async () => {
		const body = await captureRequest(getBundledModel("openai", "gpt-5") as Model<"openai-responses">, ctx, {
			temperature: 0,
			forceReasoningOff: true,
		});
		expect(body.reasoning).toEqual({ effort: "none" });
	});
});
