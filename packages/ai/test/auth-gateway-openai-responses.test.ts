import { describe, expect, it } from "bun:test";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
	convertOpenAICodexResponsesTools,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { encodeResponse, encodeStream, parseRequest } from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { ResponseInput } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import type { AssistantMessage, AssistantMessageEvent, Context, ModelSpec, ToolCall } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import capturedCodex0154Tools from "./fixtures/codex-0154-additional-tools.json" with { type: "json" };
import { createCodexModel } from "./helpers";
import { assistant, eventsFor, readSse, type SseFrame, startMockGateway, streamOf, usage } from "./helpers/tai7";

const responsesModel = (id: string, spec: Partial<ModelSpec<"openai-responses">> = {}) =>
	buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		...spec,
	});
const replayInput = (context: Context, model = responsesModel("gpt-5.6-sol")) =>
	buildResponsesInput({ model, context, strictResponsesPairing: true, supportsImageDetailOriginal: true });
const responsesAssistant = (content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}) =>
	assistant(content, {
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		timestamp: 1_700_000_000_000,
		...overrides,
	});
const astra = () => createCodexModel("gpt-6-astra", { applyPatchToolType: "freeform" });

interface ResponsesItem {
	type: string;
	[key: string]: unknown;
}
const encodeFrames = (message: AssistantMessage, events: AssistantMessageEvent[] = eventsFor(message)) =>
	readSse(encodeStream(streamOf(events), "gpt-5-requested"));
const framesOf = (frames: SseFrame[], event: string) =>
	frames.filter(frame => frame.event === event).map(frame => frame.data);
/** Items of `type` from output_item.added/done frames, in order. */
function itemsOf(frames: SseFrame[], type: string): ResponsesItem[] {
	const items = frames
		.filter(frame => frame.event === "response.output_item.added" || frame.event === "response.output_item.done")
		.map(frame => frame.data.item as ResponsesItem);
	return items.filter(item => item.type === type);
}

describe("openai-responses parseRequest", () => {
	it("parses an input array with mixed message + reasoning + function_call + function_call_output", () => {
		const reasoningItem = {
			type: "reasoning",
			id: "rs_abc",
			summary: [{ type: "summary_text", text: "Arithmetic." }],
		};
		const parsed = parseRequest({
			model: "gpt-5.3-codex-spark",
			instructions: "You are X",
			input: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "what's 2+2?" }] },
				{
					type: "message",
					role: "assistant",
					id: "msg_commentary",
					phase: "commentary",
					content: [
						{ type: "output_text", text: "Let me " },
						{ type: "output_text", text: "think." },
					],
				},
				reasoningItem,
				{ type: "function_call", id: "fc_item_999", call_id: "call_42", name: "math", arguments: '{"a":2,"b":2}' },
				{ type: "function_call_output", call_id: "call_42", output: "4" },
			],
			tools: [{ type: "function", name: "math", parameters: { type: "object" }, strict: true }],
			tool_choice: { type: "function", name: "math" },
			max_output_tokens: 1024,
			temperature: 0.1,
			top_p: 0.9,
			reasoning: { effort: "high", summary: "detailed" },
			store: true,
			previous_response_id: "resp_prev",
			stream: true,
		});

		expect(parsed).toMatchObject({ modelId: "gpt-5.3-codex-spark", stream: true });
		expect(parsed.context.systemPrompt).toEqual(["You are X"]);
		expect(parsed.context.messages).toMatchObject([
			{ role: "user", content: "what's 2+2?" },
			{
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.3-codex-spark",
				content: [
					{
						type: "text",
						text: "Let me think.",
						textSignature: JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" }),
					},
					{
						type: "thinking",
						thinking: "Arithmetic.",
						thinkingSignature: JSON.stringify(reasoningItem),
						itemId: "rs_abc",
					},
					// call_id and item id are distinct.
					{
						type: "toolCall",
						id: "call_42",
						name: "math",
						arguments: { a: 2, b: 2 },
						thoughtSignature: "fc_item_999",
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "call_42",
				toolName: "math",
				content: [{ type: "text", text: "4" }],
				isError: false,
			},
		]);
		expect(parsed.context.tools).toMatchObject([{ name: "math", strict: true }]);
		expect(parsed.options).toMatchObject({
			maxOutputTokens: 1024,
			temperature: 0.1,
			topP: 0.9,
			toolChoice: { name: "math" },
			reasoning: Effort.High,
		});
		// Only summary "none" hides thinking; `store`/`previous_response_id` are not plumbed through.
		expect(parsed.options.hideThinkingSummary).toBeUndefined();
		expect(parsed.options.extra).toBeUndefined();
	});

	it.each(["off", "none"])("forwards effort %s as Codex none", async effort => {
		const { context, options } = parseRequest({ model: "gpt-6-astra", input: "hi", reasoning: { effort } });
		const body = await buildTransformedCodexRequestBody(astra(), context, {
			forceReasoningOff: options.forceReasoningOff,
		});
		expect(body.reasoning?.effort).toBe("none");
	});

	it("requests a summary without overriding the provider's default effort", async () => {
		const { context, options } = parseRequest({ model: "gpt-6-astra", input: "hi", reasoning: { summary: "auto" } });
		const body = await buildTransformedCodexRequestBody(astra(), context, {
			reasoningSummary: options.reasoningSummary,
		});
		expect(body.reasoning).toEqual({ summary: "auto" });
	});

	it("requests a summary without forcing an effort on OpenAI Responses hosts", () => {
		const { context, options } = parseRequest({ model: "gpt-5.2", input: "hi", reasoning: { summary: "detailed" } });
		const { params } = buildParams(
			responsesModel("gpt-5.2"),
			context,
			{ reasoningSummary: options.reasoningSummary },
			undefined,
		);
		expect(params.reasoning).toEqual({ summary: "detailed" });
	});

	it("treats documented null controls as omitted and rejects null in non-nullable fields", () => {
		const parsed = parseRequest({
			model: "m",
			input: "hi",
			temperature: null,
			top_p: null,
			max_output_tokens: null,
			reasoning: { effort: "low", summary: null },
		});
		for (const key of ["temperature", "topP", "maxOutputTokens", "hideThinkingSummary"]) {
			expect(parsed.options).not.toHaveProperty(key);
		}
		expect(parsed.options.reasoning).toBe(Effort.Low);
		expect(parseRequest({ model: "m", input: "hi", reasoning: null }).options).not.toHaveProperty("reasoning");
		expect(() => parseRequest({ model: "m", input: "hi", prompt_cache_key: null })).toThrow(/prompt_cache_key/);
		expect(() => parseRequest({ model: "m", input: "hi", temperature: "0.5" })).toThrow(/temperature/);
	});

	it("coerces a message item with content:null to an empty content array (Codex #10956)", () => {
		const parsed = parseRequest({ model: "m", input: [{ type: "message", role: "user", content: null }] });
		const empty = parsed.context.messages[0];
		if (empty?.role !== "user") throw new Error("expected user");
		expect(empty.content).toEqual([]);
		// The native replay clone carries `[]` too, never the null.
		expect((empty.providerPayload as { items: Array<{ content?: unknown }> }).items[0]?.content).toEqual([]);
	});

	it("accepts a bare string input, string message content, and system input items", () => {
		expect(parseRequest({ model: "m", input: "hi" }).context.messages).toMatchObject([
			{ role: "user", content: "hi" },
		]);
		const parsed = parseRequest({
			model: "m",
			instructions: "top-level instructions",
			input: [
				{ role: "system", content: "system from easy input" },
				{ role: "user", content: "hello" },
				{ role: "assistant", content: "hi there" },
				{ type: "message", role: "system", content: [{ type: "input_text", text: "structured system" }] },
			],
		});
		expect(parsed.context.systemPrompt).toEqual([
			"top-level instructions",
			"system from easy input",
			"structured system",
		]);
		expect(parsed.context.messages).toMatchObject([
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "hi there" }] },
		]);
	});

	it("creates a synthetic assistant when reasoning comes before any assistant message", () => {
		const reasoningItem = { type: "reasoning", id: "rs_x", content: [{ type: "reasoning_text", text: "hmm" }] };
		expect(parseRequest({ model: "m", input: [reasoningItem] }).context.messages).toMatchObject([
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm", thinkingSignature: JSON.stringify(reasoningItem), itemId: "rs_x" },
				],
			},
		]);
	});

	it.each([
		{ name: "a missing model", body: { model: undefined, input: "hi" }, error: /model/ },
		{
			name: "a function output image with an empty source",
			body: {
				input: [
					{
						type: "function_call_output",
						call_id: "c",
						output: [{ type: "input_image", image_url: "", file_id: null }],
					},
				],
			},
			error: /at least one of `image_url` or `file_id`/,
		},
		{
			name: "file blocks in tool outputs",
			body: {
				input: [
					{
						type: "function_call_output",
						call_id: "c",
						output: [{ type: "input_file", filename: "report.pdf", file_data: "opaque" }],
					},
				],
			},
			error: /input_file/,
		},
		{
			name: "raw prompt_cache_options",
			body: { input: "hi", prompt_cache_options: { mode: "explicit", ttl: "30m" } },
			error: "prompt_cache_options and prompt_cache_breakpoint are unsupported",
		},
		{
			name: "a raw prompt_cache_breakpoint",
			body: {
				input: [
					{
						role: "user",
						content: [{ type: "input_text", text: "hi", prompt_cache_breakpoint: { mode: "explicit" } }],
					},
				],
			},
			error: "prompt_cache_options and prompt_cache_breakpoint are unsupported",
		},
		{
			name: "malformed known computer items instead of accepting them as opaque hosted items",
			body: { input: [{ type: "computer_call", id: "item_only" }] },
			error: /computer_call|call_id|valid bridged Responses input item/,
		},
	])("rejects $name", ({ body, error }) => {
		expect(() => parseRequest({ model: "gpt-5.6-sol", ...body })).toThrow(error);
	});

	it("preserves canonical multimodal order and nullable fallback sources", () => {
		const imageData = Buffer.from("tool image").toString("base64");
		const parsed = parseRequest({
			model: "gpt-5.6-sol",
			input: [
				{ type: "function_call", id: "fc_read", call_id: "call_read", name: "read", arguments: "{}" },
				{
					type: "function_call_output",
					call_id: "call_read",
					output: [
						{
							type: "input_image",
							image_url: `data:image/png;base64,${imageData}`,
							file_id: null,
							detail: "original",
						},
						{ type: "input_text", text: "Read image file [image/png]" },
						{ type: "input_image", image_url: "", file_id: "file_image_123", detail: null },
					],
				},
			],
		});
		expect(parsed.context.messages[1]).toMatchObject({
			role: "toolResult",
			content: [
				{ type: "image", data: imageData, mimeType: "image/png", detail: "original" },
				{ type: "text", text: "Read image file [image/png]" },
				{
					type: "image",
					data: "",
					mimeType: "application/octet-stream",
					providerFile: { provider: "openai", id: "file_image_123" },
				},
			],
		});
	});

	it("concatenates legacy function output text while retaining inline images", () => {
		const imageData = Buffer.from("legacy image").toString("base64");
		const parsed = parseRequest({
			model: "gpt-5.6-sol",
			input: [
				{
					type: "function_call_output",
					call_id: "call_legacy",
					output: [
						{ type: "output_text", text: "foo" },
						{ type: "text", text: "bar" },
						{ type: "refusal", refusal: "no" },
						{ type: "input_image", image_url: `data:image/png;base64,${imageData}` },
					],
				},
			],
		});
		expect(parsed.context.messages[0]).toMatchObject({
			role: "toolResult",
			content: [
				{ type: "text", text: "foobar[refusal: no]" },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
		});
	});

	it("round-trips Pi image-read image forms as native function output blocks", () => {
		const imageData = Buffer.from("read tool image").toString("base64");
		const imageUrl = "https://blob.example.invalid/read-image.png";
		const fileId = "file_read_image_123";
		const image = { type: "image" as const, data: imageData, mimeType: "image/png" };
		const context: Context = {
			messages: [
				responsesAssistant([{ type: "toolCall", id: "call_read", name: "read", arguments: {} }], {
					stopReason: "toolUse",
				}),
				{
					role: "toolResult",
					toolCallId: "call_read",
					toolName: "read",
					content: [
						{ type: "text", text: "Read image file [image/png]" },
						{ ...image, detail: "original" },
						{ ...image, detail: "high", url: imageUrl },
						{ ...image, detail: "low", providerFile: { provider: "openai", id: fileId } },
					],
					isError: false,
					timestamp: 2,
				},
			],
		};
		const outputOf = (input: ResponseInput) => input.find(item => item.type === "function_call_output");

		const wireInput = replayInput(context);
		expect(outputOf(wireInput)).toMatchObject({
			output: [
				{ type: "input_text", text: "Read image file [image/png]" },
				{ type: "input_image", detail: "original", image_url: `data:image/png;base64,${imageData}` },
				{ type: "input_image", detail: "high", image_url: imageUrl },
				{ type: "input_image", detail: "low", file_id: fileId },
			],
		});
		expect(wireInput.some(item => "role" in item && item.role === "user")).toBe(false);

		const parsed = parseRequest({ model: "gpt-5.6-sol", input: wireInput });
		const opaque = { type: "image" as const, data: "", mimeType: "application/octet-stream" };
		expect(parsed.context.messages.find(message => message.role === "toolResult")?.content).toEqual([
			{ type: "text", text: "Read image file [image/png]" },
			{ ...image, detail: "original" },
			{ ...opaque, detail: "high", url: imageUrl },
			{ ...opaque, detail: "low", providerFile: { provider: "openai", id: fileId } },
		]);
		expect(outputOf(replayInput(parsed.context))).toEqual(outputOf(wireInput));
	});

	it("round-trips array-valued custom tool outputs without demoting them", () => {
		const imageUrl = `data:image/png;base64,${Buffer.from("custom tool image").toString("base64")}`;
		const parsed = parseRequest({
			model: "gpt-5.6-sol",
			input: [
				{ type: "custom_tool_call", call_id: "call_patch", name: "apply_patch", input: "*** Begin Patch" },
				{
					type: "custom_tool_call_output",
					call_id: "call_patch",
					output: [
						{ type: "input_text", text: "Rendered patch preview" },
						{ type: "input_image", image_url: imageUrl, detail: "high" },
					],
				},
			],
		});
		expect(parsed.context.messages[1]).toMatchObject({ role: "toolResult", toolName: "apply_patch" });

		const replay = replayInput(parsed.context, responsesModel("gpt-5.6-sol", { applyPatchToolType: "freeform" }));
		expect(replay.find(item => item.type === "custom_tool_call_output")).toMatchObject({
			output: [
				{ type: "input_text", text: "Rendered patch preview" },
				{ type: "input_image", detail: "high", image_url: imageUrl },
			],
		});
		expect(replay.some(item => item.type === "function_call_output")).toBe(false);
	});

	it("parses GA computer tools, calls, screenshot refs, forced choice, and include losslessly", () => {
		const imageUrl = "https://example.invalid/capture/%E2%98%83.png?sig=a%2Fb+c&raw=✓";
		const safetyChecks = [{ id: "safe_1", code: "confirm_domain", message: "Open example.invalid?" }];
		const click = { type: "click", button: "left", x: 17, y: 29, keys: ["SHIFT"] };
		const batch = [
			{ type: "keypress", keys: ["CTRL", "L"] },
			{ type: "type", text: imageUrl },
		];
		const include = ["computer_call_output.output.image_url", "reasoning.encrypted_content"];
		const pairs = [
			{
				wire: { action: click },
				actions: [click],
				checks: safetyChecks,
				screenshot: { type: "computer_screenshot", file_id: "file_电脑_01/%2F" },
				failed: true,
			},
			{
				wire: { actions: batch },
				actions: batch,
				checks: [],
				screenshot: { type: "computer_screenshot", image_url: imageUrl },
			},
			// An explicitly empty batch falls back to the singular action.
			{
				wire: { actions: [], action: click },
				actions: [click],
				checks: [],
				screenshot: { type: "computer_screenshot", image_url: imageUrl },
			},
		];
		const parsed = parseRequest({
			model: "gpt-5.4",
			tools: [{ type: "computer" }],
			tool_choice: { type: "computer" },
			include,
			input: pairs.flatMap(({ wire, checks, screenshot, failed }, n) => [
				{
					type: "computer_call",
					id: `item_${n}`,
					call_id: `call_${n}`,
					...wire,
					pending_safety_checks: checks,
					status: "completed",
				},
				{
					type: "computer_call_output",
					call_id: `call_${n}`,
					output: screenshot,
					acknowledged_safety_checks: checks,
					...(failed && { status: "failed" }),
				},
			]),
		});

		expect(parsed.context.tools).toEqual([
			{ name: "computer", description: "", parameters: {}, native: { type: "computer" } },
		]);
		expect(parsed.options).toMatchObject({ toolChoice: { type: "computer" }, include });
		expect(parsed.context.messages).toMatchObject(
			pairs.flatMap(({ actions, checks, screenshot, failed = false }, n) => [
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: `call_${n}`,
							name: "computer",
							arguments: { actions },
							providerMetadata: {
								type: "computer",
								providerItemId: `item_${n}`,
								actions,
								pendingSafetyChecks: checks,
							},
						},
					],
				},
				{
					role: "toolResult",
					content: [],
					isError: failed,
					providerMetadata: { type: "computer", screenshot, acknowledgedSafetyChecks: checks },
				},
			]),
		);
	});

	it.each([
		{ role: "user" as const, carrier: "user", text: "inspect these" },
		{ role: "system" as const, carrier: "developer", text: "Inspect this policy image" },
	])("preserves $role input image and file refs as replayable native payload", ({ role, carrier, text }) => {
		const nativeItem = {
			type: "message" as const,
			role,
			content: [
				{ type: "input_text" as const, text },
				{ type: "input_image" as const, file_id: "file_image_电脑/%2F", detail: "original" as const },
				{
					type: "input_image" as const,
					image_url: "https://example.invalid/image?sig=a%2Fb+✓",
					detail: "auto" as const,
				},
				{ type: "input_file" as const, file_url: "https://example.invalid/context/%E9%9B%AA.pdf?sig=a%2Fb+✓" },
			],
		};
		const parsed = parseRequest({ model: "gpt-5.4", input: [nativeItem] });
		expect(parsed.context.systemPrompt).toBeUndefined();
		// The text carrier holds no `[image:` / `[file:` placeholders.
		expect(parsed.context.messages).toMatchObject([
			{
				role: carrier,
				content: text,
				providerPayload: { type: "openaiResponsesHistory", items: [nativeItem], dt: true },
			},
		]);
		const replay = buildResponsesInput({
			model: responsesModel("gpt-5.4"),
			context: parsed.context,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: true,
			nativeHistory: { replay: true, filterReasoning: false },
		});
		expect(replay).toEqual([nativeItem]);
	});

	it("replays Codex 0.154 additional_tools in original input order without top-level tools", () => {
		const additionalToolsItem = capturedCodex0154Tools.additional_tools[0]!;
		const parsed = parseRequest({
			model: capturedCodex0154Tools.model,
			input: [additionalToolsItem, { type: "message", role: "user", content: "create add.sh" }],
			tool_choice: capturedCodex0154Tools.tool_choice,
			parallel_tool_calls: capturedCodex0154Tools.parallel_tool_calls,
		});
		expect(convertOpenAICodexResponsesTools(parsed.context.tools ?? [], astra())).toEqual([]);
		const replayed = convertCodexResponsesMessages(astra(), parsed.context);
		expect(replayed.filter(item => item.type === "additional_tools")).toHaveLength(1);
		// JSON import widens literals (`role: string`); compare values, not the wire union.
		expect(replayed[0] as unknown).toEqual(additionalToolsItem);
	});

	it.each(["none", "required"] as const)(
		"keeps tool_choice %s when tools arrive only as additional_tools",
		async toolChoice => {
			const parsed = parseRequest({
				model: capturedCodex0154Tools.model,
				input: [
					capturedCodex0154Tools.additional_tools[0]!,
					{ type: "message", role: "user", content: "create add.sh" },
				],
				tool_choice: toolChoice,
			});
			expect(parsed.context.tools).toBeUndefined();
			expect(parsed.options.toolChoice).toBe(toolChoice);
			const body = await buildTransformedCodexRequestBody(astra(), parsed.context, { toolChoice });
			expect(body.tool_choice).toBe(toolChoice);
			expect(body.input?.some(item => item.type === "additional_tools")).toBe(true);
		},
	);

	it("keeps repeated additional_tools declarations in input order", () => {
		const declare = (name: string) => ({
			type: "additional_tools" as const,
			role: "developer" as const,
			tools: [{ type: "namespace" as const, name, description: "", tools: [] }],
		});
		const parsed = parseRequest({
			model: "gpt-6-astra",
			input: [declare("functions"), { type: "message", role: "user", content: "hi" }, declare("clock")],
		});
		expect(convertCodexResponsesMessages(astra(), parsed.context)).toMatchObject([
			declare("functions"),
			{ role: "user" },
			declare("clock"),
		]);
	});

	it("round-trips captured namespaced exec calls through streamed output and history", async () => {
		const roundtrip = capturedCodex0154Tools.roundtrip.input;
		const parsed = parseRequest({ model: capturedCodex0154Tools.model, input: roundtrip });
		const message = parsed.context.messages.find(m => m.role === "assistant");
		if (message?.role !== "assistant") throw new Error("expected assistant tool call");
		const wireCall = { type: "custom_tool_call", name: "exec", namespace: "functions", call_id: "call_wire_probe" };

		expect(encodeResponse(message, capturedCodex0154Tools.model).output).toEqual([
			{ ...wireCall, id: "ctc_wire_probe", input: roundtrip[0]!.input, status: "completed" },
		]);
		const frames = await encodeFrames(message, eventsFor(message, { argumentDeltas: false }));
		expect(itemsOf(frames, "custom_tool_call")).toMatchObject([wireCall, wireCall]);
		expect(convertCodexResponsesMessages(astra(), parsed.context)).toMatchObject([
			{ ...wireCall, input: roundtrip[0]!.input },
			{
				type: "custom_tool_call_output",
				call_id: "call_wire_probe",
				output: roundtrip[1]!.output!.map(block => block.text).join("\n"),
			},
		]);
	});

	it("round-trips namespaced function_call history", () => {
		const call = {
			type: "function_call",
			id: "fc_wait",
			call_id: "call_wait",
			name: "wait",
			namespace: "functions",
			arguments: '{"cell_id":"cell_1"}',
		};
		const parsed = parseRequest({
			model: "gpt-6-astra",
			input: [call, { type: "function_call_output", call_id: "call_wait", output: "done" }],
		});
		const message = parsed.context.messages.find(m => m.role === "assistant");
		if (message?.role !== "assistant") throw new Error("expected assistant function call");
		expect(encodeResponse(message, "gpt-6-astra").output).toEqual([{ ...call, status: "completed" }]);
		expect(
			convertCodexResponsesMessages(createCodexModel("gpt-6-astra"), parsed.context).find(
				item => item.type === "function_call",
			),
		).toMatchObject({ call_id: "call_wait", name: "wait", namespace: "functions" });
	});
});

describe("openai-responses encodeResponse", () => {
	it("encodes reasoning + message + function_call output items", () => {
		const reasoningItem = { type: "reasoning", id: "rs_signed", summary: [{ type: "summary_text", text: "aloud" }] };
		const message = responsesAssistant(
			[
				{
					type: "thinking",
					thinking: "aloud",
					thinkingSignature: JSON.stringify(reasoningItem),
					itemId: "rs_signed",
				},
				{ type: "text", text: "Hello " },
				{ type: "text", text: "world" },
				{
					type: "toolCall",
					id: "call_t1",
					name: "math",
					arguments: { a: 1, b: 2 },
					thoughtSignature: "fc_item_t1",
				},
			],
			{
				usage: usage({ input: 10, output: 20, cacheRead: 4, cacheWrite: 6, reasoningTokens: 5 }),
				stopReason: "toolUse",
			},
		);
		const body = encodeResponse(message, "gpt-5-requested");
		expect(body).toMatchObject({
			id: expect.stringMatching(/^resp_/),
			object: "response",
			status: "completed",
			incomplete_details: null,
			model: "gpt-5-requested",
			created_at: 1_700_000_000,
			usage: {
				input_tokens: 20,
				input_tokens_details: { cached_tokens: 4 },
				output_tokens: 20,
				output_tokens_details: { reasoning_tokens: 5 },
				total_tokens: 40,
			},
		});
		expect(body.output).toMatchObject([
			reasoningItem,
			// Consecutive text collapses into one message item.
			{
				type: "message",
				role: "assistant",
				content: [
					{ type: "output_text", text: "Hello ", annotations: [] },
					{ type: "output_text", text: "world", annotations: [] },
				],
			},
			// The wire id comes from thoughtSignature, distinct from call_id.
			{
				type: "function_call",
				id: "fc_item_t1",
				call_id: "call_t1",
				name: "math",
				arguments: '{"a":1,"b":2}',
				status: "completed",
			},
		]);
		expect((body.output as ResponsesItem[])[0]).toEqual(reasoningItem);
	});

	it("encodes assistant message phase from text signatures", () => {
		const phased = (text: string, id: string, phase: string) => ({
			type: "text" as const,
			text,
			textSignature: JSON.stringify({ v: 1, id, phase }),
		});
		const body = encodeResponse(
			responsesAssistant([
				phased("Update", "msg_commentary", "commentary"),
				phased("Final", "msg_final", "final_answer"),
			]),
			"gpt-5-requested",
		);
		const message = (id: string, phase: string, text: string) => ({
			type: "message",
			id,
			role: "assistant",
			status: "completed",
			phase,
			content: [{ type: "output_text", text, annotations: [] }],
		});
		expect(body.output).toMatchObject([
			message("msg_commentary", "commentary", "Update"),
			message("msg_final", "final_answer", "Final"),
		]);
	});

	it("builds a GA computer_call output item from typed metadata", () => {
		const actions = [
			{ type: "move" as const, x: 400, y: 250, keys: null },
			{ type: "click" as const, button: "left" as const, x: 400, y: 250 },
		];
		const pendingSafetyChecks = [{ id: "safe_click", code: null, message: "Confirm click" }];
		const message = responsesAssistant(
			[
				{
					type: "toolCall",
					id: "call_computer_9",
					name: "computer",
					arguments: { actions },
					providerMetadata: { type: "computer", providerItemId: "item_computer_9", actions, pendingSafetyChecks },
				},
			],
			{ stopReason: "toolUse" },
		);
		expect(encodeResponse(message, "gpt-5.4").output).toEqual([
			{
				type: "computer_call",
				id: "item_computer_9",
				call_id: "call_computer_9",
				actions,
				pending_safety_checks: pendingSafetyChecks,
				status: "completed",
			},
		]);
	});

	it("marks length-limited responses incomplete", () => {
		const body = encodeResponse(
			responsesAssistant([{ type: "text", text: "partial" }], { stopReason: "length" }),
			"m",
		);
		expect(body).toMatchObject({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
	});
});

describe("openai-responses encodeStream", () => {
	it("streams reasoning, text, and function-call flows between response.created and response.completed", async () => {
		const frames = await encodeFrames(
			responsesAssistant(
				[
					{ type: "thinking", thinking: "step 1", thinkingSignature: "rs_s1", itemId: "rs_s1" },
					{ type: "text", text: "Hi!" },
					{ type: "toolCall", id: "call_x", name: "math", arguments: { a: 1 }, thoughtSignature: "fc_x" },
				],
				{ usage: usage({ input: 1, output: 2 }), stopReason: "toolUse" },
			),
		);
		const names = frames.map(frame => frame.event);
		expect(frames.at(-1)?.raw).toBe("[DONE]");
		const order = [
			"response.created",
			"response.reasoning_summary_text.delta",
			"response.reasoning_summary_text.done",
			"response.output_text.delta",
			"response.output_text.done",
			"response.function_call_arguments.delta",
			"response.function_call_arguments.done",
			"response.completed",
		].map(name => names.indexOf(name));
		expect(order[0]).toBe(0);
		expect(order).toEqual(order.toSorted((a, b) => a - b));

		const first = (event: string) => framesOf(frames, event)[0];
		expect(first("response.reasoning_summary_text.delta")).toMatchObject({
			item_id: "rs_s1",
			output_index: 0,
			delta: "step 1",
		});
		expect(first("response.output_text.delta")).toMatchObject({
			item_id: expect.stringMatching(/^msg_/),
			output_index: 1,
			delta: "Hi!",
			logprobs: [],
		});
		expect(first("response.output_text.done")).toMatchObject({ text: "Hi!", logprobs: [] });
		expect(itemsOf(frames, "message").at(-1)).toMatchObject({
			status: "completed",
			content: [{ type: "output_text", text: "Hi!", annotations: [] }],
		});
		// Argument frames stream under the call's one item ID (its thoughtSignature here), never its call ID.
		expect(first("response.function_call_arguments.delta")).toMatchObject({
			item_id: "fc_x",
			output_index: 2,
			delta: '{"a":1}',
		});
		expect(first("response.function_call_arguments.done")).toMatchObject({
			item_id: "fc_x",
			arguments: '{"a":1}',
			name: "math",
		});
		expect(first("response.completed")).toMatchObject({
			response: {
				status: "completed",
				model: "gpt-5-requested",
				output: [
					{ type: "reasoning" },
					{ type: "message" },
					{ type: "function_call", id: "fc_x", call_id: "call_x", name: "math", arguments: '{"a":1}' },
				],
			},
		});
	});

	it("streams a GA computer_call with provider item id, actions, and safety checks", async () => {
		const actions = [{ type: "scroll" as const, x: 120, y: 240, scroll_x: 0, scroll_y: 650, keys: [] }];
		const pendingSafetyChecks = [{ id: "safe_scroll", code: "scroll_page", message: null }];
		const message = responsesAssistant(
			[
				{
					type: "toolCall",
					id: "call_stream_computer",
					name: "computer",
					arguments: actions[0],
					providerMetadata: {
						type: "computer",
						providerItemId: "item_stream_computer",
						actions,
						pendingSafetyChecks,
					},
				},
			],
			{ stopReason: "toolUse" },
		);
		const frames = await encodeFrames(message, eventsFor(message, { argumentDeltas: false }));
		const item = {
			type: "computer_call",
			id: "item_stream_computer",
			call_id: "call_stream_computer",
			actions,
			pending_safety_checks: pendingSafetyChecks,
		};
		expect(itemsOf(frames, "computer_call")).toEqual([
			{ ...item, status: "in_progress" },
			{ ...item, status: "completed" },
		]);
		expect(frames.map(frame => frame.event)).not.toContain("response.function_call_arguments.delta");
		expect(framesOf(frames, "response.completed")[0]).toMatchObject({
			response: { output: [{ ...item, status: "completed" }] },
		});
	});

	it("keeps interleaved reasoning, text, and computer items open by content index", async () => {
		const computerCall: ToolCall = {
			type: "toolCall",
			id: "call_interleaved",
			name: "computer",
			arguments: {},
			providerMetadata: {
				type: "computer",
				providerItemId: "item_interleaved",
				actions: [{ type: "screenshot" }],
				pendingSafetyChecks: [],
			},
		};
		const partial = responsesAssistant(
			[
				{ type: "thinking", thinking: "think", itemId: "rs_interleaved" },
				computerCall,
				{ type: "text", text: "answer" },
			],
			{ stopReason: "toolUse" },
		);
		const frames = await encodeFrames(partial, [
			{ type: "start", partial },
			{ type: "thinking_start", contentIndex: 0, partial },
			{ type: "toolcall_start", contentIndex: 1, partial },
			{ type: "text_start", contentIndex: 2, partial },
			{ type: "thinking_delta", contentIndex: 0, delta: "think", partial },
			{ type: "text_delta", contentIndex: 2, delta: "answer", partial },
			{ type: "toolcall_end", contentIndex: 1, toolCall: computerCall, partial },
			{ type: "thinking_end", contentIndex: 0, content: "think", partial },
			{ type: "text_end", contentIndex: 2, content: "answer", partial },
			{ type: "done", reason: "toolUse", message: partial },
		]);
		expect(framesOf(frames, "response.reasoning_summary_text.delta")).toMatchObject([{ delta: "think" }]);
		expect(framesOf(frames, "response.output_text.delta")).toMatchObject([{ delta: "answer" }]);
		expect(itemsOf(frames, "computer_call").map(item => item.status)).toContain("completed");
	});

	it("streams assistant message phase from text signatures", async () => {
		const textSignature = JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" });
		const frames = await encodeFrames(responsesAssistant([{ type: "text", text: "Working", textSignature }]));
		const phased = { id: "msg_commentary", phase: "commentary" };
		expect(itemsOf(frames, "message")).toMatchObject([phased, phased]);
		expect(framesOf(frames, "response.completed")[0]).toMatchObject({ response: { output: [phased] } });
	});

	it("routes late tool-call deltas by contentIndex after later parallel starts", async () => {
		const callA: ToolCall = { type: "toolCall", id: "call_a", name: "edit", arguments: { input: "first" } };
		const callB: ToolCall = { type: "toolCall", id: "call_b", name: "read", arguments: { path: "second" } };
		const partial = responsesAssistant([callA, callB], { stopReason: "toolUse" });
		const frames = await encodeFrames(partial, [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_start", contentIndex: 1, partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"input":"first"}', partial },
			{ type: "toolcall_end", contentIndex: 0, toolCall: callA, partial },
			{ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"second"}', partial },
			{ type: "toolcall_end", contentIndex: 1, toolCall: callB, partial },
			{ type: "done", reason: "toolUse", message: partial },
		]);
		const args = [
			{ output_index: 0, arguments: '{"input":"first"}' },
			{ output_index: 1, arguments: '{"path":"second"}' },
		];
		expect(framesOf(frames, "response.function_call_arguments.delta")).toMatchObject(
			args.map(({ output_index, arguments: delta }) => ({ output_index, delta })),
		);
		expect(framesOf(frames, "response.function_call_arguments.done")).toMatchObject(args);
		const done = framesOf(frames, "response.output_item.done").map(data => data.item);
		expect(framesOf(frames, "response.completed")).toMatchObject([{ response: { output: done } }]);
		expect(done).toMatchObject([
			{ call_id: "call_a", name: "edit", arguments: '{"input":"first"}' },
			{ call_id: "call_b", name: "read", arguments: '{"path":"second"}' },
		]);
	});

	it("names a signed tool call by its signature in every event, without repeating it per argument delta", async () => {
		// A client checks that every event of an item names the ID its added item carried (the OpenAI Node SDK throws
		// "expected item_id" otherwise). Gemini signatures run to tens of KB, so the call is held and its argument
		// text goes out in one delta.
		const signature = `sig_${"A".repeat(20_000)}`;
		const call: ToolCall = {
			type: "toolCall",
			id: "call_s",
			name: "edit",
			arguments: {},
			thoughtSignature: signature,
		};
		const message = responsesAssistant([call], { stopReason: "toolUse" });
		const frames = await encodeFrames(message, [
			{ type: "start", partial: message },
			{ type: "toolcall_start", contentIndex: 0, partial: message },
			...['{"path":', '"a.ts",', '"text":"x"}'].map(delta => ({
				type: "toolcall_delta" as const,
				contentIndex: 0,
				delta,
				partial: message,
			})),
			{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message },
			{ type: "done", reason: "toolUse", message },
		]);
		expect(framesOf(frames, "response.output_item.added")).toMatchObject([{ item: { id: signature } }]);
		expect(framesOf(frames, "response.function_call_arguments.delta")).toMatchObject([
			{ item_id: signature, delta: '{"path":"a.ts","text":"x"}' },
		]);
		expect(framesOf(frames, "response.function_call_arguments.done")).toMatchObject([{ item_id: signature }]);
		expect(framesOf(frames, "response.completed")).toMatchObject([{ response: { output: [{ id: signature }] } }]);
		// The finished item carries it too, so a client's replay restores it.
		const [done] = framesOf(frames, "response.output_item.done").map(data => data.item as ResponsesItem);
		expect(done.id).toBe(signature);
		const replayed = parseRequest({ model: "m", input: [done] });
		const replayedCall = replayed.context.messages
			.flatMap(entry => (entry.role === "assistant" ? entry.content : []))
			.find(block => block.type === "toolCall");
		expect(replayedCall?.thoughtSignature).toBe(signature);
	});

	// These APIs can attach a Gemini call's signature after toolcall_start.
	it.each([
		{ api: "openai-completions", model: "google/gemini-3.1-pro-preview" },
		{ api: "google-interactions", model: "gemini-3.1-pro-preview" },
	] as const)(
		"holds a Gemini call from $api until toolcall_end, then streams it under its signature",
		async ({ api, model }) => {
			const unsigned: ToolCall = { type: "toolCall", id: "call_a", name: "edit", arguments: { path: "a.ts" } };
			const signed: ToolCall = { ...unsigned, thoughtSignature: "sig_late" };
			const partial = responsesAssistant([unsigned], { api, model, stopReason: "toolUse" });
			const final = responsesAssistant([signed], { api, model, stopReason: "toolUse" });
			const frames = await encodeFrames(final, [
				{ type: "start", partial },
				{ type: "toolcall_start", contentIndex: 0, partial },
				{ type: "toolcall_delta", contentIndex: 0, delta: '{"path":', partial },
				{ type: "toolcall_delta", contentIndex: 0, delta: '"a.ts"}', partial },
				{ type: "toolcall_end", contentIndex: 0, toolCall: signed, partial },
				{ type: "done", reason: "toolUse", message: final },
			]);
			// The added item goes out first, then the held argument text in one delta, all under the final ID.
			const callFrames = frames.filter(
				frame =>
					frame.event.startsWith("response.output_item.") ||
					frame.event.startsWith("response.function_call_arguments."),
			);
			expect(callFrames).toMatchObject([
				{ event: "response.output_item.added", data: { output_index: 0, item: { id: "sig_late" } } },
				{
					event: "response.function_call_arguments.delta",
					data: { item_id: "sig_late", delta: '{"path":"a.ts"}' },
				},
				{ event: "response.function_call_arguments.done", data: { item_id: "sig_late" } },
				{ event: "response.output_item.done", data: { output_index: 0, item: { id: "sig_late" } } },
			]);
			expect(framesOf(frames, "response.completed")).toMatchObject([{ response: { output: [{ id: "sig_late" }] } }]);
		},
	);

	it("sends a held call under its signature when the provider stream fails before toolcall_end", async () => {
		const call: ToolCall = {
			type: "toolCall",
			id: "call_a",
			name: "edit",
			arguments: {},
			thoughtSignature: "sig_cut",
		};
		const failed = responsesAssistant([call], {
			api: "openai-completions",
			model: "gemini-3.1-pro-preview",
			stopReason: "error",
			errorMessage: "upstream reset",
		});
		const frames = await encodeFrames(failed, [
			{ type: "start", partial: failed },
			{ type: "toolcall_start", contentIndex: 0, partial: failed },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"path":', partial: failed },
			{ type: "error", reason: "error", error: failed },
		]);
		expect(frames.filter(frame => frame.event.startsWith("response.output_item."))).toMatchObject([
			{ event: "response.output_item.added", data: { output_index: 0, item: { id: "sig_cut" } } },
			{ event: "response.output_item.done", data: { output_index: 0, item: { id: "sig_cut" } } },
		]);
		expect(framesOf(frames, "response.failed")).toMatchObject([
			{ response: { output: [{ id: "sig_cut", arguments: '{"path":' }] } },
		]);
	});

	it("streams another model's unsigned openai-completions call as it comes, under the ID it started with", async () => {
		// The call is not held: its argument deltas stream live, and a signature that lands at toolcall_end does not
		// change the item ID.
		const unsigned: ToolCall = { type: "toolCall", id: "call_a", name: "edit", arguments: { path: "a.ts" } };
		const signed: ToolCall = { ...unsigned, thoughtSignature: "sig_late" };
		const deepseek = { api: "openai-completions", model: "deepseek-chat", stopReason: "toolUse" } as const;
		const partial = responsesAssistant([unsigned], deepseek);
		const final = responsesAssistant([signed], deepseek);
		const frames = await encodeFrames(final, [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"path":', partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: '"a.ts"}', partial },
			{ type: "toolcall_end", contentIndex: 0, toolCall: signed, partial },
			{ type: "done", reason: "toolUse", message: final },
		]);
		const [added] = framesOf(frames, "response.output_item.added").map(data => data.item as ResponsesItem);
		expect(added.id).toEqual(expect.stringMatching(/^fc_/));
		expect(framesOf(frames, "response.function_call_arguments.delta").map(data => data.item_id)).toEqual([
			added.id,
			added.id,
		]);
		expect(framesOf(frames, "response.function_call_arguments.done")).toMatchObject([{ item_id: added.id }]);
		expect(framesOf(frames, "response.output_item.done")).toMatchObject([{ item: { id: added.id } }]);
		expect(framesOf(frames, "response.completed")).toMatchObject([{ response: { output: [{ id: added.id }] } }]);
	});

	// A client appends each added item at its output index: the OpenAI Node SDK's `accumulateResponse` throws
	// "missing output at index 1" when the added item at index 1 comes before the one at index 0. openai-completions
	// keeps a call open while text or reasoning streams, so a held call takes its index when its added item goes out.
	it.each([
		{ name: "a held Gemini call, then text", model: "gemini-3.1-pro-preview", follow: "text", held: true },
		{ name: "a held Gemini call, then reasoning", model: "gemini-3.1-pro-preview", follow: "thinking", held: true },
		{ name: "an unsigned call that is not held, then text", model: "deepseek-chat", follow: "text", held: false },
	] as const)("adds each item in output index order: $name", async ({ model, follow, held }) => {
		const unsigned: ToolCall = { type: "toolCall", id: "call_a", name: "edit", arguments: { path: "a.ts" } };
		const call: ToolCall = held ? { ...unsigned, thoughtSignature: "sig_order" } : unsigned;
		const after =
			follow === "text"
				? ({ type: "text", text: "done" } as const)
				: ({ type: "thinking", thinking: "check", thinkingSignature: "" } as const);
		const partial = responsesAssistant([call, after], { api: "openai-completions", model, stopReason: "toolUse" });
		const frames = await encodeFrames(partial, [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"a.ts"}', partial },
			...(follow === "text"
				? ([
						{ type: "text_start", contentIndex: 1, partial },
						{ type: "text_delta", contentIndex: 1, delta: "done", partial },
						{ type: "text_end", contentIndex: 1, content: "done", partial },
					] as const)
				: ([
						{ type: "thinking_start", contentIndex: 1, partial },
						{ type: "thinking_delta", contentIndex: 1, delta: "check", partial },
						{ type: "thinking_end", contentIndex: 1, content: "check", partial },
					] as const)),
			{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
			{ type: "done", reason: "toolUse", message: partial },
		]);
		const added = framesOf(frames, "response.output_item.added").map(data => ({
			index: data.output_index,
			item: data.item as ResponsesItem,
		}));
		expect(added.map(({ index }) => index)).toEqual([0, 1]);
		const idAt = new Map(added.map(({ index, item }) => [index, item.id]));
		// Each later event of an item names the output index its added item carried.
		for (const data of [
			...framesOf(frames, "response.function_call_arguments.delta"),
			...framesOf(frames, "response.function_call_arguments.done"),
		]) {
			expect(idAt.get(data.output_index)).toBe(data.item_id);
		}
		for (const data of framesOf(frames, "response.output_item.done")) {
			const item = data.item as ResponsesItem;
			expect(idAt.get(data.output_index)).toBe(item.id);
		}
		expect(framesOf(frames, "response.completed")).toMatchObject([
			{ response: { output: [{ id: idAt.get(0) }, { id: idAt.get(1) }] } },
		]);
		// A held call goes out after the item that followed it; a call that is not held keeps its start index.
		expect(idAt.get(held ? 1 : 0)).toEqual(held ? "sig_order" : expect.stringMatching(/^fc_/));
	});

	it("keeps a streamed tool call's item ID when the final message adds parts ahead of it", async () => {
		const call: ToolCall = { type: "toolCall", id: "call_d", name: "math", arguments: { a: 1 } };
		const partial = responsesAssistant([call], { stopReason: "toolUse" });
		const final = responsesAssistant([{ type: "thinking", thinking: "late" }, call], { stopReason: "toolUse" });
		const frames = await encodeFrames(final, [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"a":1}', partial },
			{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
			{ type: "done", reason: "toolUse", message: final },
		]);
		const [done] = framesOf(frames, "response.output_item.done").map(data => data.item as ResponsesItem);
		expect(framesOf(frames, "response.completed")).toMatchObject([
			{ response: { output: [{ type: "reasoning" }, { type: "function_call", call_id: "call_d", id: done.id }] } },
		]);
	});

	it("does not reuse a streamed item ID for a final item of another type", async () => {
		const text = { type: "text" as const, text: "hi", textSignature: JSON.stringify({ v: 1, id: "msg_1" }) };
		const partial = responsesAssistant([text]);
		const final = responsesAssistant([{ type: "thinking", thinking: "t" }, text]);
		const frames = await encodeFrames(final, [
			{ type: "start", partial },
			{ type: "text_start", contentIndex: 0, partial },
			{ type: "text_end", contentIndex: 0, content: "hi", partial },
			{ type: "done", reason: "stop", message: final },
		]);
		expect(framesOf(frames, "response.completed")).toMatchObject([
			{
				response: {
					output: [
						{ type: "reasoning", id: expect.stringMatching(/^rs_/) },
						{ type: "message", id: "msg_1" },
					],
				},
			},
		]);
	});

	it("emits response.incomplete for length-limited streams", async () => {
		const frames = await encodeFrames(
			responsesAssistant([{ type: "text", text: "partial" }], { stopReason: "length" }),
		);
		expect(frames.map(frame => frame.event)).not.toContain("response.completed");
		expect(framesOf(frames, "response.incomplete")).toMatchObject([
			{ response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
		]);
	});
});

describe("auth-gateway OpenAI Responses route", () => {
	it("rejects OpenAI image file IDs before dispatching to a non-Responses upstream", async () => {
		await using gw = await startMockGateway({ provider: "openai", id: "mock/file-id" });
		const response = await gw.post("/v1/responses", {
			model: "mock/file-id",
			input: [
				{
					type: "function_call_output",
					call_id: "c",
					output: [{ type: "input_image", file_id: "file_image_123" }],
				},
			],
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { message: expect.stringContaining("require a Responses-compatible upstream model") },
		});
		expect(gw.mock.calls).toHaveLength(0);
	});

	it("preserves the native computer tool, forced choice, and include in stream options", async () => {
		await using gw = await startMockGateway({
			provider: "openai",
			id: "mock/computer",
			responses: [{ content: ["ok"] }],
		});
		const include = ["computer_call_output.output.image_url", "reasoning.encrypted_content"];
		const response = await gw.post("/v1/responses", {
			model: "mock/computer",
			input: "inspect the desktop",
			tools: [{ type: "computer" }],
			tool_choice: { type: "computer" },
			include,
		});
		expect(response.status).toBe(200);
		await response.text();
		expect(gw.mock.calls).toHaveLength(1);
		expect(gw.mock.calls[0]!.context.tools).toEqual([
			{ name: "computer", description: "", parameters: {}, native: { type: "computer" } },
		]);
		expect(gw.mock.calls[0]!.options).toMatchObject({ toolChoice: { type: "computer" }, include });
	});
});
