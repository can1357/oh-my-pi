import { describe, expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { arkaneCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

type ReasoningOptions = { reasoning?: Effort; disableReasoning?: boolean };
const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const FLASH = { id: "deepseek-ai/DeepSeek-V4-Flash", name: "DeepSeek-V4-Flash" };
const QWEN = { id: "Qwen/Qwen3.6-35B-A3B", name: "Qwen3.6 35B A3B" };

/** Build a live model the way the runtime does: discovery, then `buildModel`. */
async function discoverModel(
	reasoning: unknown = { can_disable: true, enabled_by_default: true, supported_efforts: ["high", "xhigh"] },
	identity = FLASH,
): Promise<Model<"openai-completions">> {
	const entry = {
		...identity,
		object: "model",
		owned_by: "arkanecloud",
		type: "text",
		pricing: { input: 0.2, output: 0.4, cache_read: 0.05, unit: "per million tokens" },
		endpoint: "/api/v2/chat/completions",
		context_length: 1_048_576,
		max_input_tokens: 655_360,
		max_output_tokens: 393_216,
		input_modalities: ["text"],
		reasoning,
		capabilities: { tool_calling: true, image_input: false },
	};
	const fetch: FetchImpl = async () => Response.json({ object: "list", data: [entry] });
	const [spec] = (await arkaneCloudModelManagerOptions({ apiKey: "ak_test", fetch }).fetchDynamicModels?.()) ?? [];
	if (!spec) throw new Error("discovery returned no ArkaneCloud models");
	return buildModel(spec) as Model<"openai-completions">;
}

function sse(chunks: object[]): Response {
	const payload = chunks.map(
		chunk => `data: ${JSON.stringify({ object: "chat.completion.chunk", created: 0, ...chunk })}\n\n`,
	);
	return new Response(`${payload.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

describe("ArkaneCloud inference request routing", () => {
	test("streams OpenAI chat completions against the ArkaneCloud base with a bearer token", async () => {
		const model = await discoverModel();
		expect(model.api).toBe("openai-completions");
		let url = "";
		let authorization = "";
		let body: Record<string, unknown> = {};
		const result = await streamOpenAICompletions(model, CONTEXT, {
			apiKey: "ak_test",
			fetch: async (input, init) => {
				url = String(input);
				authorization = new Headers(init?.headers).get("Authorization") ?? "";
				body = JSON.parse(String(init?.body));
				return sse([
					{ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "Hello" } }] },
					{
						id: "c1",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 },
					},
				]);
			},
		}).result();
		expect(url).toBe("https://console.arkanecloud.com/api/v2/chat/completions");
		expect(authorization).toBe("Bearer ak_test");
		expect(body.model).toBe(FLASH.id);
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(result.stopReason).toBe("stop");
		expect(result.usage).toMatchObject({ input: 12, output: 9 });
	});

	const on = { reasoning: Effort.High } as const;
	const off = { disableReasoning: true } as const;
	const dial = (can_disable: boolean, enabled_by_default: boolean, supported_efforts: string[]) => ({
		can_disable,
		enabled_by_default,
		supported_efforts,
	});
	// `simple` routes through `streamSimple`, whose `requiresEffort` contract owns the mandatory-reasoning clamp.
	test.each<[string, unknown, typeof FLASH, boolean, ReasoningOptions, Record<string, unknown>]>([
		// Intensity rides the documented `reasoning_effort` field, never a reasoning object.
		["effort on a default ladder", undefined, FLASH, false, on, { reasoning_effort: "high" }],
		// `can_disable` sends ArkaneCloud's switch instead of clamping to the lowest effort (which keeps billing).
		["thinking-off on a disableable model", undefined, FLASH, false, off, { reasoning: { enabled: false } }],
		["thinking-off with no effort dial", dial(true, true, []), FLASH, false, off, { reasoning: { enabled: false } }],
		// An id outside every known family keeps the published ladder, so the clamp is the lowest advertised effort.
		[
			"thinking-off on mandatory reasoning clamps",
			dial(false, true, ["high"]),
			{ id: "arkane/mandatory-reasoner", name: "Mandatory Reasoner" },
			true,
			off,
			{ reasoning_effort: "high" },
		],
		// A `-thinking` id reads as reasoning-locked; the published `can_disable` must win.
		[
			"thinking-off on a disableable -thinking id",
			dial(true, true, ["low", "high"]),
			{ id: "Qwen/Qwen3-235B-A22B-Thinking-2507", name: "Qwen3 235B A22B Thinking 2507" },
			true,
			off,
			{ reasoning: { enabled: false } },
		],
		// Reasons by default with no accepted efforts: nothing to send.
		["effort without a dial on a default-on model", dial(true, true, []), FLASH, false, on, {}],
		[
			"effort without a dial on a default-off model",
			dial(true, false, []),
			FLASH,
			false,
			on,
			{ reasoning: { enabled: true } },
		],
		[
			"effort on a default-off Qwen model",
			dial(true, false, ["high"]),
			QWEN,
			false,
			on,
			{ reasoning: { enabled: true }, reasoning_effort: "high" },
		],
		// Without `thinking-format "openai"` in arkanecloud.kdl, a Qwen id would send native `enable_thinking`.
		[
			"thinking-off on a mandatory Qwen model",
			dial(false, true, ["high"]),
			QWEN,
			true,
			off,
			{ reasoning_effort: "high" },
		],
		["thinking-off on mandatory reasoning without a dial", dial(false, true, []), FLASH, false, off, {}],
	])("%s", async (_label, reasoning, identity, simple, options, expected) => {
		const model = await discoverModel(reasoning ?? undefined, identity);
		let body: Record<string, unknown> = {};
		const fetch: FetchImpl = async (_input, init) => {
			body = JSON.parse(String(init?.body));
			return sse([
				{ id: "c2", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
			]);
		};
		const request = { apiKey: "ak_test", ...options, fetch };
		await (
			simple ? streamSimple(model, CONTEXT, request) : streamOpenAICompletions(model, CONTEXT, request)
		).result();
		const { reasoning: sentReasoning, reasoning_effort, enable_thinking } = body;
		expect({ reasoning: sentReasoning, reasoning_effort, enable_thinking }).toEqual({
			reasoning: undefined,
			reasoning_effort: undefined,
			enable_thinking: undefined,
			...expected,
		});
	});
});
