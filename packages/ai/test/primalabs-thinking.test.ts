import { describe, expect, test } from "bun:test";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { userMessage } from "./helpers/uai7";

const context: Context = { messages: [userMessage("hello")] };

function bundled(id: string): Model<"openai-completions"> {
	const model = getBundledModels("primalabs").find(row => row.id === id);
	if (!model) throw new Error(`primalabs seed ${id} missing`);
	return model as Model<"openai-completions">;
}

async function outgoingBody(id: string, options: { disableReasoning: boolean }): Promise<Record<string, unknown>> {
	const model = bundled(id);
	const bodies: Record<string, unknown>[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
		const chunk = JSON.stringify({
			id: "chatcmpl-primalabs",
			object: "chat.completion.chunk",
			created: 0,
			model: model.id,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		});
		return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	await streamOpenAICompletions(model, context, { apiKey: "pl-test-key", fetch, ...options }).result();
	const body = bodies[0];
	if (!body) throw new Error("request was not captured");
	return body;
}

describe("PrimaLabs reasoning wire contract", () => {
	test("turning reasoning off sends the top-level `none` effort the endpoint accepts", async () => {
		const body = await outgoingBody("primalabs-ai/DeepSeek-V4.1-Flash-1017", { disableReasoning: true });
		expect(body.reasoning_effort).toBe("none");
		expect(body).not.toHaveProperty("chat_template_kwargs");
	});
});
