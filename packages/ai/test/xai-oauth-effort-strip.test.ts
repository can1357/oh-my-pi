import { describe, expect, test } from "bun:test";
import { buildParams, type OpenAIResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { assistantMessage } from "./helpers/uai2";

const params = (provider: string, id: string, options?: OpenAIResponsesOptions, context?: Context) =>
	buildParams(
		getBundledModel<"openai-responses">(provider, id),
		context ?? { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
		options,
		undefined,
	).params;

describe("xAI Responses reasoning payload (regression)", () => {
	test("xai-oauth/grok-4.5 leaves reasoning unset when no reasoning was requested", () => {
		const body = params("xai-oauth", "grok-4.5");
		expect(body.reasoning).toBeUndefined();
		expect(body.include).toContain("reasoning.encrypted_content");
	});

	test.each(["xai-oauth", "xai"])(
		"%s/grok-4.5 omits the unsupported reasoning summary and clamps minimal to low",
		provider => {
			const high = params(provider, "grok-4.5", { reasoning: Effort.High });
			expect(high.reasoning).toEqual({ effort: "high" });
			expect(high.include).toContain("reasoning.encrypted_content");
			expect(params(provider, "grok-4.5", { reasoning: Effort.Minimal }).reasoning).toEqual({ effort: "low" });
		},
	);

	test.each([
		["grok-4.5", { reasoning: Effort.High }],
		["grok-2", {}],
	])("paid xai/%s omits presence_penalty but keeps temperature", (id, options) => {
		const body = params("xai", id, { ...options, presencePenalty: 0.4, temperature: 0.2 });
		expect(body).not.toHaveProperty("presence_penalty");
		expect(body.temperature).toBe(0.2);
	});

	test.each(["xai-oauth", "xai"])("%s/grok-4.5 replays encrypted reasoning on the next turn", provider => {
		const reasoning = { type: "reasoning", id: "rs_xai_next_turn", encrypted_content: "enc_next_turn" };
		const turn = assistantMessage(
			[
				{ type: "thinking", thinking: "internal plan", thinkingSignature: JSON.stringify(reasoning) },
				{ type: "text", text: "done" },
			],
			{ api: "openai-responses", provider, model: "grok-4.5", stopReason: "stop", timestamp: 1 },
		);
		const body = params(provider, "grok-4.5", undefined, {
			messages: [
				{ role: "user", content: "first", timestamp: 0 },
				turn,
				{ role: "user", content: "continue", timestamp: 2 },
			],
		});
		expect(body.include).toContain("reasoning.encrypted_content");
		expect(body.input).toEqual(expect.arrayContaining([reasoning]));
	});

	test("xai-oauth/grok-4.6 sends reasoning.effort xhigh and omits max", () => {
		expect(params("xai-oauth", "grok-4.6", { reasoning: Effort.XHigh }).reasoning).toEqual({ effort: "xhigh" });
		expect(getSupportedEfforts(getBundledModel("xai-oauth", "grok-4.6"))).not.toContain(Effort.Max);
	});
});
