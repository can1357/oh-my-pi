import { describe, expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
	convertOpenAICodexResponsesTools,
	normalizeCodexToolChoice,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams, mapOpenAIResponsesToolChoiceForTools } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { ResponseInput, ResponseStreamEvent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import {
	appendResponsesToolResultMessages,
	buildResponsesInput,
	convertResponsesAssistantMessage,
	processResponsesStream,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Context, Model, ModelSpec, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { sanitizeOpenAIResponsesHistoryItemsForReplay } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function model<TApi extends "openai-responses" | "openai-codex-responses">(
	api: TApi,
	id = "gpt-5.4",
	supportsComputerUse?: boolean,
): Model<TApi> {
	return buildModel({
		id,
		name: id,
		api,
		provider: api === "openai-responses" ? "openai" : "openai-codex",
		baseUrl: api === "openai-responses" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
		...(supportsComputerUse !== undefined ? { supportsComputerUse } : {}),
	} as ModelSpec<TApi>);
}

const computerTool: Tool = {
	name: "computer",
	description: "Control the host desktop",
	parameters: type({}),
	native: { type: "computer" },
};

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.4",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

async function* events(items: unknown[]): AsyncIterable<ResponseStreamEvent> {
	for (const item of items) yield item as ResponseStreamEvent;
}

const direct = model("openai-responses");
const unsupported = model("openai-responses", "gpt-5.3");
const codex = model("openai-codex-responses", "gpt-5.6-terra");
const nativeCodex = model("openai-codex-responses", codex.id, true);
const nativeTool = { type: "computer" } as const;
const functionTool = { type: "function", name: "computer" } as const;
const safetyCheck = { id: "safe_1" };
const screenshotAction = { type: "screenshot" } as const;
const imageUrl = "data:image/png;base64,cG5n";
const image = { type: "computer_screenshot", image_url: imageUrl } as const;
const file = { type: "computer_screenshot", file_id: "file_screen" } as const;
const computerContext: Context = {
	messages: [{ role: "user", content: "inspect", timestamp: 1 }],
	tools: [computerTool],
};

function wireCall(suffix: string) {
	return {
		type: "computer_call" as const,
		id: `item_${suffix}`,
		call_id: `call_${suffix}`,
		actions: [screenshotAction],
		pending_safety_checks: [safetyCheck],
		status: "completed",
	};
}

function wireOutput(suffix: string) {
	return {
		type: "computer_call_output",
		call_id: `call_${suffix}`,
		output: file,
		acknowledged_safety_checks: [safetyCheck],
	};
}

function reasoning(id: string) {
	return { type: "reasoning", id, summary: [], encrypted_content: "encrypted-reasoning" };
}

function computerTurn(suffix: string, source: Model = direct) {
	const wire = wireCall(suffix);
	return {
		...assistant([
			{
				type: "toolCall",
				id: `${wire.call_id}|${wire.id}`,
				name: "computer",
				arguments: {},
				providerMetadata: {
					type: "computer",
					providerItemId: wire.id,
					actions: wire.actions,
					pendingSafetyChecks: wire.pending_safety_checks,
				},
			},
		]),
		api: source.api,
		provider: source.provider,
		model: source.id,
	};
}

function computerResult(suffix: string, screenshot: typeof file | typeof image = image): ToolResultMessage {
	const call = wireCall(suffix);
	return {
		role: "toolResult",
		toolCallId: `${call.call_id}|${call.id}`,
		toolName: "computer",
		content:
			"image_url" in screenshot ? [{ type: "image", data: "cG5n", mimeType: "image/png", detail: "original" }] : [],
		isError: false,
		timestamp: 2,
		providerMetadata: { type: "computer", screenshot, acknowledgedSafetyChecks: [safetyCheck] },
	};
}

function history(source: Model, items: Record<string, unknown>[], dt = true) {
	return {
		...assistant([]),
		api: source.api,
		provider: source.provider,
		model: source.id,
		providerPayload: { type: "openaiResponsesHistory" as const, provider: source.provider, dt, items },
	};
}

function directReplay(messages: Context["messages"], target = direct, strict = false) {
	return buildResponsesInput({
		model: target,
		context: { messages },
		strictResponsesPairing: strict,
		supportsImageDetailOriginal: true,
		nativeHistory: { replay: true, filterReasoning: false },
		repairOrphanOutputs: true,
	});
}

function expectNoNative(items: ReadonlyArray<{ type?: string | null }>) {
	expect(items.some(item => item.type === "computer_call" || item.type === "computer_call_output")).toBe(false);
}

function expectFunctionPair(items: ResponseInput, suffix: string, screenshot: string) {
	expectNoNative(items);
	const call_id = `call_${suffix}`;
	const call = items.find(item => item.type === "function_call" && item.call_id === call_id);
	if (call?.type !== "function_call") throw new Error("expected a function call for the demoted computer call");
	expect(call.name).toBe("computer");
	expect(JSON.parse(call.arguments)).toEqual({ actions: [screenshotAction] });
	expect(items).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id }));
	expect(JSON.stringify(items)).toContain(screenshot);
}

describe("OpenAI GA computer contract", () => {
	test("emits the native request and forced choice only when the tool is available", () => {
		const { params } = buildParams(
			direct,
			computerContext,
			{
				toolChoice: functionTool,
				include: ["computer_call_output.output.image_url"],
			},
			undefined,
		);
		expect(JSON.parse(JSON.stringify(params))).toMatchObject({
			tools: [nativeTool],
			tool_choice: nativeTool,
			include: expect.arrayContaining(["computer_call_output.output.image_url"]),
		});
		expect(params.tools).toEqual([nativeTool]);
		expect(mapOpenAIResponsesToolChoiceForTools(nativeTool, [computerTool], direct)).toEqual(nativeTool);
		expect(
			mapOpenAIResponsesToolChoiceForTools(
				nativeTool,
				[{ ...computerTool, name: "inspect", native: undefined }],
				direct,
			),
		).toBeUndefined();
	});

	test.each([
		unsupported,
		buildModel({ ...direct, baseUrl: "https://proxy.example.com/v1", compat: direct.compatConfig }),
	])("reconciles a queued native choice to a named function on $baseUrl/$id", target => {
		const { params } = buildParams(target, computerContext, { toolChoice: nativeTool }, undefined);
		expect(params.tools).toMatchObject([
			{ ...functionTool, description: computerTool.description, parameters: { type: "object" } },
		]);
		expect(params.tool_choice).toEqual(functionTool);
		expect(mapOpenAIResponsesToolChoiceForTools(functionTool, [computerTool], target)).toEqual(functionTool);
	});

	test.each([
		[model("openai-codex-responses", "gpt-5.3-codex-spark"), functionTool],
		[model("openai-codex-responses", "gpt-5.6-luna"), functionTool],
		[codex, functionTool],
		[model("openai-codex-responses", "gpt-5.6-sol"), functionTool],
		[nativeCodex, nativeTool],
	] as const)("applies the correct computer tool to $id's regular and Lite requests", async (target, expected) => {
		const otherTool: Tool = { name: "read", description: "read", parameters: type({ path: "string" }) };
		const context =
			expected === nativeTool ? computerContext : { ...computerContext, tools: [computerTool, otherTool] };
		const choice = expected === nativeTool ? functionTool : nativeTool;
		const regular = await buildTransformedCodexRequestBody(target, context, {
			toolChoice: choice,
			responsesLite: false,
		});
		expect(regular.tools).toMatchObject(
			expected === nativeTool ? [expected] : [expected, { type: "function", name: "read" }],
		);
		expect(regular.tool_choice).toEqual(expected);
		const lite = await buildTransformedCodexRequestBody(target, context, { toolChoice: choice, responsesLite: true });
		expect(lite.tools).toBeUndefined();
		expect(lite.input?.[0]).toMatchObject({ type: "additional_tools", role: "developer", tools: [expected] });
		expect(lite.tool_choice).toBe("required");
	});

	test("pairs in-memory computer results for an explicit Codex native opt-in", () => {
		const replay = convertCodexResponsesMessages(nativeCodex, {
			messages: [computerTurn("native"), computerResult("native")],
		});
		expect(replay).toContainEqual(expect.objectContaining({ type: "computer_call", call_id: "call_native" }));
		expect(replay).toContainEqual(
			expect.objectContaining({ type: "computer_call_output", call_id: "call_native", output: image }),
		);
		expect(replay.some(item => item.type === "function_call_output")).toBe(false);
	});

	test.each([false, true])("parses a batched computer call, even on truncation (%s)", async truncated => {
		const output = assistant([]);
		const emitted: unknown[] = [];
		const stream = { push: (event: unknown) => emitted.push(event) } as never;
		const item = {
			...wireCall("streamed"),
			actions: [
				{ type: "move", x: 10, y: 20 },
				{ type: "click", button: "left", x: 10, y: 20 },
				{ type: "keypress", keys: ["CTRL", "L"] },
			],
			pending_safety_checks: [{ id: "safe_1", code: "confirm", message: "Confirm navigation" }],
		};
		const wire: unknown[] = [
			{ type: "response.output_item.added", output_index: 0, item },
			{ type: "response.output_item.done", output_index: 0, item },
		];
		if (truncated)
			wire.push({
				type: "response.incomplete",
				response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
			});
		await processResponsesStream(events(wire), output, stream, direct);
		expect(output.content[0]).toMatchObject({
			type: "toolCall",
			id: "call_streamed|item_streamed",
			providerMetadata: {
				type: "computer",
				providerItemId: "item_streamed",
				actions: item.actions,
				pendingSafetyChecks: item.pending_safety_checks,
			},
		});
		expect(output.stopReason).toBe("toolUse");
		expect(emitted).toContainEqual(expect.objectContaining({ type: "toolcall_end" }));
	});

	test.each([image, file])("replays screenshot %j losslessly with acknowledgements", screenshot => {
		const known = new Set<string>();
		const computer = new Set<string>();
		const calls = convertResponsesAssistantMessage(
			computerTurn("test"),
			direct,
			0,
			known,
			true,
			undefined,
			false,
			true,
			undefined,
			computer,
		);
		appendResponsesToolResultMessages(
			calls,
			computerResult("test", screenshot),
			direct,
			false,
			true,
			known,
			undefined,
			true,
			computer,
		);
		expect(calls).toEqual([
			expect.objectContaining({ type: "computer_call", id: "item_test", call_id: "call_test" }),
			{
				type: "computer_call_output",
				call_id: "call_test",
				output: screenshot,
				acknowledged_safety_checks: [safetyCheck],
			},
		]);
		const sanitized = sanitizeOpenAIResponsesHistoryItemsForReplay(
			calls as unknown as Array<Record<string, unknown>>,
		);
		expect(sanitized).toMatchObject([{ id: "item_test", type: "computer_call" }, { output: screenshot }]);
	});

	test("clears reasoning candidates at every client continuation boundary", () => {
		const boundaries: Array<[string, Record<string, unknown>]> = [
			["input message", { role: "user", content: "next turn" }],
			["input text", { type: "input_text", text: "next turn" }],
			["input image", { type: "input_image", file_id: "file_input_image" }],
			["input file", { type: "input_file", file_id: "file_input_file" }],
			["input audio", { type: "input_audio", input_audio: { data: "base64", format: "wav" } }],
			["function output", { type: "function_call_output", call_id: "call_function", output: "done" }],
			["custom output", { type: "custom_tool_call_output", call_id: "call_custom", output: "done" }],
			[
				"computer output",
				{
					type: "computer_call_output",
					call_id: "call_computer_output",
					output: { type: "computer_screenshot", file_id: "file_computer_output" },
				},
			],
			["local shell output", { type: "local_shell_call_output", id: "call_local_shell", output: "done" }],
			["shell output", { type: "shell_call_output", call_id: "call_shell", output: [], status: "completed" }],
			["apply patch output", { type: "apply_patch_call_output", call_id: "call_patch", status: "completed" }],
			["MCP approval", { type: "mcp_approval_response", approval_request_id: "approval_1", approve: true }],
			["client tool search output", { type: "tool_search_output", execution: "client", tools: [] }],
			["additional tools", { type: "additional_tools", role: "developer", tools: [] }],
			["compaction", { type: "compaction", encrypted_content: "compacted-context" }],
			["legacy compaction summary", { type: "compaction_summary", summary: "compacted context" }],
			["compaction trigger", { type: "compaction_trigger" }],
			["item reference", { type: "item_reference", id: "item_reference_1" }],
		];

		for (const [boundary, item] of boundaries) {
			const sanitized = sanitizeOpenAIResponsesHistoryItemsForReplay([
				reasoning("rs_unrelated_turn"),
				item,
				reasoning("rs_computer_turn"),
				{
					type: "message",
					id: "msg_computer_turn",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Inspecting", annotations: [] }],
				},
				{
					type: "tool_search_output",
					id: "tool_search_server",
					execution: "server",
					status: "completed",
					tools: [],
				},
				wireCall("computer_turn"),
				wireOutput("computer_turn"),
			]);
			const reasoningIds = sanitized
				.filter(replayItem => replayItem.type === "reasoning")
				.map(replayItem => (replayItem as { id?: string }).id);
			expect({ boundary, reasoningIds }).toEqual({
				boundary,
				reasoningIds: [undefined, "rs_computer_turn"],
			});
		}
	});

	test("strips reasoning identity when an orphan native computer call is demoted", () => {
		const replay = directReplay([history(direct, [reasoning("rs_orphan"), wireCall("orphan")])]);
		expectNoNative(replay);
		expect(JSON.stringify(replay)).toContain("interrupted before a screenshot was recorded");
		expect(JSON.stringify(replay)).not.toContain("rs_orphan");
	});

	test("turns a failed computer call without a screenshot into valid recovery history", () => {
		const result: ToolResultMessage = {
			...computerResult("failed"),
			providerMetadata: undefined,
			isError: true,
			content: [{ type: "text", text: "screen capture failed" }],
		};
		const input = directReplay([computerTurn("failed"), result]);
		expectNoNative(input);
		expect(JSON.stringify(input)).toContain("before a screenshot was recorded");
	});

	test("demotes native computer history when replaying to an unsupported model", () => {
		const replay = directReplay(
			[history(unsupported, [reasoning("rs_native"), wireCall("native"), wireOutput("native")])],
			unsupported,
		);
		expectNoNative(replay);
		expect(JSON.stringify(replay)).toContain("call_native");
		expect(JSON.stringify(replay)).toContain(file.file_id);
		expect(JSON.stringify(replay)).not.toContain("rs_native");
	});

	test("full native history replacement clears stale computer call pairing state", () => {
		const fn = { type: "function_call", id: "fc_new", call_id: "call_new", name: "inspect", arguments: "{}" };
		const replay = directReplay(
			[history(direct, [wireCall("old")]), history(direct, [fn], false), computerResult("old", file)],
			direct,
			true,
		);
		expectNoNative(replay);
		expect(replay).toContainEqual(expect.objectContaining({ type: "function_call", call_id: "call_new" }));
	});

	test("normalizes Codex tool choice against available tools", () => {
		expect(convertOpenAICodexResponsesTools([computerTool], codex)).toMatchObject([
			{ ...functionTool, description: computerTool.description },
		]);
		expect(normalizeCodexToolChoice(nativeTool, [computerTool], codex)).toEqual(functionTool);
		expect(normalizeCodexToolChoice(functionTool, [computerTool], codex)).toEqual(functionTool);
		expect(normalizeCodexToolChoice(nativeTool, [], codex)).toBeUndefined();
		expect(normalizeCodexToolChoice(nativeTool, [computerTool], nativeCodex)).toEqual(nativeTool);
	});

	test("unrolls native computer response history for Codex replay", () => {
		const messages = [history(codex, [reasoning("rs_computer"), wireCall("codex"), wireOutput("codex")])];
		const replay = convertCodexResponsesMessages(codex, { messages });
		expect(replay.find(item => item.type === "reasoning")).not.toHaveProperty("id");
		expectFunctionPair(replay, "codex", file.file_id);
	});

	test("retains Codex reasoning identity when demotion leaves native response IDs", () => {
		const compacted = history(
			codex,
			[
				reasoning("rs_mixed"),
				{
					type: "message",
					id: "msg_mixed",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Inspecting." }],
				},
				{
					type: "function_call",
					id: "fc_mixed",
					call_id: "call_tool",
					name: "inspect",
					arguments: "{}",
					status: "completed",
				},
				wireCall("mixed"),
				wireOutput("mixed"),
			],
			false,
		);
		const replay = convertCodexResponsesMessages(codex, {
			messages: [
				{ role: "user", content: "compacted history", providerPayload: compacted.providerPayload, timestamp: 0 },
			],
		});
		for (const id of ["rs_mixed", "msg_mixed", "fc_mixed"])
			expect(replay).toContainEqual(expect.objectContaining({ id }));
		expectFunctionPair(replay, "mixed", file.file_id);
	});

	test.each([direct, codex])("unrolls in-memory $provider computer calls to Codex functions", source => {
		const messages = [computerTurn("internal", source), computerResult("internal")];
		expectFunctionPair(convertCodexResponsesMessages(codex, { messages }), "internal", imageUrl);
	});

	test.each([false, true])(
		"unrolls history when switching from direct API to Codex (Lite=%s)",
		async responsesLite => {
			const body = await buildTransformedCodexRequestBody(
				codex,
				{
					...computerContext,
					messages: [computerTurn("direct"), computerResult("direct"), ...computerContext.messages],
				},
				{ toolChoice: nativeTool, responsesLite },
			);
			const serialized = JSON.stringify(body);
			expect(serialized).not.toContain('"type":"computer_call"');
			expect(serialized).not.toContain('"type":"computer_call_output"');
			expect(serialized).toContain('"type":"function_call"');
			expect(serialized).toContain('"type":"function_call_output"');
			if (responsesLite) {
				expect(body.input?.[0]).toMatchObject({ type: "additional_tools", tools: [functionTool] });
				expect(body.tool_choice).toBe("required");
			} else {
				expect(body.tools).toMatchObject([functionTool]);
				expect(body.tool_choice).toEqual(functionTool);
			}
		},
	);
});
