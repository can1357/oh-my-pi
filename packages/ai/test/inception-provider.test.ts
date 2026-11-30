import { describe, expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { expectBearerProbe, inspectPayload, loginAttempt } from "./helpers/uai9";

const mercury3 = buildModel(seedModels<"openai-completions">("inception").find(model => model.id === "mercury-3")!);
const context: Context = {
	systemPrompt: ["You are a coding assistant."],
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

describe("Inception chat requests", () => {
	test.each([
		{ options: { reasoning: Effort.Minimal }, wireEffort: "instant" },
		{ options: { reasoning: Effort.High }, wireEffort: "high" },
		{ options: { disableReasoning: true }, wireEffort: "instant" },
	])("serializes $options without unsupported OpenAI fields", async ({ options, wireEffort }) => {
		const { payload } = await inspectPayload<Record<string, unknown>>(observer =>
			streamOpenAICompletions(mercury3, context, {
				...observer,
				...options,
				apiKey: "inception-test-key",
				maxTokens: 131_072,
			}),
		);
		expect(payload?.reasoning_effort).toBe(wireEffort);
		expect(payload?.max_completion_tokens).toBe(131_072);
		expect(payload).not.toHaveProperty("max_tokens");
		expect(payload).not.toHaveProperty("store");
		expect(payload?.messages).toEqual([
			expect.objectContaining({ role: "system" }),
			expect.objectContaining({ role: "user" }),
		]);
	});
});

// /v1/models is public, so only an authenticated inference call can tell a
// bad key from a good one.
test.each([200, 401])("validates Inception keys through authenticated inference (HTTP %s)", async status => {
	const key = "inception-test-key";
	const body =
		status === 200
			? { choices: [{ index: 0, message: { role: "assistant", content: "" } }] }
			: { error: { message: "Incorrect API key provided", code: "invalid_api_key" } };
	const { login, requests } = loginAttempt("inception", key, () => Response.json(body, { status }));
	if (status === 401) await expect(login()).rejects.toThrow("Incorrect API key provided");
	else expect(await login()).toBe(key);
	expectBearerProbe(requests, "https://api.inceptionlabs.ai/v1/chat/completions", key, "POST");
	expect(requests[0].body).toMatchObject({ model: "mercury-3", max_completion_tokens: 1 });
});
