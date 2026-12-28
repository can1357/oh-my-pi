import { expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { captureFetch, modelFixture, sseResponse, userContext } from "./helpers/uai9";

const fireworks = modelFixture({
	id: "glm-5.2",
	api: "openai-completions",
	provider: "fireworks",
	baseUrl: "https://api.fireworks.ai/inference/v1",
	reasoning: true,
});
const openrouter = modelFixture({
	id: "z-ai/glm-5.2",
	api: "openrouter",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: true,
});

// Fireworks rejects literal `minimal` whereas OpenRouter's Responses route rejects `max`.
it.each([
	[fireworks, Effort.Max, { reasoning_effort: "max" }],
	[fireworks, Effort.High, { reasoning_effort: "high" }],
	[fireworks, Effort.Medium, { reasoning_effort: "medium" }],
	[fireworks, Effort.Minimal, { reasoning_effort: "none" }],
	[openrouter, Effort.XHigh, { reasoning: { effort: "xhigh" } }],
] as const)("uses the %s GLM-5.2 wire dialect for %s", async (model, reasoning, expected) => {
	const { fetch, requests } = captureFetch(() =>
		model === openrouter
			? sseResponse([
					{
						type: "response.completed",
						response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
					},
				])
			: sseResponse([
					{ id: "x", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
					"[DONE]",
				]),
	);
	await streamSimple(model, userContext("hi"), { apiKey: "k", fetch, reasoning }).result();
	expect(requests[0]?.body).toMatchObject(expected);
});
