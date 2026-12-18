import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { primalabsModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { userMessage } from "./helpers/uai7";

const CHAT = "/v1/chat/completions";
const context: Context = { messages: [userMessage("hello")] };

function asCompletionsModel(model: Model | undefined, id: string): Model<"openai-completions"> {
	if (!model) throw new Error(`primalabs model ${id} missing`);
	if (model.api !== "openai-completions") throw new Error(`primalabs model ${id} uses ${model.api}`);
	return model as Model<"openai-completions">;
}

function bundled(id: string): Model<"openai-completions"> {
	return asCompletionsModel(
		getBundledModels("primalabs").find(row => row.id === id),
		id,
	);
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

/** Discover one model from a roster row shaped like the live `/v1/models` entries. */
async function discovered(id: string, accepted: string[]): Promise<Model<"openai-completions">> {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-primalabs-"));
	const row = {
		id,
		object: "model",
		context_length: 1048576,
		max_output_tokens: 1048576,
		input_modalities: ["text"],
		supported_endpoints: [CHAT],
		supports_function_calling: true,
		supports_reasoning: true,
		reasoning_effort_accepted: { [CHAT]: accepted },
	};
	const fetch: FetchImpl = async () =>
		new Response(JSON.stringify({ object: "list", data: [row] }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	const { models } = await resolveProviderModels(
		{
			...primalabsModelManagerOptions({ apiKey: "pl-key", fetch }),
			cacheDbPath: path.join(tempDir, "models.db"),
		},
		"online",
	);
	return asCompletionsModel(
		models.find(model => model.id === id),
		id,
	);
}

async function outgoingBody(
	model: Model<"openai-completions">,
	options: { disableReasoning: boolean },
): Promise<Record<string, unknown>> {
	const bodies: unknown[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
		const chunk = JSON.stringify({
			id: "chatcmpl-primalabs",
			object: "chat.completion.chunk",
			created: 0,
			model: model.id,
			// A reply with content, so the stream is not retried as empty.
			choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
		});
		return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	await streamOpenAICompletions(model, context, { apiKey: "pl-test-key", fetch, ...options }).result();
	expect(bodies).toHaveLength(1);
	const body = bodies[0];
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new Error("captured request body is not a JSON object");
	}
	return body as Record<string, unknown>;
}

describe("PrimaLabs reasoning wire contract", () => {
	test("turning reasoning off sends the top-level `none` effort the endpoint accepts", async () => {
		const body = await outgoingBody(bundled("primalabs-ai/DeepSeek-V4.1-Flash-1017"), { disableReasoning: true });
		expect(body.reasoning_effort).toBe("none");
		expect(body).not.toHaveProperty("chat_template_kwargs");
	});

	test("a row that omits `none` never receives it when reasoning is turned off", async () => {
		const model = await discovered("primalabs-ai/Kimi-K3.1-Pro", ["low", "high"]);
		const body = await outgoingBody(model, { disableReasoning: true });
		expect(body.reasoning_effort).toBe("low");
	});
});
