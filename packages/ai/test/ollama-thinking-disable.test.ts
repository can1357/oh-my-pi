import { toolResult as replayedToolResult } from "./helpers/tai8";
import { assistant as replayedAssistant } from "./helpers/tai7";
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type OllamaChatOptions, streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { NON_VISION_IMAGE_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { mockFetch } from "./helpers/fetch-mock";
import { userContext } from "./helpers/tai8";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

interface OllamaChatMessagePayload {
	thinking?: unknown;
	tool_calls?: unknown;
	role?: unknown;
	content?: unknown;
	images?: unknown;
}

interface OllamaToolPayload {
	function?: {
		parameters?: Record<string, unknown>;
	};
}

interface OllamaChatRequestPayload {
	think?: unknown;
	messages?: OllamaChatMessagePayload[];
	tools?: OllamaToolPayload[];
	options?: { num_predict?: unknown; temperature?: unknown; top_p?: unknown; top_k?: unknown };
}

async function capture(
	context: Context = userContext(),
	model = createReasoningOllamaModel(),
	options: OllamaChatOptions = {},
): Promise<OllamaChatRequestPayload> {
	let payload: OllamaChatRequestPayload | undefined;
	await streamOllama(model, context, {
		apiKey: "test-key",
		...options,
		fetch: mockFetch((_url, init) => {
			payload = JSON.parse(String(init?.body)) as OllamaChatRequestPayload;
			return new Response('{"message":{"content":"ok"},"done":true,"prompt_eval_count":1,"eval_count":1}\n');
		}),
	}).result();
	if (!payload) throw new Error("Ollama did not send a request");
	return payload;
}

function createReasoningOllamaModel(
	input: Array<"text" | "image"> = ["text"],
	host: { provider: string; baseUrl: string } = { provider: "ollama-cloud", baseUrl: "https://ollama.com" },
) {
	return buildModel({
		id: "deepseek-v4-flash",
		name: "DeepSeek V4 Flash",
		api: "ollama-chat",
		...host,
		reasoning: true,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8192,
	});
}

describe("Ollama chat thinking controls", () => {
	it("sends think false when reasoning is explicitly disabled", async () => {
		const payload = await capture(undefined, undefined, { disableReasoning: true });
		expect(payload.think).toBe(false);
	});

	it("retries EOS-only empty completions before surfacing Ollama output", async () => {
		let attempts = 0;
		const fetchMock = async (): Promise<Response> => {
			attempts++;
			if (attempts === 1) {
				return new Response(
					'{"message":{"content":""},"done":true,"done_reason":"stop","prompt_eval_count":98563,"eval_count":1}\n',
					{ status: 200 },
				);
			}
			return new Response(
				'{"message":{"content":"recovered"},"done":true,"done_reason":"stop","prompt_eval_count":98563,"eval_count":3}\n',
				{ status: 200 },
			);
		};
		const context: Context = {
			messages: [{ role: "user", content: "Continue the task.", timestamp: 0 }],
		};

		const result = await streamOllama(createReasoningOllamaModel(), context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		}).result();

		expect(attempts).toBe(2);
		expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
	});

	it("normalizes tool schemas for Ollama's Go parser", async () => {
		const tool: Tool = {
			name: "schema_probe",
			description: "probe schema normalization",
			parameters: {
				type: "object",
				properties: {
					anything: {},
					nullableName: { type: ["string", "null"] },
					stringOrNumber: { type: ["string", "number"] },
					objectOrArray: { type: ["object", "array"] },
					typedAndConstrained: {
						type: ["string", "number"],
						anyOf: [{ enum: ["ok"] }, { minimum: 1 }],
					},
					list: { type: "array", items: {} },
					union: { anyOf: [{}, { type: "string" }] },
					nested: {
						type: "object",
						properties: { value: { type: "string" } },
						additionalProperties: false,
					},
				},
				required: [
					"anything",
					"nullableName",
					"stringOrNumber",
					"objectOrArray",
					"typedAndConstrained",
					"list",
					"union",
					"nested",
				],
				additionalProperties: false,
			},
		};
		const payload = await capture(userContext("hola", { tools: [tool] }));

		const parameters = payload?.tools?.[0]?.function?.parameters;
		if (!parameters || typeof parameters.properties !== "object" || parameters.properties === null) {
			throw new Error("Expected Ollama tool parameters with properties");
		}
		const properties = parameters.properties as Record<string, Record<string, unknown>>;

		const widenedOpen = {
			anyOf: [
				{ type: "string" },
				{ type: "number" },
				{ type: "boolean" },
				{ type: "object" },
				{ type: "array" },
				{ type: "null" },
			],
		};

		expect(Object.hasOwn(parameters, "additionalProperties")).toBe(false);
		expect(properties.anything).toEqual(widenedOpen);
		expect(properties.nullableName?.type).toBe("string");
		expect(properties.stringOrNumber?.allOf).toEqual([{ anyOf: [{ type: "string" }, { type: "number" }] }]);
		expect(Object.hasOwn(properties.stringOrNumber, "type")).toBe(false);
		expect(Object.hasOwn(properties.stringOrNumber, "anyOf")).toBe(false);
		expect(properties.objectOrArray?.allOf).toEqual([{ anyOf: [{ type: "object" }, { type: "array" }] }]);
		expect(Object.hasOwn(properties.objectOrArray, "type")).toBe(false);
		expect(Object.hasOwn(properties.objectOrArray, "anyOf")).toBe(false);
		expect(properties.typedAndConstrained?.allOf).toEqual([{ anyOf: [{ type: "string" }, { type: "number" }] }]);
		expect(properties.typedAndConstrained?.anyOf).toEqual([{ enum: ["ok"], type: "string" }, { minimum: 1 }]);
		expect(Object.hasOwn(properties.typedAndConstrained, "type")).toBe(false);
		expect(properties.list?.items).toEqual(widenedOpen);
		expect(properties.union?.anyOf).toEqual([widenedOpen, { type: "string" }]);
		expect(Object.hasOwn(properties.nested, "additionalProperties")).toBe(false);
	});
	it.each([
		["user", "Capture reusable lessons.", "user"],
		["agent", "<system-warning>complete the checkpoint</system-warning>", "system"],
	] as const)("replays a %s developer reminder: %s", async (attribution, text, role) => {
		const payload = await capture({
			systemPrompt: ["static system"],
			messages: [
				{ role: "user", content: "Do work", timestamp: 0 },
				replayedAssistant([{ type: "text", text: "Done" }], {
					api: "ollama-chat",
					provider: "ollama",
					model: "llama",
					timestamp: 1,
				}),
				{ role: "developer", content: [{ type: "text", text }], attribution, timestamp: 2 },
			],
		});
		expect(payload.messages?.map(message => message.role)).toEqual(["system", "user", "assistant", role]);
		expect(payload.messages?.at(-1)?.content).toContain(attribution === "agent" ? "complete the checkpoint" : text);
	});

	it.each([false, true])("replays tool-result images with vision=%s", async vision => {
		const assistantMessage = replayedAssistant(
			[{ type: "toolCall", id: "tool-1", name: "browser", arguments: { action: "screenshot" } }],
			{
				api: "ollama-chat",
				provider: "ollama-cloud",
				model: "deepseek-v4-flash",
				stopReason: "toolUse",
				timestamp: 1,
			},
		);
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tool-1",
			toolName: "browser",
			content: [
				{ type: "text", text: "Screenshot captured" },
				{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 2,
		};
		const payload = await capture(
			{ messages: [{ role: "user", content: "Inspect the page", timestamp: 0 }, assistantMessage, toolResult] },
			createReasoningOllamaModel(vision ? ["text", "image"] : ["text"]),
		);
		const toolMessage = payload.messages?.find(message => message.role === "tool");
		if (!toolMessage) throw new Error("Expected converted Ollama tool message");
		expect(toolMessage.content).toContain("Screenshot captured");
		if (vision) {
			expect(toolMessage.images).toEqual(["ZmFrZQ=="]);
			expect(toolMessage.content).not.toContain(NON_VISION_IMAGE_PLACEHOLDER);
		} else {
			expect(toolMessage).not.toHaveProperty("images");
			expect(toolMessage.content).toContain(NON_VISION_IMAGE_PLACEHOLDER);
		}
	});

	it("sends explicit sampling options, including the title generator's greedy temperature", async () => {
		const selfHosted = createReasoningOllamaModel(["text"], {
			provider: "ollama",
			baseUrl: "http://127.0.0.1:11434",
		});
		const payload = await capture(undefined, selfHosted, { temperature: 0, topP: 0.9, topK: 40, maxTokens: 1024 });
		expect(payload.options).toEqual({ num_predict: 1024, temperature: 0, top_p: 0.9, top_k: 40 });
	});

	it("omits options when there are no sampling overrides and the host omits max output tokens", async () => {
		const model = { ...createReasoningOllamaModel(), omitMaxOutputTokens: true };
		expect((await capture(undefined, model, { maxTokens: 1024 })).options).toBeUndefined();
	});
});

// #9693: preserve verified cloud history while retaining the legacy guard for other cloud models.
describe("Ollama assistant thinking history", () => {
	for (const { provider, id, expectedThinking, compat, foreign } of [
		{ provider: "ollama-cloud", id: "glm-5.2", expectedThinking: true },
		{ provider: "ollama-cloud", id: "glm-5.2:cloud", expectedThinking: true },
		{ provider: "ollama-cloud", id: "deepseek-v4-flash", expectedThinking: false },
		{ provider: "ollama-cloud", id: "deepseek-v4-flash", expectedThinking: false, foreign: true },
		{ provider: "ollama", id: "deepseek-v4-flash", expectedThinking: true },
		{ provider: "ollama-cloud", id: "glm-5.2", expectedThinking: false, compat: { stripThinkingHistory: true } },
		{
			provider: "ollama-cloud",
			id: "deepseek-v4-flash",
			expectedThinking: true,
			compat: { stripThinkingHistory: false },
		},
	]) {
		it(`replays ${provider}/${id} ${foreign ? "foreign" : "own"} plain and tool-call history with thinking=${expectedThinking}`, async () => {
			const model =
				provider === "ollama-cloud" && id === "glm-5.2" && compat === undefined
					? getBundledModel<"ollama-chat">("ollama-cloud", id)
					: buildModel({ ...createReasoningOllamaModel(), provider, id, compat });
			if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
			const history: AssistantMessage = replayedAssistant(
				[
					{ type: "thinking", thinking: "Return the requested letter." },
					{ type: "text", text: "A" },
				],
				{
					api: foreign ? "anthropic-messages" : "ollama-chat",
					provider: foreign ? "anthropic" : provider,
					model: foreign ? "claude-sonnet" : id,
					timestamp: 1,
				},
			);
			const context: Context = {
				messages: [
					{ role: "user", content: "Say A", timestamp: 0 },
					history,
					{ role: "user", content: "Look up the capital of France", timestamp: 2 },
					{
						...history,
						content: [
							{ type: "thinking", thinking: "Look up the capital before answering." },
							{ type: "toolCall", id: "lookup-1", name: "lookup", arguments: { q: "capital of France" } },
						],
						stopReason: "toolUse",
						timestamp: 3,
					},
					replayedToolResult("lookup-1", "Paris", {
						toolName: "lookup",
						timestamp: 4,
					}),
				],
			};
			const payload = await capture(context, model);
			const assistantMessages = payload?.messages?.filter(message => message.role === "assistant");
			expect(assistantMessages?.map(message => message.thinking)).toEqual(
				expectedThinking
					? ["Return the requested letter.", "Look up the capital before answering."]
					: [undefined, undefined],
			);
			if (foreign) {
				expect(assistantMessages?.[0]?.content).toContain("Return the requested letter.");
				expect(assistantMessages?.[1]?.content).toContain("Look up the capital before answering.");
			} else {
				expect(assistantMessages?.[0]?.content).toBe("A");
			}
			expect(assistantMessages?.[1]?.tool_calls).toEqual([
				{ type: "function", function: { name: "lookup", arguments: { q: "capital of France" } } },
			]);
		});
	}
});
