import { describe, expect, it } from "bun:test";
import { parseLocalRefPointer } from "@oh-my-pi/omptype";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Message, Tool } from "@oh-my-pi/pi-ai/types";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import {
	anthropicSonnet,
	type CreateCall,
	contentOf,
	fakeClient,
	httpError,
	messageEnd,
	messageStart,
	sayHiContext,
	textEvents,
	toolUseBlock,
	wholeBlock,
} from "./helpers/tai10-anthropic";

type WireSchema = { properties: Record<string, Record<string, unknown>>; required?: string[] };
type WireTool = { name: string; input_schema: WireSchema };

const ACCEPTED_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

const mcpTool = (name: string, parameters: Record<string, unknown>): Tool => ({ name, description: name, parameters });

const wireTools = (call: CreateCall): WireTool[] => call.params.tools as WireTool[];

/** The API's own check: one refused top-level name fails the whole request; nested names are not checked. */
function refusal(call: CreateCall): Error | undefined {
	const index = wireTools(call).findIndex(tool =>
		Object.keys(tool.input_schema.properties).some(name => !ACCEPTED_NAME.test(name)),
	);
	if (index === -1) return undefined;
	return httpError(
		400,
		`tools.${index}.custom.input_schema.properties: Property keys should match pattern '^[a-zA-Z0-9_.-]{1,64}$'`,
	);
}

/** Sends `tools`, then has the model call the first one with `args(wireNames)`, wire names in declaration order. */
async function callFirstTool(
	tools: Tool[],
	args: (wireNames: string[], schema: WireSchema) => Record<string, unknown>,
) {
	const { client, calls } = fakeClient((_attempt, call) => {
		const refused = refusal(call);
		if (refused) return refused;
		const [first] = wireTools(call);
		const json = JSON.stringify(args(Object.keys(first.input_schema.properties), first.input_schema));
		return [messageStart(), ...toolUseBlock(0, "toolu_1", first.name, json), ...messageEnd("tool_use")];
	});
	const result = await streamAnthropic(anthropicSonnet, { ...sayHiContext, tools }, { client }).result();
	return { result, wire: wireTools(calls[0]) };
}

describe("Anthropic tool argument names", () => {
	it("sends accepted, distinct names and returns the call under the tool's own names", async () => {
		const names = [
			"$filter",
			"$select",
			"$top",
			"_filter", // what `$filter` becomes when only its `$` is replaced
			"filter",
			"accounts[]",
			"<sid>",
			"名称",
			"类型",
			"",
			`${"x".repeat(64)}a`,
			`${"x".repeat(64)}b`,
		];
		const parameters = {
			type: "object",
			properties: Object.fromEntries(names.map(name => [name, { type: "string", description: "A value" }])),
			required: ["$filter", "_filter", "名称"],
		};
		const before = structuredClone(parameters);

		const { result, wire } = await callFirstTool([mcpTool("query", parameters)], wireNames =>
			Object.fromEntries(wireNames.map((name, index) => [name, `value ${index}`])),
		);

		expect(contentOf(result)).toEqual([
			{
				type: "toolCall",
				id: "toolu_1",
				name: "query",
				arguments: Object.fromEntries(names.map((name, index) => [name, `value ${index}`])),
			},
		]);
		const schema = wire[0].input_schema;
		const wireNames = Object.keys(schema.properties);
		expect(new Set(wireNames).size).toBe(names.length);
		expect(schema.required).toEqual([wireNames[0], "_filter", wireNames[7]]);
		// Accepted names stay as they are; a replaced one tells the model what it stands for.
		expect(schema.properties._filter).toEqual({ type: "string", description: "A value" });
		expect(schema.properties[wireNames[7]].description).toContain("名称");
		expect(parameters).toEqual(before);
	});

	it("shows only the tool's own names while a call streams, and restores a call sent whole", async () => {
		const tools = [mcpTool("query", { type: "object", properties: { $filter: { type: "string" }, top: {} } })];
		const input = (call: CreateCall) => {
			const [filter, top] = Object.keys(wireTools(call)[0].input_schema.properties);
			return { [filter]: "a eq 1 ".repeat(200), [top]: 5 };
		};
		const start = { type: "tool_use", id: "toolu_1", name: "query" };
		const fragmented = fakeClient((_attempt, call) => [
			messageStart(),
			{ type: "content_block_start", index: 0, content_block: { ...start, input: {} } },
			...(JSON.stringify(input(call)).match(/.{1,50}/g) ?? []).map(partial_json => ({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json },
			})),
			{ type: "content_block_stop", index: 0 },
			...messageEnd("tool_use"),
		]);
		const stream = streamAnthropic(anthropicSonnet, { ...sayHiContext, tools }, { client: fragmented.client });
		const previews: string[] = [];
		for await (const event of stream) {
			if (event.type !== "toolcall_delta") continue;
			const [block] = event.partial.content;
			if (block?.type !== "toolCall") continue;
			previews.push(getStreamingPartialJson(block) ?? "", JSON.stringify(block.arguments));
		}
		// The TUI renders the raw text and the parsed arguments: neither may show a stand-in.
		expect(previews.some(preview => preview.includes('"$filter"'))).toBe(true);
		expect(previews.filter(preview => preview.includes("_filter"))).toEqual([]);

		const whole = fakeClient((_attempt, call) => [
			messageStart(),
			...wholeBlock(0, { ...start, input: input(call) }),
			...messageEnd("tool_use"),
		]);
		const expected = [{ arguments: { $filter: "a eq 1 ".repeat(200), top: 5 } }];
		const wholeStream = streamAnthropic(anthropicSonnet, { ...sayHiContext, tools }, { client: whole.client });
		for await (const event of wholeStream) {
			if (event.type === "toolcall_start") expect(contentOf(event.partial)).toMatchObject(expected);
		}
		expect(contentOf(await wholeStream.result())).toMatchObject(expected);
		expect(contentOf(await stream.result())).toMatchObject(expected);
	});

	it("leaves nested names and nested argument data alone", async () => {
		const where = {
			type: "object",
			properties: {
				$gt: { type: "number" },
				$in: { type: "array", items: { type: "object", properties: { $id: { type: "integer" } } } },
			},
			required: ["$gt"],
			additionalProperties: true,
		};
		const data = { $gt: 1, $in: [{ $id: 7 }], $filter: "data", _filter: "data" };

		const { result, wire } = await callFirstTool(
			[mcpTool("query", { type: "object", properties: { $filter: where } })],
			([filter]) => ({ [filter]: data }),
		);

		expect(contentOf(result)).toMatchObject([{ arguments: { $filter: data } }]);
		const [nested] = Object.values(wire[0].input_schema.properties);
		expect(nested).toMatchObject({
			properties: { $gt: {}, $in: { items: { properties: { $id: { type: "integer" } } } } },
			required: ["$gt"],
		});
	});

	it("does not change the other tools of the request", async () => {
		const compatible = mcpTool("read", {
			type: "object",
			properties: { path: { type: "string" }, "page.size": { type: "integer" } },
			required: ["path"],
		});
		const alone = await callFirstTool([compatible], () => ({ path: "a" }));
		const beside = await callFirstTool(
			[compatible, mcpTool("query", { type: "object", properties: { $filter: { type: "string" } } })],
			() => ({ path: "a" }),
		);

		expect(beside.wire[0].input_schema).toEqual(alone.wire[0].input_schema);
		expect(contentOf(beside.result)).toMatchObject([{ name: "read", arguments: { path: "a" } }]);
	});

	it("keeps the tool's own names in nested arguments of a self-referencing schema", async () => {
		const { result, wire } = await callFirstTool(
			[
				mcpTool("query", {
					type: "object",
					properties: {
						$and: { type: "array", items: { $ref: "#" } },
						$filter: { type: "string" },
						fallback: { $ref: "#/properties/%24filter" },
					},
					$defs: { root: { type: "integer" } },
				}),
			],
			([and], schema) => {
				const resolve = (ref: unknown) =>
					parseLocalRefPointer(ref as string)?.reduce<unknown>(
						(node, token) => (node as Record<string, unknown>)[token],
						schema,
					);
				const { [and]: list, fallback } = schema.properties;
				const nested = resolve((list.items as Record<string, unknown>).$ref) as WireSchema;
				const [nestedAnd, nestedFilter] = Object.keys(nested.properties);
				expect(resolve(fallback.$ref)).toEqual({ type: "string" });
				return { [and]: [{ [nestedAnd]: [{ [nestedFilter]: "a eq 1" }] }] };
			},
		);
		expect(contentOf(result)).toMatchObject([{ arguments: { $and: [{ $and: [{ $filter: "a eq 1" }] }] } }]);
		expect(wire[0].input_schema).toMatchObject({ $defs: { root: { type: "integer" } } });
	});

	it("does not treat literal data as references", async () => {
		const literal = { $ref: "#/properties/$filter" };
		const { wire } = await callFirstTool(
			[
				mcpTool("query", {
					type: "object",
					properties: {
						$filter: { type: "string" },
						byDefault: { type: "object", default: literal },
						fixed: { const: literal },
						choice: { enum: [literal] },
					},
				}),
			],
			() => ({}),
		);
		const { byDefault, fixed, choice } = wire[0].input_schema.properties;
		expect([byDefault.default, fixed.const, choice.enum]).toEqual([literal, literal, [literal]]);
		expect(wire[0].input_schema).not.toHaveProperty("$defs");
	});

	it("replays earlier calls under the names the schema declares", async () => {
		const tool = mcpTool("query", { type: "object", properties: { $filter: { type: "string" }, top: {} } });
		const { result } = await callFirstTool([tool], ([filter, top]) => ({ [filter]: "a eq 1", [top]: 5 }));
		const before = contentOf(result);
		const messages: Message[] = [
			...sayHiContext.messages,
			result as AssistantMessage,
			{
				role: "toolResult",
				toolCallId: "toolu_1",
				toolName: "query",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			},
		];
		const { client, calls } = fakeClient((_attempt, call) => refusal(call) ?? textEvents("done"));
		const followUp = await streamAnthropic(anthropicSonnet, { messages, tools: [tool] }, { client }).result();

		expect(followUp.stopReason).toBe("stop");
		const [filter] = Object.keys(wireTools(calls[0])[0].input_schema.properties);
		const wireMessages = calls[0].params.messages as Array<{ content: Array<{ type: string; input?: unknown }> }>;
		const sent = wireMessages.flatMap(message => message.content).find(block => block.type === "tool_use");
		expect(sent?.input).toEqual({ [filter]: "a eq 1", top: 5 });
		expect(contentOf(result)).toEqual(before);
	});

	it("still rejects malformed input when an argument is named like the parse-error marker", async () => {
		const tool = mcpTool("query", { type: "object", properties: { $_parseError: { type: "string" } } });
		const { client } = fakeClient((attempt, call) => {
			const [name] = Object.keys(wireTools(call)[0].input_schema.properties);
			const json = attempt === 1 ? `{"${name}": "cut of` : `{"${name}": "fine"}`;
			return [messageStart(), ...toolUseBlock(0, "toolu_1", "query", json), ...messageEnd("tool_use")];
		});
		const send = () => streamAnthropic(anthropicSonnet, { ...sayHiContext, tools: [tool] }, { client }).result();

		const [malformed] = contentOf(await send()) as Array<{ arguments: Record<string, unknown> }>;
		expect(Object.keys(malformed.arguments)).toEqual(["__parseError", "__rawJson"]);
		expect(contentOf(await send())).toMatchObject([{ arguments: { $_parseError: "fine" } }]);
	});

	it.each([
		["both names", { $filter: "declared", _filter: "extra" }],
		["only the undeclared one", { _filter: "extra" }],
	])("keeps an undeclared key apart from a stand-in in an open schema: %s", async (_label, args) => {
		const tool = mcpTool("query", {
			type: "object",
			properties: { $filter: { type: "string" } },
			additionalProperties: true,
		});
		const { result } = await callFirstTool([tool], () => ({}));
		const [call] = result.content;
		if (call.type !== "toolCall") throw new Error("expected a tool call");
		call.arguments = args;
		// The model repeats its earlier call exactly as the history shows it.
		const { client } = fakeClient((_attempt, { params }) => {
			const blocks = (params.messages as Array<{ content: Array<{ type: string; input?: unknown }> }>).flatMap(
				message => message.content,
			);
			const input = JSON.stringify(blocks.find(block => block.type === "tool_use")?.input);
			return [messageStart(), ...toolUseBlock(0, "toolu_2", "query", input), ...messageEnd("tool_use")];
		});
		const messages: Message[] = [
			...sayHiContext.messages,
			result,
			{
				role: "toolResult",
				toolCallId: "toolu_1",
				toolName: "query",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			},
		];
		const repeated = await streamAnthropic(anthropicSonnet, { messages, tools: [tool] }, { client }).result();
		expect(contentOf(repeated)).toMatchObject([{ arguments: args }]);
		expect(Object.keys((repeated.content[0] as typeof call).arguments)).toEqual(Object.keys(args));
	});

	it("fixes whole-input constraints to the names it declares", async () => {
		const input = { $filter: "active", nested: { $filter: 1 } };
		const { wire } = await callFirstTool(
			[
				mcpTool("query", {
					type: "object",
					properties: { $filter: { type: "string" }, nested: {} },
					required: ["$filter"],
					const: input,
					enum: [input, null],
				}),
			],
			() => ({}),
		);
		const [filter] = Object.keys(wire[0].input_schema.properties);
		const renamed = { [filter]: "active", nested: { $filter: 1 } };
		expect(wire[0].input_schema).toMatchObject({ required: [filter], const: renamed, enum: [renamed, null] });
	});
});
