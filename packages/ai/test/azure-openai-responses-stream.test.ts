import { describe, expect, it } from "bun:test";
import {
	type AzureOpenAIResponsesOptions,
	streamAzureOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import type { Context, FetchImpl, Model, ModelSpec, Tool } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { logger } from "@oh-my-pi/pi-utils";
import { assistant, sseResponse } from "./helpers/uai5";

const azureModel: Model<"azure-openai-responses"> = buildModel({
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com/openai/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
});

const user = (content = "Say hello") => ({ role: "user" as const, content, timestamp: 0 });
const azureOptions = { apiKey: "test-key", azureBaseUrl: azureModel.baseUrl, azureApiVersion: "v1" };
const computer: Tool = {
	name: "computer",
	description: "Control the desktop",
	parameters: { type: "object", properties: {} },
	native: { type: "computer" },
};

function createAssistantMessage(text: string, textSignature?: string) {
	return assistant([{ type: "text", text, textSignature }], {
		api: azureModel.api,
		provider: azureModel.provider,
		model: azureModel.id,
	});
}

async function captureAzurePayload(
	context: Context,
	model: Model<"azure-openai-responses"> = azureModel,
	options: Partial<AzureOpenAIResponsesOptions> = {},
): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	streamAzureOpenAIResponses(model, context, {
		...azureOptions,
		azureBaseUrl: model.baseUrl,
		...options,
		signal: AbortSignal.abort(),
		onPayload: payload => resolve(payload as Record<string, unknown>),
	});
	return promise;
}

describe("azure openai responses streaming", () => {
	it.each([
		[false, "system"],
		[true, "developer"],
	] as const)("serializes prompts for reasoning=%s as %s", async (reasoning, role) => {
		const model = buildModel({
			...azureModel,
			reasoning,
			compat: azureModel.compatConfig,
		} as ModelSpec<"azure-openai-responses">);
		const payload = await captureAzurePayload({ systemPrompt: ["First", "", "Second"], messages: [user()] }, model);
		expect(payload.input).toEqual([
			{ role, content: "First" },
			{ role, content: "Second" },
			{ role: "user", content: [{ type: "input_text", text: "Say hello" }] },
		]);
	});

	it("replays a malformed native function call with parseable arguments so its output stays paired", async () => {
		const previous = {
			...createAssistantMessage(""),
			stopReason: "toolUse" as const,
			providerPayload: {
				type: "openaiResponsesHistory" as const,
				provider: "azure" as const,
				items: [
					{
						type: "function_call",
						id: "fc_bad",
						call_id: "call_bad",
						name: "bash",
						arguments: '{"command":"unterminated',
					},
					{ type: "function_call_output", call_id: "call_bad", output: "durable result" },
				],
			},
		};

		const payload = await captureAzurePayload({
			messages: [previous, user("continue")],
		});
		const input = payload.input as Array<Record<string, unknown>>;

		const badCall = input.find(item => item.type === "function_call" && item.call_id === "call_bad");
		expect(JSON.parse(String(badCall?.arguments))).toMatchObject({ __rawJson: '{"command":"unterminated' });
		expect(input).toContainEqual(
			expect.objectContaining({ type: "function_call_output", call_id: "call_bad", output: "durable result" }),
		);
		expect(JSON.stringify(input)).not.toContain("Orphan");
	});

	it("warns once when consecutive replies report the same removed reasoning", async () => {
		const first = { type: "remove", reason: "prefix_mismatch", id: "rs_first" };
		const second = { ...first, id: "rs_second" };
		const warnings: logger.LogEvent[] = [];
		const unregister = logger.registerLogSink(event => {
			if (event.level === "warn" && event.message.includes("API removed reasoning items")) warnings.push(event);
		});
		try {
			const messages: Context["messages"] = [user()];
			for (const changes of [[first], [first], [first, second]]) {
				const fetch: FetchImpl = async () =>
					sseResponse([
						{ type: "response.completed", response: { status: "completed", input_transformations: changes } },
					]);
				const result = await streamAzureOpenAIResponses(
					azureModel,
					{ messages: [...messages] },
					{ ...azureOptions, fetch },
				).result();
				expect(result.inputTransformations).toEqual(changes);
				messages.push(result, user("Continue"));
			}
		} finally {
			unregister();
		}
		expect(warnings.map(event => event.context?.transformations)).toEqual([[first], [second]]);
	});

	it("sends an async onPayload replacement body", async () => {
		let capturedBody: Record<string, unknown> | undefined;
		const fetchMock: FetchImpl = async (_input, init) => {
			capturedBody = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			return sseResponse([
				{
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 1,
							output_tokens: 1,
							total_tokens: 2,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				},
			]);
		};

		const result = await streamAzureOpenAIResponses(
			azureModel,
			{ messages: [user()] },
			{
				...azureOptions,
				fetch: fetchMock,
				onPayload: async payload => ({
					...(payload as Record<string, unknown>),
					input: [{ role: "user", content: [{ type: "input_text", text: "replacement" }] }],
				}),
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(capturedBody?.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "replacement" }] }]);
	});

	it("omits reasoning summaries when model compatibility disables them", async () => {
		const model: Model<"azure-openai-responses"> = buildModel({
			...azureModel,
			reasoning: true,
			compat: { ...azureModel.compatConfig, supportsReasoningSummary: false },
		} as ModelSpec<"azure-openai-responses">);

		const payload = await captureAzurePayload({ messages: [user()] }, model, {
			reasoning: "high",
			reasoningSummary: "detailed",
		});

		expect(payload.reasoning).toEqual({ effort: "high" });
	});

	it("keeps Azure Responses prompt_cache_key separate from Anthropic cache controls", async () => {
		const payload = await captureAzurePayload(
			{
				systemPrompt: ["Cache-stable instruction"],
				messages: [user()],
			},
			azureModel,
			{ sessionId: "azure-session" },
		);

		expect(payload.prompt_cache_key).toBe("azure-session");
		expect(payload.prompt_cache_retention).toBeUndefined();
		expect(payload.cache_control).toBeUndefined();
	});

	it("rewrites oneOf tool schemas to anyOf for Azure Responses", async () => {
		const tool: Tool = {
			name: "choose",
			description: "Choose a branch",
			parameters: {
				type: "object",
				properties: { item: { oneOf: [{ type: "string" }, { type: "integer" }] } },
				required: ["item"],
			},
		};
		const payload = await captureAzurePayload({ messages: [user()], tools: [tool] });
		const [wire] = payload.tools as unknown[];
		expect(wire).toHaveProperty("parameters.properties.item.anyOf", [{ type: "string" }, { type: "integer" }]);
		expect(wire).not.toHaveProperty("parameters.properties.item.oneOf");
	});

	it("serializes computer and its forced choice as a function on unsupported models", async () => {
		const read: Tool = {
			name: "read_file",
			description: "Read a file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		};
		const payload = await captureAzurePayload(
			{
				messages: [user("Inspect")],
				tools: [computer, read],
			},
			azureModel,
			{ toolChoice: { type: "computer" } },
		);
		expect(payload.tools).toEqual([
			expect.objectContaining({ type: "function", name: "computer" }),
			expect.objectContaining({ type: "function", name: "read_file" }),
		]);
		expect(payload.tool_choice).toEqual({ type: "function", name: "computer" });
	});

	it("serializes native GA computer and forced choice for a supported GPT-5.4 Azure model", async () => {
		const supportedModel = buildModel({
			...azureModel,
			id: "gpt-5.4",
			name: "GPT-5.4",
			reasoning: true,
			input: ["text", "image"],
			compat: azureModel.compatConfig,
		} as ModelSpec<"azure-openai-responses">);
		const nativeItem = {
			type: "message" as const,
			role: "user" as const,
			content: [
				{ type: "input_text" as const, text: "Inspect" },
				{ type: "input_image" as const, file_id: "file_azure_screen_雪", detail: "auto" as const },
				{ type: "input_file" as const, file_id: "file_azure_context_电脑" },
			],
		};
		const payload = await captureAzurePayload(
			{
				messages: [
					{
						role: "user",
						content: "Inspect",
						providerPayload: { type: "openaiResponsesHistory", items: [nativeItem], dt: true },
						timestamp: Date.now(),
					},
				],
				tools: [computer],
			},
			supportedModel,
			{
				toolChoice: { type: "function", name: "computer" },
				include: ["computer_call_output.output.image_url", "reasoning.encrypted_content"],
			},
		);
		expect(payload.tools).toEqual([{ type: "computer" }]);
		expect(payload.tool_choice).toEqual({ type: "computer" });
		expect(payload.input).toEqual([nativeItem]);
		expect(payload.include).toEqual(["computer_call_output.output.image_url", "reasoning.encrypted_content"]);
		expect(payload.tools).not.toHaveProperty("0.display_width");
		expect(payload.tools).not.toHaveProperty("0.display_height");

		const gatewayPayload = await captureAzurePayload(
			{
				messages: [user("Inspect")],
				tools: [computer],
			},
			supportedModel,
			{
				azureBaseUrl: "https://gateway.example/openai/v1",
				toolChoice: { type: "function", name: "computer" },
			},
		);
		expect(gatewayPayload.tools).toMatchObject([
			{
				type: "function",
				name: "computer",
				description: "Control the desktop",
				parameters: { type: "object", properties: {} },
				strict: false,
			},
		]);
		expect(gatewayPayload.tool_choice).toEqual({ type: "function", name: "computer" });
	});

	it.each([
		[
			"response.failed",
			{ error: { code: "server_error", message: "backend exploded" } },
			"server_error: backend exploded",
		],
		["response.failed", { incomplete_details: { reason: "max_output_tokens" } }, "incomplete: max_output_tokens"],
		[
			"response.completed",
			{ status: "failed", status_details: { error: { code: "server_error", message: "late failure" } } },
			"server_error: late failure",
		],
	] as const)("surfaces %s: %j", async (type, response, errorMessage) => {
		const fetch: FetchImpl = async () => sseResponse([{ type, response }]);
		const result = await streamAzureOpenAIResponses(
			azureModel,
			{ messages: [user()] },
			{ ...azureOptions, fetch },
		).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(errorMessage);
	});

	it.each([
		[JSON.stringify({ v: 1, id: "msg_final", phase: "final_answer" }), { id: "msg_final", phase: "final_answer" }],
		["msg_legacy", { id: "msg_legacy" }],
	] as const)("restores assistant replay metadata from %s", async (signature, metadata) => {
		const payload = await captureAzurePayload({
			messages: [user("first"), createAssistantMessage("answer", signature), user("follow-up")],
		});
		expect(payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "first" }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "answer", annotations: [] }],
				status: "completed",
				...metadata,
			},
			{ role: "user", content: [{ type: "input_text", text: "follow-up" }] },
		]);
	});
});
