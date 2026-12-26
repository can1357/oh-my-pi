import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { staleCallRefusal } from "@oh-my-pi/pi-coding-agent/session/redefined-tools";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

type Json = Record<string, unknown>;

const object = (properties: Json, required: string[] = [], rest: Json = {}): Json => ({
	type: "object",
	properties,
	required,
	...rest,
});
const list = (items: unknown): Json => ({ type: "array", items });
const text = { type: "string" };
const closed = { additionalProperties: false };

describe("fields an MCP tool no longer has", () => {
	/** A transcript whose request declared the tool `name` with `parameters`. */
	function declared(name: string, parameters: unknown): readonly SessionEntry[] {
		const manager = SessionManager.inMemory();
		const wire = { tools: [{ name, description: "", parameters }], standby: [] };
		manager.appendCustomEntry("committed-head", { modelKey: "m", systemPrompt: [], wire });
		return manager.getBranchView();
	}
	const offered = (inputSchema: Json) =>
		MCPTool.fromTools({ name: "s" } as never, [{ name: "t", inputSchema }] as never)[0] as unknown as AgentTool;
	/** Refusal of a call to an MCP tool whose server offered `before` and now offers `now`. */
	const refusal = (before: Json, now: Json, args: Json) => {
		const tool = offered(now);
		return staleCallRefusal(declared(tool.name, toolWireSchema(offered(before))), tool, args);
	};

	const ab = object({ a: text, b: text });
	const a = object({ a: text });
	const sentAb = { a: "1", b: "2" };
	const point = object({ x: text, y: text });
	const pointX = object({ x: text });
	const at = (schema: unknown, rest: Json = {}) => object({ at: schema }, [], rest);
	const sent = { at: { x: "1", y: "2" } };

	it.each<[string, Json, Json, Json, string]>([
		["at the top", ab, a, sentAb, "b"],
		["from a closed object", { ...ab, ...closed }, { ...a, ...closed }, sentAb, "b"],
		["from a tool that takes nothing now", ab, { type: "object", ...closed }, { b: "2" }, "b"],
		["from a root without a type", ab, { properties: { a: text } }, sentAb, "b"],
		["in a nested object", at(point), at(pointX), sent, "at.y"],
		["in an array item", at(list(point)), at(list(pointX)), { at: [{ x: "1" }, sent.at] }, "at.y"],
		["in an item of nested arrays", at(list(list(point))), at(list(list(pointX))), { at: [[sent.at]] }, "at.y"],
		[
			"beside annotations and definitions nothing refers to",
			at(point),
			at(
				{ ...pointX, title: "At", description: "d", default: {}, examples: [], deprecated: true },
				{ $schema: "https://json-schema.org/draft/2020-12/schema", title: "T", $defs: { P: point } },
			),
			sent,
			"at.y",
		],
	])("refuses a field removed %s", (_name, before, now, args, field) => {
		expect(refusal(before, now, args)).toContain(`no longer has ${JSON.stringify(field)}.`);
	});

	// Argument repair turns each of these into the declared shape, then drops the removed field if the schema is closed.
	const quoted = { a: "1", '"b"': "2" };
	it.each<[string, Json, Json, Json, string]>([
		["an object sent as text", at(point), at(pointX), { at: JSON.stringify(sent.at) }, "at.y"],
		["an array sent as text", at(list(point)), at(list(pointX)), { at: JSON.stringify([sent.at]) }, "at.y"],
		["a lone item sent for an array", at(list(point)), at(list(pointX)), sent, "at.y"],
		["a quoted key", ab, a, quoted, "b"],
		["a quoted key in an object sent as text", at(ab), at(a), { at: JSON.stringify(quoted) }, "at.b"],
		["flattened keys", at(list(point)), at(list(pointX)), { "at[0].x": "1", "at[0].y": "2" }, "at.y"],
		[
			"an object sent as text beside an invalid value",
			object({ at: point, n: list(text) }),
			object({ at: pointX, n: list(text), m: { type: "integer" } }),
			{ at: JSON.stringify(sent.at), m: "many" },
			"at.y",
		],
		["a field over the size limit", { ...ab, maxProperties: 2 }, { ...a, ...closed, maxProperties: 1 }, quoted, "b"],
	])("refuses a field removed from %s", (_name, before, now, args, field) => {
		expect(refusal(before, now, args)).toContain(`no longer has ${JSON.stringify(field)}.`);
	});

	// Shapes that say too little to refuse by, one for each way the check leaves a value alone.
	it.each<[string, Json, Json, Json]>([
		["text where the field was a string before", at(text), at(pointX), { at: JSON.stringify(sent.at) }],
		["text the current schema takes as a string", at(point), at(text), { at: JSON.stringify(sent.at) }],
		["text a union branch takes", at(point), at({ anyOf: [text, pointX] }), { at: JSON.stringify(sent.at) }],
		["an object where a list was one object before", at(point), at(list(pointX)), sent],
		["a list whose schema has no type", at(list(point)), at({ items: pointX }), { at: [sent.at] }],
		["a draft-07 tuple", at(list([point])), at(list([pointX])), { at: [{ x: "1" }, { y: "2" }] }],
		["a nested object without a type", at(point), at({ properties: { x: text } }), sent],
		["a root that takes any object", ab, { type: "object" }, sentAb],
		// What TypeScript MCP SDK 1.x publishes for a z.discriminatedUnion, whose fields the server still requires.
		["a root with empty properties that is not closed", ab, { type: "object", properties: {} }, sentAb],
		["a nested object with empty properties", at(point), at(object({}, [], closed)), sent],
		["a field that is only required", ab, { ...a, required: ["b"] }, sentAb],
		["a field no definition had", ab, a, { a: "1", c: "2" }],
	])("runs a call despite %s", (_name, before, now, args) => {
		expect(refusal(before, now, args)).toBeUndefined();
	});

	it.each<[string, (rest: Json) => Json, Json, Json]>([
		["the root", rest => ({ ...a, ...rest }), ab, sentAb],
		["a nested object", rest => at({ ...pointX, ...rest }), at(point), sent],
		["an array", rest => at({ ...list(pointX), ...rest }), at(list(point)), { at: [sent.at] }],
		["the object around a nested one", rest => ({ ...at(pointX), ...rest }), at(point), sent],
	])("runs a call when %s has a keyword the check does not know", (_name, now, before, args) => {
		expect(refusal(before, now({}), args)).toBeDefined();
		expect(refusal(before, now({ "x-unknown": 1 }), args)).toBeUndefined();
	});

	it.each([[null], ["null"], [""], [{}], [[]]])("counts %j as not sent at every level", empty => {
		expect(refusal(ab, a, { a: "1", b: empty })).toBeUndefined();
		expect(refusal(at(point), at(pointX), { at: { x: "1", y: empty } })).toBeUndefined();
		expect(refusal(at(list(point)), at(list(pointX)), { at: [{ y: empty }] })).toBeUndefined();
	});

	it("counts an earlier definition from another kind of tool", () => {
		const tool = offered(a);
		const branch = declared(tool.name, ab);
		expect(staleCallRefusal(branch, tool, sentAb)).toContain('no longer has "b"');
		expect(staleCallRefusal(branch, tool, { a: "1" })).toBeUndefined();
	});

	it("lists the current parameters, or says that there are none", () => {
		const now = object({ a: text, c: text }, ["a"]);
		expect(refusal(ab, now, sentAb)).toEndWith("Expected parameters: a (required), c");
		expect(refusal(ab, object({}, [], closed), sentAb)).toEndWith("It takes no parameters.");
	});
});
