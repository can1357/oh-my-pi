import { describe, expect, test } from "bun:test";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "../../catalog/src/effort";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { userMessage } from "./helpers/uai7";

const context: Context = { messages: [userMessage("hello")] };

function bundled(id: string): Model<"openai-completions"> {
	const model = getBundledModels("mittwald").find(row => row.id === id);
	if (!model) throw new Error(`mittwald seed ${id} missing`);
	return model as Model<"openai-completions">;
}

async function outgoingBody(
	id: string,
	options: { reasoning?: Effort; disableReasoning?: boolean },
): Promise<Record<string, unknown>> {
	const model = bundled(id);
	const bodies: Record<string, unknown>[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
		const chunk = JSON.stringify({
			id: "chatcmpl-mittwald",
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
	await streamOpenAICompletions(model, context, { apiKey: "mw-test-key", fetch, ...options }).result();
	const body = bodies[0];
	if (!body) throw new Error("request was not captured");
	return body;
}

describe("mittwald reasoning wire contract", () => {
	test("Qwen3.8 sends its effort nested and never a top-level enable_thinking", async () => {
		const body = await outgoingBody("Qwen3.8-27B-NVFP4", { reasoning: Effort.Low });
		expect(body.chat_template_kwargs).toMatchObject({ enable_thinking: true, reasoning_effort: "low" });
		expect(body).not.toHaveProperty("enable_thinking");
		expect(body).not.toHaveProperty("reasoning_effort");
	});

	test("Qwen3.8 is switched off with the nested toggle", async () => {
		const body = await outgoingBody("Qwen3.8-27B-NVFP4", { disableReasoning: true });
		expect(body.chat_template_kwargs).toMatchObject({ enable_thinking: false });
		expect(body).not.toHaveProperty("enable_thinking");
		expect(body).not.toHaveProperty("reasoning_effort");
	});

	test("Qwen3.6 is a toggle: nested enable_thinking, no effort", async () => {
		const on = await outgoingBody("Qwen3.6-35B-A3B-FP8", { reasoning: Effort.High });
		expect(on.chat_template_kwargs).toMatchObject({ enable_thinking: true });
		expect(on.chat_template_kwargs).not.toHaveProperty("reasoning_effort");
		expect(on).not.toHaveProperty("enable_thinking");
		const off = await outgoingBody("Qwen3.6-35B-A3B-FP8", { disableReasoning: true });
		expect(off.chat_template_kwargs).toMatchObject({ enable_thinking: false });
		expect(off).not.toHaveProperty("enable_thinking");
	});

	test("Qwen3.5-0.8B opts in through the nested toggle", async () => {
		const on = await outgoingBody("Qwen3.5-0.8B", { reasoning: Effort.High });
		expect(on.chat_template_kwargs).toMatchObject({ enable_thinking: true });
		expect(on).not.toHaveProperty("enable_thinking");
	});

	test("Qwen4 sends the top-level effort and none for off", async () => {
		const low = await outgoingBody("Qwen4-35B-A3B-NVFP4", { reasoning: Effort.Low });
		expect(low.reasoning_effort).toBe("low");
		expect(low).not.toHaveProperty("enable_thinking");
		const off = await outgoingBody("Qwen4-35B-A3B-NVFP4", { disableReasoning: true });
		expect(off.reasoning_effort).toBe("none");
	});

	test("DeepSeek and Kolibri send their effort nested", async () => {
		const deepseek = await outgoingBody("DeepSeek-V4.1-Flash-1214", { reasoning: Effort.Max });
		expect(deepseek.chat_template_kwargs).toMatchObject({ reasoning_effort: "max" });
		expect(deepseek).not.toHaveProperty("reasoning_effort");
		const kolibri = await outgoingBody("Kolibri-1.1", { reasoning: Effort.Medium });
		expect(kolibri.chat_template_kwargs).toMatchObject({ reasoning_effort: "medium" });
		const off = await outgoingBody("Kolibri-1.1", { disableReasoning: true });
		expect(off.chat_template_kwargs).toMatchObject({ enable_thinking: false });
	});

	test("gpt-oss keeps the top-level effort", async () => {
		const body = await outgoingBody("gpt-oss-120b", { reasoning: Effort.High });
		expect(body.reasoning_effort).toBe("high");
		expect(body).not.toHaveProperty("chat_template_kwargs");
	});
});
