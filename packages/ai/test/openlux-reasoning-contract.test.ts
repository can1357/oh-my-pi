import { describe, expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { openluxModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

/** Build a live model the way the runtime does: discovery of one OpenLux row, then `buildModel`. */
async function discoverModel(id: string, tags: string): Promise<Model<"openai-completions">> {
	const entry = {
		id,
		object: "model",
		owned_by: "custom",
		supported_endpoint_types: ["openai"],
		model_type: "对话",
		tags,
	};
	const fetch: FetchImpl = async () => Response.json({ object: "list", data: [entry], success: true });
	const [spec] = (await openluxModelManagerOptions({ apiKey: "sk-openlux", fetch }).fetchDynamicModels?.()) ?? [];
	if (!spec) throw new Error("discovery returned no OpenLux models");
	return buildModel(spec);
}

function sse(chunks: object[]): Response {
	const payload = chunks.map(
		chunk => `data: ${JSON.stringify({ object: "chat.completion.chunk", created: 0, ...chunk })}\n\n`,
	);
	return new Response(`${payload.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

async function sentBody(
	model: Model<"openai-completions">,
	options: { reasoning?: Effort; disableReasoning?: boolean },
): Promise<Record<string, unknown>> {
	let body: Record<string, unknown> = {};
	const fetch: FetchImpl = async (_input, init) => {
		body = JSON.parse(String(init?.body));
		return sse([
			{ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
		]);
	};
	await streamOpenAICompletions(model, CONTEXT, { apiKey: "sk-openlux", ...options, fetch }).result();
	return body;
}

describe("OpenLux Qwen reasoning wire contract", () => {
	// openlux.kdl keeps Qwen on the binary `enable_thinking` toggle: upstreams
	// behind OpenLux disagree on which `reasoning_effort` values they accept.
	test("a reasoning-tagged Qwen row turns thinking on with enable_thinking and sends no effort", async () => {
		const model = await discoverModel("qwen3.5-plus", "对话,思考,识图,1M");
		expect(model.reasoning).toBe(true);
		for (const effort of [Effort.Low, Effort.High]) {
			const body = await sentBody(model, { reasoning: effort });
			expect(body.model).toBe("qwen3.5-plus");
			expect({ enable_thinking: body.enable_thinking, reasoning_effort: body.reasoning_effort }).toEqual({
				enable_thinking: true,
				reasoning_effort: undefined,
			});
			expect(body.chat_template_kwargs).toBeUndefined();
		}
	});

	test("thinking-off is encoded as enable_thinking: false with no effort", async () => {
		const model = await discoverModel("qwen3.5-plus", "对话,思考,识图,1M");
		const body = await sentBody(model, { disableReasoning: true });
		expect({ enable_thinking: body.enable_thinking, reasoning_effort: body.reasoning_effort }).toEqual({
			enable_thinking: false,
			reasoning_effort: undefined,
		});
	});
});
