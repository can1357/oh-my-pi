// Alibaba DashScope speaks top-level `enable_thinking`. Strict-schema hosts (`additionalProperties: false`)
// reject it with a 400, so the `qwen` id pattern must not pick the DashScope format regardless of host.
import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { jsonFetch, spec } from "./helpers/ucatalog2";

const qwen = (provider: string, baseUrl: string, id = "qwen3-6-35b-a3b") =>
	spec("openai-completions", provider, id, { baseUrl, reasoning: true });

/** The JSON body a Chat Completions stream sends for `model` with the given reasoning options. */
async function captureBody(
	model: Model<"openai-completions">,
	options: { reasoning?: "high"; disableReasoning?: boolean },
) {
	const { fetch, calls } = jsonFetch(
		() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
	);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }] };
	for await (const _ of streamOpenAICompletions(model, context, { apiKey: "test", ...options, fetch })) {
		// drain
	}
	return JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
}

describe("Qwen thinking format per host", () => {
	// DashScope keeps top-level enable_thinking; NVIDIA NIM accepts the vLLM `chat_template_kwargs` convention;
	// Venice drives reasoning via `reasoning_effort`, detected by baseUrl even under a custom provider id.
	it.each([
		["alibaba-coding-plan", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-6-35b-a3b", "qwen"],
		["nvidia", "https://integrate.api.nvidia.com/v1", "qwen/qwen3.5-397b-a17b", "qwen-chat-template"],
		["venice", "https://api.venice.ai/api/v1", "qwen3-6-35b-a3b", "openai"],
		["custom", "https://api.venice.ai/api/v1", "qwen3-6-35b-a3b", "openai"],
	] as const)("%s at %s resolves %s to %s", (provider, baseUrl, id, thinkingFormat) => {
		expect(resolveModelPolicy(qwen(provider, baseUrl, id)).compat.thinkingFormat).toBe(thinkingFormat);
	});

	it("Fireworks uses reasoning_effort with the lowest effort as off", () => {
		const { compat } = resolveModelPolicy(qwen("fireworks", "https://api.fireworks.ai/inference/v1", "qwen3.7-plus"));
		expect(compat).toMatchObject({ thinkingFormat: "openai", reasoningDisableMode: "lowest-effort" });
	});

	it("NVIDIA emits chat_template_kwargs.enable_thinking, never top-level enable_thinking, on the wire", async () => {
		const model = getBundledModel<"openai-completions">("nvidia", "qwen/qwen3.5-397b-a17b");
		expect(model).toMatchObject({ baseUrl: "https://integrate.api.nvidia.com/v1", reasoning: true });
		expect(model.compatConfig?.thinkingFormat).toBeUndefined();
		const body = await captureBody(model, { reasoning: "high" });
		expect(body.enable_thinking).toBeUndefined();
		expect(body.chat_template_kwargs).toEqual({ enable_thinking: true });
	});

	it("Venice emits reasoning_effort when on and its explicit disable flag when off", async () => {
		const bundled = getBundledModel<"openai-completions">("venice", "qwen3-6-35b-a3b");
		const venice = { include_venice_system_prompt: false };
		const model = { ...bundled, compat: { ...bundled.compat, extraBody: { venice_parameters: venice } } };
		expect(model.compat).toMatchObject({ thinkingFormat: "openai", reasoningDisableMode: "venice-disable-thinking" });
		expect(model.thinking?.efforts).toEqual([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High]);

		const on = await captureBody(model, { reasoning: "high" });
		const off = await captureBody(model, { disableReasoning: true });
		for (const body of [on, off]) {
			expect(body.enable_thinking).toBeUndefined();
			expect(body.chat_template_kwargs).toBeUndefined();
		}
		expect(on).toMatchObject({ reasoning_effort: "high", venice_parameters: venice });
		expect(off.reasoning_effort).toBeUndefined();
		expect(off.venice_parameters).toEqual({ ...venice, disable_thinking: true });
	});
});
