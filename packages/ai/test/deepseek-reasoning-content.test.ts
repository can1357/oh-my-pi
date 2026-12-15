import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { convertMessages, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, Context, FetchImpl, Model, ModelSpec, Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import { removeDsmlToolMarkupLeak } from "@oh-my-pi/pi-ai/utils/dsml-leak";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { capturePayload as captureReplay, deltaChunk, runStream, toolResult } from "./helpers/tai8";

function deepseekModel(overrides: Partial<ModelSpec<"openai-completions">>): Model<"openai-completions"> {
	const base = getBundledModel("openai", "gpt-4o-mini");
	return buildModel({
		...base,
		api: "openai-completions",
		reasoning: true,
		compat: base.compatConfig,
		...overrides,
	} as ModelSpec<"openai-completions">);
}

const readCall: ToolCall = { type: "toolCall", id: "call_test_1", name: "read", arguments: { path: "/tmp/test" } };

function assistantToolCall(
	model: Model<"openai-completions">,
	content: AssistantMessage["content"] = [readCall],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

function replay(model: Model<"openai-completions">, message: AssistantMessage) {
	return convertMessages(model, { messages: [message] }, model.compat).find(turn => turn.role === "assistant") as
		| { content?: unknown; reasoning_content?: unknown; tool_calls?: Array<{ id: string }> }
		| undefined;
}

const flash = deepseekModel({
	provider: "opencode-go",
	baseUrl: "https://opencode.ai/zen/go/v1",
	id: "deepseek-v4-flash",
});
const pro = deepseekModel({ provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", id: "deepseek-v4-pro" });
const qwen = deepseekModel({ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", id: "qwen/qwq-32b" });
const opaque = "rs_6f3a1b2c4d5e6f7a8b9c0d1e2f3a4b5c";

describe("DeepSeek reasoning_content tool-call replay", () => {
	it.each([
		flash,
		pro,
		deepseekModel({
			provider: "nvidia",
			baseUrl: "https://integrate.api.nvidia.com/v1",
			id: "deepseek-ai/deepseek-v4-flash",
		}),
	])("exposes only the wire-exact thinking efforts for $id (#7668, #8405)", model => {
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.thinking?.effortMap).toBeUndefined();
	});

	it.each([
		["empty field-signed thinking", "", "reasoning_content", ""],
		["nonempty field-signed thinking", "Read first.", "reasoning_content", "Read first."],
		["empty opaque thinking", "", opaque, ""],
		["nonempty opaque thinking", "Read first.", opaque, "Read first."],
	])("replays %s without writing an arbitrary field", (_, thinking, thinkingSignature, expected) => {
		const message = assistantToolCall(flash, [{ type: "thinking", thinking, thinkingSignature }, readCall]);
		const wire = replay(flash, message);
		expect(wire).not.toHaveProperty(opaque);
		expect(wire?.reasoning_content).toBe(expected);
	});

	it.each([
		[flash, "reasoning_content"],
		[flash, "reasoning"],
		[flash, "reasoning_text"],
		[getBundledModel("openrouter", "deepseek/deepseek-v4-pro") as Model<"openai-completions">, "reasoning"],
	] as const)("strips leaked DSML before replaying $id reasoning (%s)", (model, thinkingSignature) => {
		const message = assistantToolCall(model, [
			{ type: "thinking", thinking: "Inspect files.</｜｜DSML｜｜parameter>", thinkingSignature },
			readCall,
		]);
		expect(removeDsmlToolMarkupLeak(message)).toBe(true);
		const wire = replay(model, message);
		expect(wire?.reasoning_content).toBe("Inspect files.");
		expect(JSON.stringify(wire)).not.toContain("DSML");
		expect(wire?.tool_calls?.[0]?.id).toBe(readCall.id);
	});

	it("demotes cross-API thinking while satisfying the required schema", () => {
		const thinking = "Need to preserve cross-api reasoning.";
		const message = assistantToolCall(flash, [
			{ type: "thinking", thinking, thinkingSignature: "sig_from_anthropic" },
			{ ...readCall, id: "toolu_cross_api" },
		]);
		const wire = replay(flash, {
			...message,
			api: "anthropic-messages",
			provider: "zai",
			model: "claude-compatible",
		});
		expect(wire?.reasoning_content).toBe("");
		expect(wire?.content).toBe(renderDemotedThinking(flash.id, thinking));
	});

	it.each([
		[flash, ""],
		[getBundledModel("opencode-zen", "big-pickle") as Model<"openai-completions">, ""],
		[deepseekModel({ provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1", id: "kimi-k2.5" }), "."],
	] as const)("supplies $id's required tool-call reasoning placeholder", (model, expected) => {
		const wire = replay(model, assistantToolCall(model));
		expect(wire?.reasoning_content).toBe(expected);
		if (model.id === "big-pickle") expect(wire?.content).toBe("");
	});

	it.each([
		[pro, undefined, ""],
		[flash, "Think first.", "Think first."],
		[qwen, undefined, undefined],
	] as const)("uses $id's reasoning policy even for plain text turns", (model, thinking, expected) => {
		const content: AssistantMessage["content"] = [{ type: "text", text: "The answer is 42." }];
		if (thinking) content.unshift({ type: "thinking", thinking, thinkingSignature: "reasoning_content" });
		const wire = replay(model, assistantToolCall(model, content));
		expect(wire?.reasoning_content).toBe(expected);
		expect(wire?.content).toBe("The answer is 42.");
	});

	describe("Mistral-hosted DeepSeek replay", () => {
		const model = deepseekModel({
			provider: "mistral",
			baseUrl: "https://api.mistral.ai/v1",
			id: "deepseek-v4-1-flash-1017",
		});

		it("captures streamed thinking content parts and replays them without forbidden reasoning fields (#17375)", async () => {
			const chunk = (delta: Record<string, unknown>, finish_reason?: string) =>
				`data: ${JSON.stringify({
					id: "chatcmpl-mistral",
					object: "chat.completion.chunk",
					created: 0,
					model: model.id,
					choices: [{ index: 0, delta, finish_reason }],
				})}\n\n`;
			const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
			const fetchMock: FetchImpl = Object.assign(
				async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
					bodies.push(JSON.parse(String(init?.body)));
					const sse = [
						chunk({ content: [{ type: "thinking", thinking: [{ type: "text", text: "Check the file." }] }] }),
						chunk(
							{
								tool_calls: [
									{ index: 0, id: "abcdefghi", type: "function", function: { name: "read", arguments: "{}" } },
								],
							},
							"tool_calls",
						),
						"data: [DONE]\n\n",
					];
					return new Response(sse.join(""), { headers: { "content-type": "text/event-stream" } });
				},
				{ preconnect: fetch.preconnect },
			);
			const options = { apiKey: "k", fetch: fetchMock, reasoning: Effort.High };
			const user = { role: "user" as const, content: "go", timestamp: 0 };
			const first = await streamOpenAICompletions(model, { messages: [user] }, options).result();
			expect(first.content[0]).toMatchObject({ type: "thinking", thinking: "Check the file." });

			const toolResult = {
				role: "toolResult" as const,
				toolCallId: "abcdefghi",
				toolName: "read",
				content: [{ type: "text" as const, text: "body" }],
				isError: false,
				timestamp: 1,
			};
			await streamOpenAICompletions(model, { messages: [user, first, toolResult] }, options).result();
			const replay = bodies[1]?.messages.find(message => message.role === "assistant");
			expect(replay?.content).toEqual([{ type: "thinking", thinking: [{ type: "text", text: "Check the file." }] }]);
			expect(replay?.tool_calls).toHaveLength(1);
			// Mistral answers 422 extra_forbidden for any of these on assistant turns.
			expect(replay).not.toHaveProperty("thinking_blocks");
			expect(replay).not.toHaveProperty("reasoning_content");
			expect(replay).not.toHaveProperty("reasoning");
			expect(replay).not.toHaveProperty("reasoning_text");
		});

		it("replays field-signed thinking as content parts without forbidden reasoning fields on later turns", () => {
			const toolTurn = assistantToolCall(model, [
				{ type: "thinking", thinking: "Check the file.", thinkingSignature: "reasoning_content" },
				{ type: "toolCall", id: "call_mistral", name: "read", arguments: { path: "/tmp/test" } },
			]);
			const plainTurn: AssistantMessage = {
				...assistantToolCall(model, [{ type: "text", text: "Done." }]),
				stopReason: "stop",
			};
			const replay = convertMessages(model, { messages: [toolTurn, plainTurn] }, model.compat).filter(
				message => message.role === "assistant",
			);
			expect(replay).toHaveLength(2);
			expect(replay[0]?.content).toEqual([
				{ type: "thinking", thinking: [{ type: "text", text: "Check the file." }] },
			]);
			expect(replay[0]?.tool_calls).toHaveLength(1);
			expect(replay[1]?.content).toBe("Done.");
			for (const turn of replay) {
				expect(turn).not.toHaveProperty("reasoning_content");
				expect(turn).not.toHaveProperty("reasoning");
				expect(turn).not.toHaveProperty("reasoning_text");
			}
		});
	});
});

describe("DeepSeek V4 keeps reasoning with tools", () => {
	const echoTool: Tool = {
		name: "echo",
		description: "Echo input",
		parameters: type({ text: "string" }),
	};

	function contextWithTools(tools: Tool[] = [echoTool]): Context {
		return {
			messages: [{ role: "user", content: "call tool", timestamp: Date.now() }],
			tools,
		};
	}

	it.each([
		["deepseek", "deepseek-flash"],
		["opencode-go", "deepseek-v4.1-flash"],
	])("keeps parallel Flash 1214 calls and their reasoning together on %s/%s", async (provider, id) => {
		const model = getBundledModel<"openai-completions">(provider, id);
		const context = contextWithTools();
		const options = { reasoning: Effort.High };
		const frames = [
			deltaChunk({ reasoning_content: "Echo both." }),
			deltaChunk({
				tool_calls: [
					{ index: 0, id: "call_a", type: "function", function: { name: "echo", arguments: '{"text":"' } },
					{ index: 1, id: "call_b", type: "function", function: { name: "echo", arguments: '{"text":"' } },
				],
			}),
			deltaChunk({ tool_calls: [{ index: 1, function: { arguments: 'B"}' } }] }),
			deltaChunk({ tool_calls: [{ index: 0, function: { arguments: 'A"}' } }] }),
			deltaChunk({}, "tool_calls"),
		];
		const { result, fetch } = await runStream(model, context, [frames], options);
		expect(fetch.bodies[0]?.model).toBe(id);
		expect(fetch.bodies[0]?.parallel_tool_calls).not.toBe(false);
		expect(result.stopReason).toBe("toolUse");
		expect(result.content.filter(block => block.type === "toolCall")).toMatchObject([
			{ id: "call_a", arguments: { text: "A" } },
			{ id: "call_b", arguments: { text: "B" } },
		]);
		context.messages.push(
			result,
			toolResult("call_a", "A", { toolName: "echo" }),
			toolResult("call_b", "B", { toolName: "echo" }),
		);
		const replay = await captureReplay(model, context, options);
		expect(replay.messages.slice(1)).toMatchObject([
			{ role: "assistant", reasoning_content: "Echo both.", tool_calls: [{ id: "call_a" }, { id: "call_b" }] },
			{ role: "tool", tool_call_id: "call_a", content: "A" },
			{ role: "tool", tool_call_id: "call_b", content: "B" },
		]);
	});

	interface CaptureOptions {
		tools?: Tool[];
		reasoning?: Effort;
		disableReasoning?: boolean;
	}

	async function capturePayload(
		model: Model<"openai-completions">,
		options: CaptureOptions = {},
	): Promise<Record<string, unknown>> {
		const { promise, resolve } = Promise.withResolvers<unknown>();
		streamOpenAICompletions(model, contextWithTools(options.tools), {
			apiKey: "test-key",
			signal: AbortSignal.abort(),
			reasoning: options.disableReasoning ? undefined : (options.reasoning ?? Effort.High),
			disableReasoning: options.disableReasoning,
			toolChoice: "auto",
			maxTokens: 123,
			onPayload: payload => resolve(payload),
		});
		return (await promise) as Record<string, unknown>;
	}

	function customDeepseekFlash(legacyThinkingExtraBody = false): Model<"openai-completions"> {
		return buildModel({
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			provider: "ds",
			baseUrl: "https://api.deepseek.com/v1",
			reasoning: true,
			compat: {
				supportsReasoningEffort: true,
				reasoningEffortMap: { xhigh: "max" },
				...(legacyThinkingExtraBody ? { extraBody: { thinking: { type: "enabled" } } } : {}),
			},
		} as ModelSpec<"openai-completions">);
	}

	it("drops user reasoning map entries outside the honest DeepSeek ladder", () => {
		const model = customDeepseekFlash();

		expect(model.compat.supportsToolChoice).toBe(false);
		// The stale user `xhigh` alias targets a tier the wire-exact
		// [low, high, max] flash ladder does not expose, so it is filtered out.
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.thinking?.effortMap).toBeUndefined();
	});

	it("omits tool_choice but preserves documented reasoning when tools are present", async () => {
		const body = await capturePayload(customDeepseekFlash());

		expect(body.tools).toBeDefined();
		expect(body.tool_choice).toBeUndefined();
		expect(body.reasoning_effort).toBe("high");
		expect(body.thinking).toEqual({ type: "enabled" });
		expect(body.max_tokens).toBe(123);
		expect(body.max_completion_tokens).toBeUndefined();
	});

	it("disables thinking for bundled and legacy cached model definitions", async () => {
		const bundled = getBundledModel("deepseek", "deepseek-v4-flash") as Model<"openai-completions">;
		const legacyCached = customDeepseekFlash(true);

		for (const model of [bundled, legacyCached]) {
			const body = await capturePayload(model, { disableReasoning: true });
			expect(model.compat.extraBody).toBeUndefined();
			expect(body.reasoning_effort).toBeUndefined();
			expect(body.thinking).toEqual({ type: "disabled" });
		}
	});

	it("does not mix Fireworks DeepSeek effort with the native thinking toggle", async () => {
		const model = getBundledModel("fireworks", "deepseek-v4-pro") as Model<"openai-completions">;
		const compat = model.compat;
		const body = await capturePayload(model);

		expect(compat.extraBody).toBeUndefined();
		expect(body.tools).toBeDefined();
		expect(body.tool_choice).toBeUndefined();
		expect(body.reasoning_effort).toBe("high");
		expect(body.thinking).toBeUndefined();
		expect(body.max_tokens).toBe(123);
	});

	it("preserves OpenRouter reasoning when tool_choice auto is present", async () => {
		const model = getBundledModel("openrouter", "deepseek/deepseek-v4-flash") as Model<"openai-completions">;
		const compat = model.compat;
		const body = await capturePayload(model);

		expect(compat.disableReasoningOnToolChoice).toBe(false);
		expect(body.tools).toBeDefined();
		expect(body.tool_choice).toBe("auto");
		expect(body.reasoning).toEqual({ effort: "high" });
		expect(body.reasoning_effort).toBeUndefined();
	});

	it("does not nest anyOf branches in OpenRouter DeepSeek tool schemas", async () => {
		const model = getBundledModel("openrouter", "deepseek/deepseek-v4-flash") as Model<"openai-completions">;
		const unionTool: Tool = {
			name: "union_paths",
			description: "Union schema",
			parameters: type({
				paths: "(string | string[])?",
			}),
		};
		const body = await capturePayload(model, { tools: [unionTool] });
		const tools = body.tools as Array<{ function: { parameters: Record<string, unknown> } }>;
		const properties = tools[0].function.parameters.properties as Record<string, Record<string, unknown>>;
		const branches = properties.paths.anyOf as Array<Record<string, unknown>>;

		expect(branches.map(branch => branch.type)).toEqual(["string", "array", "null"]);
		expect(branches.some(branch => Array.isArray(branch.anyOf))).toBe(false);
	});
});
