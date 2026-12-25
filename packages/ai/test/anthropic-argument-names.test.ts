import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Message, Tool } from "@oh-my-pi/pi-ai/types";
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
} from "./helpers/tai10-anthropic";

type WireSchema = { properties: Record<string, Record<string, unknown>>; required?: string[] };
type WireTool = { name: string; input_schema: WireSchema };

const ACCEPTED_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

const mcpTool = (name: string, parameters: Record<string, unknown>): Tool =>
	({ name, description: name, parameters }) as Tool;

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
async function callFirstTool(tools: Tool[], args: (wireNames: string[]) => Record<string, unknown>) {
	const { client, calls } = fakeClient((_attempt, call) => {
		const refused = refusal(call);
		if (refused) return refused;
		const [first] = wireTools(call);
		const json = JSON.stringify(args(Object.keys(first.input_schema.properties)));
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

	it("points references at the replaced name", async () => {
		const { wire } = await callFirstTool(
			[
				mcpTool("query", {
					type: "object",
					properties: {
						$filter: { type: "object", properties: { by: { type: "string" } } },
						fallback: { $ref: "#/properties/$filter" },
						nested: { type: "array", items: { $ref: "#/properties/%24filter/properties/by" } },
					},
				}),
			],
			() => ({}),
		);

		const { properties } = wire[0].input_schema;
		const [filter] = Object.keys(properties);
		expect(properties.fallback.$ref).toBe(`#/properties/${filter}`);
		expect(properties.nested.items).toEqual({ $ref: `#/properties/${filter}/properties/by` });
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
});
