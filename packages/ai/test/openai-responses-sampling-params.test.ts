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
	] as const)("%s/%s forwards temperature: %p", async (provider, id, supported) => {
		const model = getBundledModel(provider, id) as Model<"openai-responses">;
		expect(model.compat.supportsSamplingParams).toBe(supported);
		const body = await captureRequest(model, ctx, { temperature: 0 });
		if (supported) expect(body.temperature).toBe(0);
		else expect(body).not.toHaveProperty("temperature");
	});

	it("disables native reasoning with effort none when an external scratchpad replaces it", async () => {
		const body = await captureRequest(getBundledModel("openai", "gpt-5") as Model<"openai-responses">, ctx, {
			temperature: 0,
			forceReasoningOff: true,
		});
		expect(body.reasoning).toEqual({ effort: "none" });
	});
});
