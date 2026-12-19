import { describe, expect, it } from "bun:test";
import type { Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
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

	it("sends advertised top_k, min_p, and penalties when temperature is off", async () => {
		const bundled = getBundledModel("openai", "gpt-4o-mini") as Model<"openai-responses">;
		const { compat: _resolved, compatConfig: _authored, ...rest } = bundled;
		const model = buildModel({
			...rest,
			id: "example-lab/extensions-only",
			provider: "openzoo",
			baseUrl: "http://localhost:8402/v1",
			api: "openai-responses",
			compat: {
				supportsSamplingParams: false,
				supportsTopK: true,
				supportsMinP: true,
				supportsPenaltyAndStopParams: true,
			},
		} as ModelSpec<"openai-responses">);
		const body = await captureRequest(model, ctx, {
			temperature: 0.2,
			topP: 0.9,
			topK: 40,
			minP: 0.05,
			presencePenalty: 0.1,
			repetitionPenalty: 1.1,
		});
		expect(body.temperature).toBeUndefined();
		expect(body.top_p).toBeUndefined();
		expect(body.top_k).toBe(40);
		expect(body.min_p).toBe(0.05);
		expect(body.presence_penalty).toBe(0.1);
		expect(body.repetition_penalty).toBe(1.1);
		expect(body).not.toHaveProperty("frequency_penalty");
	});
});
