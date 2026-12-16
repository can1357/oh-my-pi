import { describe, expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	buildTransformedCodexRequestBody,
	convertOpenAICodexResponsesTools as convertCodexTools,
	normalizeCodexToolChoice,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import {
	buildParams,
	convertTools,
	mapOpenAIResponsesToolChoiceForTools,
	supportsFreeformApplyPatch,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { ResponseStreamEvent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import {
	appendResponsesToolResultMessages,
	convertResponsesAssistantMessage,
	processResponsesStream,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, AssistantMessageEvent, ModelSpec, Tool } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const GRAMMAR = [
	"// top-level comment",
	"",
	'start: "*** Begin Patch" LF "*** End Patch" LF?  // trailing comment',
	"PATH: /https?:\\/\\/[^\\n]+/",
	'LITERAL: "//"',
	"",
].join("\n");
const COMPACT_GRAMMAR = 'start: "*** Begin Patch" LF "*** End Patch" LF?\nPATH: /https?:\\/\\/[^\\n]+/\nLITERAL: "//"';
const PATCH = "*** Begin Patch\n*** End Patch\n";

const makeModel = (spec: Partial<ModelSpec<"openai-responses">> = {}) =>
	testModel("openai-responses", "openai", "gpt-5", { baseUrl: "https://api.openai.com/v1", ...spec });
const makeCodexModel = (spec: Partial<ModelSpec<"openai-codex-responses">> = {}) =>
	testModel("openai-codex-responses", "openai-codex", "gpt-5", {
		baseUrl: "https://chatgpt.com/backend-api",
		...spec,
	});
const freeformModel = makeModel({ applyPatchToolType: "freeform" });

const editTool: Tool = {
	name: "edit",
	customWireName: "apply_patch",
	description: "edit files",
	parameters: type({ input: "string" }),
	customFormat: { syntax: "lark", definition: GRAMMAR },
};
const plainTool: Tool = { name: "read_file", description: "read a file", parameters: type({ path: "string" }) };

type WireTool = Record<string, unknown>;
const wireTools = (tools: Tool[], model = freeformModel, strict = false) =>
	convertTools(tools, strict, model) as unknown as WireTool[];

const unionBranches = [
	{ type: "object", properties: { type: { enum: ["insert"] }, text: { type: "string" } }, required: ["type", "text"] },
	{
		type: "object",
		properties: { type: { enum: ["delete"] }, start: { type: "integer" } },
		required: ["type", "start"],
	},
];

/** Converted `operations.items` schema of a tool whose items are a `oneOf` union. */
function unionItems(strict: boolean): { strict: unknown; items: Record<string, unknown> } {
	const tool = {
		name: "batch_update_doc",
		description: "batch update",
		strict,
		parameters: {
			type: "object",
			properties: { operations: { type: "array", items: { oneOf: unionBranches } } },
			required: ["operations"],
		},
	} as unknown as Tool;
	const [out] = convertTools([tool], true, makeModel()) as unknown as Array<{
		parameters: { properties: { operations: { items: Record<string, unknown> } } };
		strict?: boolean;
	}>;
	return { strict: out.strict, items: out.parameters.properties.operations.items };
}

describe("convertTools: freeform emission", () => {
	test("the applyPatchToolType flag is the sole signal — id/baseUrl are irrelevant", () => {
		expect(
			supportsFreeformApplyPatch(
				makeModel({ id: "gpt-4", baseUrl: "https://proxy.example/", applyPatchToolType: "freeform" }),
			),
		).toBe(true);
		expect(supportsFreeformApplyPatch(makeModel({ id: "gpt-4" }))).toBe(false);
	});

	// Verified 2026-09-05: api.meta.ai/v1 400s on `custom` tools; the catalog must not
	// re-add apply-patch-tool-type "freeform" for these providers.
	test.each(["muse-code", "meta"])("%s keeps the edit tool a function", provider => {
		const model = testModel("openai-responses", provider, "muse-spark-1.3-contributor", {
			baseUrl: "https://api.meta.ai/v1",
		});
		expect(supportsFreeformApplyPatch(model)).toBe(false);
		expect(wireTools([editTool], model)[0]?.type).toBe("function");
	});

	test("edit tool with customFormat becomes a custom grammar tool beside function tools", () => {
		const [edit, read] = wireTools([editTool, plainTool]);
		expect(edit).toMatchObject({
			type: "custom",
			name: "apply_patch",
			format: { type: "grammar", syntax: "lark", definition: COMPACT_GRAMMAR },
		});
		expect(read).toMatchObject({ type: "function", name: "read_file" });
	});

	test.each([
		["the flag is absent", {}],
		["applyPatchToolType=function", { applyPatchToolType: "function" as const }],
	])("falls back to a function tool when %s", (_, spec) => {
		expect(wireTools([editTool], makeModel({ id: "gpt-4", ...spec }))[0]).toMatchObject({
			type: "function",
			name: "edit",
		});
		expect(convertCodexTools([editTool], makeCodexModel({ id: "gpt-4", ...spec }))[0]).toMatchObject({
			type: "function",
			name: "edit",
		});
	});

	test("codex backend emits the same wire shape as direct OpenAI (single serializer contract)", () => {
		const [codexOut] = convertCodexTools([editTool], makeCodexModel({ applyPatchToolType: "freeform" }));
		expect(codexOut).toEqual(wireTools([editTool])[0] as unknown as typeof codexOut);
	});

	test("rewrites oneOf to anyOf for non-strict Responses tool schemas", () => {
		const { strict, items } = unionItems(false);
		// Author-set `strict: false` MUST survive to the wire (#4336).
		expect(strict).toBe(false);
		expect(items.oneOf).toBeUndefined();
		// Normalization adds the `enum`-implied `type`.
		expect(items.anyOf).toEqual([
			{
				type: "object",
				properties: { type: { enum: ["insert"], type: "string" }, text: { type: "string" } },
				required: ["type", "text"],
			},
			{
				type: "object",
				properties: { type: { enum: ["delete"], type: "string" }, start: { type: "integer" } },
				required: ["type", "start"],
			},
		]);
	});

	test("rewrites oneOf to anyOf before strict schema enforcement", () => {
		const { strict, items } = unionItems(true);
		expect(strict).toBe(true);
		expect(items.oneOf).toBeUndefined();
		expect(items.anyOf).toMatchObject([{ ...unionBranches[0], additionalProperties: false }, unionBranches[1]]);
	});
});

test("forced tool choice targets the custom wire name for the edit tool only", () => {
	expect(mapOpenAIResponsesToolChoiceForTools({ type: "tool", name: "edit" }, [editTool], freeformModel)).toEqual({
		type: "custom",
		name: "apply_patch",
	});
	expect(
		mapOpenAIResponsesToolChoiceForTools({ type: "tool", name: "read_file" }, [plainTool], freeformModel),
	).toEqual({
		type: "function",
		name: "read_file",
	});
	expect(
		normalizeCodexToolChoice(
			{ type: "tool", name: "edit" },
			[editTool],
			makeCodexModel({ applyPatchToolType: "freeform" }),
		),
	).toEqual({ type: "custom", name: "apply_patch" });
});

test("requests with custom tools leave parallel tool calls unset (openai and codex)", async () => {
	const context = { messages: [{ role: "user" as const, content: "edit", timestamp: 0 }], tools: [editTool] };
	const { params } = buildParams(freeformModel, context, undefined, undefined);
	const codexParams = await buildTransformedCodexRequestBody(
		makeCodexModel({ applyPatchToolType: "freeform" }),
		context,
		undefined,
	);
	for (const body of [params, codexParams]) {
		expect(body.tools).toContainEqual(expect.objectContaining({ type: "custom" }));
		expect(body.parallel_tool_calls).toBeUndefined();
	}
});

describe("Responses stream tool-call receive", () => {
	async function runStream(events: readonly unknown[], tools?: readonly Tool[]) {
		const output = assistantMessage([], {
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			stopReason: "stop",
		});
		const emitted: AssistantMessageEvent[] = [];
		async function* source(): AsyncIterable<ResponseStreamEvent> {
			for (const event of events) yield event as ResponseStreamEvent;
		}
		await processResponsesStream(
			source(),
			output,
			{ push: (e: AssistantMessageEvent) => emitted.push(e), end: () => {} } as never,
			makeModel(),
			{ tools },
		);
		const end = emitted.find(e => e.type === "toolcall_end");
		return { block: output.content[0], endCall: end?.type === "toolcall_end" ? end.toolCall : undefined };
	}
	const fnItem = (name: string, args: string) => ({
		type: "function_call",
		id: "fc_1",
		call_id: "call_1",
		name,
		arguments: args,
	});
	const longArgs = JSON.stringify({ command: "x".repeat(300) });

	test.each([
		{
			label: "after function_call_arguments.done",
			events: [
				{ type: "response.output_item.added", item: fnItem("bash", "") },
				{ type: "response.function_call_arguments.delta", delta: longArgs },
				{ type: "response.function_call_arguments.done", arguments: longArgs },
				{ type: "response.output_item.done", item: fnItem("bash", longArgs) },
			],
			args: { command: "x".repeat(300) },
		},
		{
			// The second delta grows the buffer below the throttle's re-parse threshold and no
			// args.done arrives, so output_item.done alone must persist the full arguments.
			label: "via output_item.done alone",
			events: [
				{ type: "response.output_item.added", item: fnItem("read_file", "") },
				{ type: "response.function_call_arguments.delta", delta: '{"path":"' },
				{ type: "response.function_call_arguments.delta", delta: 'README.md"}' },
				{ type: "response.output_item.done", item: fnItem("read_file", '{"path":"README.md"}') },
			],
			args: { path: "README.md" },
		},
	])("finalizes function-call args $label without parse bookkeeping", async ({ events, args }) => {
		const { block } = await runStream(events);
		expect(block).toMatchObject({ type: "toolCall", arguments: args });
		expect(block).not.toHaveProperty("partialJson");
		expect(block).not.toHaveProperty("lastParseLen");
	});

	test("aggregates custom_tool_call input deltas into a ToolCall keeping the wire name", async () => {
		const item = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "apply_patch" };
		const { block, endCall } = await runStream([
			{ type: "response.output_item.added", item: { ...item, input: "" } },
			{ type: "response.custom_tool_call_input.delta", delta: "*** Begin Patch\n" },
			{ type: "response.custom_tool_call_input.delta", delta: "*** End Patch\n" },
			{ type: "response.custom_tool_call_input.done", input: PATCH },
			{ type: "response.output_item.done", item: { ...item, input: PATCH } },
		]);
		// The dispatcher matches both `Tool.name` and `Tool.customWireName`.
		const expected = { name: "apply_patch", customWireName: "apply_patch", arguments: { input: PATCH } };
		expect(block).toMatchObject(expected);
		expect(endCall).toMatchObject(expected);
	});

	test.each([
		["drops the closer its wire grammar admitted", "sloppy_edit", "@@:open a.ts\n*** End Patch\n", "@@:open a.ts\n"],
		["keeps the closer its format owns", "apply_patch", PATCH, PATCH],
	])("reads a custom call through its format: %s", async (_, name, sent, read) => {
		const sloppyTool: Tool = {
			name: "sloppy_edit",
			description: "edit files",
			parameters: type({ input: "string" }),
			customFormat: { syntax: "lark", definition: "start: ROW+\nROW: /[^\\n]*\\n/" },
		};
		const item = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name };
		const { block, endCall } = await runStream(
			[
				{ type: "response.output_item.added", item: { ...item, input: "" } },
				{ type: "response.custom_tool_call_input.delta", delta: sent },
				{ type: "response.output_item.done", item: { ...item, input: sent } },
			],
			[sloppyTool, editTool],
		);
		expect(block).toMatchObject({ arguments: { input: read } });
		expect(endCall).toMatchObject({ arguments: { input: read } });
	});

	test.each([
		["deltas", [{ type: "response.custom_tool_call_input.delta", delta: "@@:open a.ts\n*** End Patch\n" }]],
		["the done input", [{ type: "response.custom_tool_call_input.done", input: "@@:open a.ts\n*** End Patch\n" }]],
	])("keeps the closer out of the streamed preview from %s", async (_, events) => {
		const sloppyTool: Tool = {
			name: "sloppy_edit",
			description: "edit files",
			parameters: type({ input: "string" }),
			customFormat: { syntax: "lark", definition: "start: ROW+\nROW: /[^\\n]*\\n/" },
		};
		const item = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "sloppy_edit" };
		const { block } = await runStream(
			[{ type: "response.output_item.added", item: { ...item, input: "" } }, ...events],
			[sloppyTool],
		);
		expect(block).toMatchObject({ arguments: { input: "@@:open a.ts\n" } });
	});

	test("synthesizes a non-empty item id when the custom output item id is absent", async () => {
		const item = { type: "custom_tool_call", call_id: "call_missing_item", name: "apply_patch" };
		const { block, endCall } = await runStream([
			{ type: "response.output_item.added", item: { ...item, input: "" } },
			{ type: "response.output_item.done", item: { ...item, input: PATCH } },
		]);
		const synthesized = { id: expect.stringMatching(/^call_missing_item\|fc_./) };
		expect(block).toMatchObject(synthesized);
		expect(endCall).toMatchObject(synthesized);
	});

	test.each([
		{ type: "function_call", name: "wait", field: "arguments", value: '{"cell_id":"cell_1"}' },
		{ type: "custom_tool_call", name: "exec", field: "input", value: "ok" },
	])("keeps a namespaced $type on the emitted call and the stored block", async ({ type, name, field, value }) => {
		const item = { type, id: "item_ns", call_id: "call_ns", name, namespace: "functions" };
		const { block, endCall } = await runStream([
			{ type: "response.output_item.added", output_index: 0, item: { ...item, [field]: "" } },
			{ type: "response.output_item.done", output_index: 0, item: { ...item, [field]: value } },
		]);
		expect(block).toMatchObject({ type: "toolCall", name, namespace: "functions" });
		expect(endCall).toMatchObject({ namespace: "functions" });
	});
});

describe("history replay: Responses item ids", () => {
	const reasoning: AssistantMessage["content"][number] = {
		type: "thinking",
		thinking: "",
		thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_1", summary: [] }),
	};
	const blocks = [
		{
			kind: "custom_tool_call",
			itemId: "ctc_1",
			block: {
				type: "toolCall",
				id: "call_1|ctc_1",
				name: "edit",
				arguments: { input: PATCH },
				customWireName: "apply_patch",
			},
			wire: { call_id: "call_1", name: "apply_patch", input: PATCH },
		},
		{
			kind: "function_call",
			itemId: "fc_1",
			block: { type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "README.md" } },
			wire: { call_id: "call_1", name: "read" },
		},
		{
			kind: "message",
			itemId: "msg_1",
			block: { type: "text", text: "done", textSignature: JSON.stringify({ v: 1, id: "msg_1" }) },
			wire: { role: "assistant", status: "completed" },
		},
	] as const;

	// Item ids only replay alongside the reasoning item that references them.
	test.each(blocks.flatMap(row => [false, true].map(withReasoning => ({ ...row, withReasoning }))))(
		"$kind keeps its item id only with replayed reasoning (reasoning: $withReasoning)",
		({ kind, itemId, block, wire, withReasoning }) => {
			const knownCallIds = new Set<string>();
			const customCallIds = new Set<string>();
			const message = assistantMessage([...(withReasoning ? [reasoning] : []), block], {
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5",
				stopReason: "stop",
			});
			const items = convertResponsesAssistantMessage(message, makeModel(), 0, knownCallIds, true, customCallIds);

			expect(items).toHaveLength(withReasoning ? 2 : 1);
			if (withReasoning) expect(items[0]).toMatchObject({ type: "reasoning", id: "rs_1" });
			const item = JSON.parse(JSON.stringify(items.at(-1)));
			expect(item).toMatchObject({ type: kind, ...wire });
			expect(item.id).toBe(withReasoning ? itemId : undefined);
			if (kind !== "message")
				expect((kind === "custom_tool_call" ? customCallIds : knownCallIds).has("call_1")).toBe(true);
		},
	);

	test.each([
		["custom_tool_call_output", "edit", true],
		["function_call_output", "read_file", false],
	])("emits %s for a %s result", (outputType, toolName, isCustom) => {
		const messages: unknown[] = [];
		const model = makeModel();
		appendResponsesToolResultMessages(
			messages as never,
			toolResultMessage("call_1", "Success. Updated the following files:\nM foo.txt", { toolName }),
			model,
			true,
			model.compat.supportsImageDetailOriginal,
			new Set(["call_1"]),
			new Set(isCustom ? ["call_1"] : []),
		);
		expect(messages).toEqual([expect.objectContaining({ type: outputType, call_id: "call_1" })]);
	});
});
