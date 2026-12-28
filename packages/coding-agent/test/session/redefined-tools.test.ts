import { afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

type Json = Record<string, unknown>;

const object = (properties: Json, required: string[] = [], rest: Json = {}): Json => ({
	type: "object",
	properties,
	required,
	...rest,
});
const list = (items: unknown): Json => ({ type: "array", items });
const orNull = (schema: Json): Json => ({ ...schema, type: [schema.type, "null"] });
const text = { type: "string" };
const closed = { additionalProperties: false };

describe("fields an MCP tool no longer has", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	/** A session whose request declared the tool `name` with `parameters`. */
	function declared(name: string, parameters: unknown): AgentSession {
		const manager = SessionManager.inMemory();
		const wire = { tools: [{ name, description: "", parameters }], standby: [] };
		manager.appendCustomEntry("committed-head", { modelKey: "m", systemPrompt: [], wire });
		const session = new AgentSession({
			agent: new Agent(),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: {} as never,
		});
		sessions.push(session);
		return session;
	}
	const offered = (inputSchema: Json) =>
		MCPTool.fromTools({ name: "s" } as never, [{ name: "t", inputSchema }] as never)[0] as unknown as AgentTool;
	/** Why the agent loop must not run a call to `tool` with `args`; undefined when the call runs. */
	async function blocked(session: AgentSession, tool: AgentTool, args: Json): Promise<string | undefined> {
		const toolCall = { type: "toolCall", id: "call", name: tool.name, arguments: args };
		const result = await session.agent.beforeToolCall!({ toolCall, tool, args } as never);
		return result?.block ? result.reason : undefined;
	}
	/** Refusal of a call to an MCP tool whose server offered `before` and now offers `now`. */
	const refusal = (before: Json, now: Json, args: Json) => {
		const tool = offered(now);
		return blocked(declared(tool.name, toolWireSchema(offered(before))), tool, args);
	};
	const naming = (field: string) => expect.stringContaining(`no longer has ${JSON.stringify(field)}.`);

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
		["in an object that may be null", at(orNull(point)), at(orNull({ ...pointX, ...closed })), sent, "at.y"],
		["in an object that may be null now", at(point), at(orNull({ ...pointX, ...closed })), sent, "at.y"],
		[
			"in an item of a list that may be null",
			at(orNull(list(point))),
			at(orNull(list(pointX))),
			{ at: [sent.at] },
			"at.y",
		],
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
	])("refuses a field removed %s", async (_name, before, now, args, field) => {
		expect(await refusal(before, now, args)).toEqual(naming(field));
	});

	// Argument repair turns each of these into the declared shape, then drops the removed field if the schema is closed.
	const quoted = { a: "1", '"b"': "2" };
	const spillable = (rest: Json) => object({ a: text, n: { type: "integer" }, ...rest }, ["a", "n"], closed);
	const spill = (name: string, value: string) => ({
		a: `1</arg_key>\n<arg_key>${name}</arg_key>\n<arg_value>${value}</arg_value>\n<arg_key>n</arg_key>\n<arg_value>3</arg_value>`,
	});
	const pair = (name: string, value: string) => `\n<arg_key>${name}</arg_key>\n<arg_value>${value}</arg_value>`;
	const opts = object({ list: list(text) });

	it.each<[number, number]>([
		[2, 0],
		[3, 0],
		[3, 1],
		[4, 2],
	])("checks flattened fields through %i list levels with %i explicit indexes", async (depth, indexes) => {
		const rows = (item: Json) => {
			for (let i = 0; i < depth; i++) item = list(item);
			return object({ rows: list(at(item)) });
		};
		const before = offered(rows(point));
		const now = offered(rows({ ...pointX, ...closed }));
		const session = declared(now.name, toolWireSchema(before));
		const prefix = `rows[0].at${"[0]".repeat(indexes)}`;
		const valid = { [`${prefix}.x`]: "1" };
		const stale = { ...valid, [`${prefix}.y`]: "2" };
		const repair = (tool: AgentTool, args: Json) =>
			validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args });
		let kept: unknown = { x: "1" };
		let both: unknown = sent.at;
		for (let i = 0; i < depth; i++) {
			kept = [kept];
			both = [both];
		}
		expect(repair(before, stale)).toEqual({ rows: [{ at: both }] });
		expect(repair(now, stale)).toEqual({ rows: [{ at: kept }] });
		expect(repair(now, valid)).toEqual({ rows: [{ at: kept }] });
		expect(await blocked(session, now, valid)).toBeUndefined();
		expect(await blocked(session, now, stale)).toEqual(naming("rows.at.y"));
	});

	/** `opts` as JSON text whose list swallowed `b`. */
	const optsWithB = JSON.stringify({ list: '["1"]</arg_key>\n<arg_key>b</arg_key>\n<arg_value>true' });
	it.each<[string, Json, Json, Json, string]>([
		["an object sent as text", at(point), at(pointX), { at: JSON.stringify(sent.at) }, "at.y"],
		["an array sent as text", at(list(point)), at(list(pointX)), { at: JSON.stringify([sent.at]) }, "at.y"],
		["a lone item sent for an array", at(list(point)), at(list(pointX)), sent, "at.y"],
		["a quoted key", ab, a, quoted, "b"],
		["a quoted key in an object sent as text", at(ab), at(a), { at: JSON.stringify(quoted) }, "at.b"],
		["flattened keys", at(list(point)), at(list(pointX)), { "at[0].x": "1", "at[0].y": "2" }, "at.y"],
		[
			"an object that may be null, sent as text",
			at(orNull(point)),
			at(orNull(pointX)),
			{ at: JSON.stringify(sent.at) },
			"at.y",
		],
		["a lone item sent for a list that may be null", at(orNull(list(point))), at(orNull(list(pointX))), sent, "at.y"],
		["pairs spilled into another argument", spillable({ b: text }), spillable({}), spill("b", "true"), "b"],
		[
			"pairs spilled into an argument under a flattened key",
			object({ at: list(point), b: { type: "boolean" } }),
			object({ at: list(point) }),
			{ "at[0]": `${JSON.stringify(sent.at)}</arg_key>\n<arg_key>b</arg_key>\n<arg_value>true` },
			"b",
		],
		[
			"an object spilled into another argument",
			spillable({ at: point }),
			spillable({ at: pointX }),
			spill("at", JSON.stringify(sent.at)),
			"at.y",
		],
		[
			"a list in an object spilled into another argument",
			spillable({ opts, b: text }),
			spillable({ opts }),
			spill("opts", optsWithB),
			"b",
		],
		[
			"a list in an object cut off after another list",
			object({ at: list(text), opts, b: text }),
			object({ at: list(text), opts }),
			{ at: `["1"]${pair("opts", optsWithB)}` },
			"b",
		],
		...(
			[
				["next to a bracketed name", `${pair("b", "1")}${pair("page[size]", "10")}`],
				["before other text", `${pair("b", "1")}</tool_call></tool_call> }`],
				["after other text", ` and more, ${pair("b", "1")}`],
				["without a closing tag", "<arg_key>b\n<arg_value>1"],
				["without a readable value", "<arg_key>b</arg_key>\n<arg_val"],
				["in an object of any shape", pair("any", optsWithB)],
			] as const
		).map(([name, cutOff]): [string, Json, Json, Json, string] => [
			`a list, ${name}`,
			object({ at: list(text), any: { anyOf: [opts, text] }, "page[size]": text, b: text }),
			object({ at: list(text), any: { anyOf: [opts, text] }, "page[size]": text }),
			{ at: `["1"]${cutOff}` },
			"b",
		]),
		[
			"an undeclared field",
			object({ a: text, b: text }, [], closed),
			object({ a: text }, [], closed),
			{ a: "1", other: `x${pair("b", "1")}` },
			"b",
		],
		[
			"a list, when an empty copy follows",
			object({ at: list(text), b: text }),
			object({ at: list(text) }),
			{ at: `["1"]${pair("b", "true")}${pair("b", "")}` },
			"b",
		],
		[
			"a list, when it is also sent empty on its own",
			object({ at: list(text), b: text }),
			object({ at: list(text) }),
			{ at: `["1"]${pair("b", "true")}`, b: "" },
			"b",
		],
		[
			"pairs spilled into another argument, when an empty copy comes first",
			spillable({ b: text }),
			spillable({}),
			{ a: `1${pair("b", "")}${pair("b", "true")}${pair("n", "3")}` },
			"b",
		],
		[
			"an object sent as text beside an invalid value",
			object({ at: point, n: list(text) }),
			object({ at: pointX, n: list(text), m: { type: "integer" } }),
			{ at: JSON.stringify(sent.at), m: "many" },
			"at.y",
		],
		["a field over the size limit", { ...ab, maxProperties: 2 }, { ...a, ...closed, maxProperties: 1 }, quoted, "b"],
	])("refuses a field removed from %s", async (_name, before, now, args, field) => {
		expect(await refusal(before, now, args)).toEqual(naming(field));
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
		[
			"text cut off after a list that names no removed field",
			object({ at: list(text), b: text }),
			object({ at: list(text) }),
			{ at: `["1"] bb: 1 ${pair("my_b", "b2")}${pair("xb", "")}<arg_key>bb</arg_key>` },
		],
		[
			"tags that are the list's own text",
			object({ at: list(text), b: text }),
			object({ at: list(text) }),
			{ at: `${JSON.stringify([pair("b", "1")])} x` },
		],
		[
			"tag-like text in a value that is valid as sent",
			spillable({ b: text }),
			spillable({}),
			{ ...spill("b", "true"), n: 3 },
		],
	])("runs a call despite %s", async (_name, before, now, args) => {
		expect(await refusal(before, now, args)).toBeUndefined();
	});

	it.each<[string, (rest: Json) => Json, Json, Json]>([
		["the root", rest => ({ ...a, ...rest }), ab, sentAb],
		["a nested object", rest => at({ ...pointX, ...rest }), at(point), sent],
		["an array", rest => at({ ...list(pointX), ...rest }), at(list(point)), { at: [sent.at] }],
		["the object around a nested one", rest => ({ ...at(pointX), ...rest }), at(point), sent],
	])("runs a call when %s has a keyword the check does not know", async (_name, now, before, args) => {
		expect(await refusal(before, now({}), args)).toBeDefined();
		expect(await refusal(before, now({ "x-unknown": 1 }), args)).toBeUndefined();
	});

	it.each([[null], ["null"], [""], [{}], [[]]])("counts %j as not sent at every level", async empty => {
		expect(await refusal(ab, a, { a: "1", b: empty })).toBeUndefined();
		expect(await refusal(at(point), at(pointX), { at: { x: "1", y: empty } })).toBeUndefined();
		expect(await refusal(at(list(point)), at(list(pointX)), { at: [{ y: empty }] })).toBeUndefined();
	});

	it.each(["\t", "\n", " "])("counts %j as sent", async blank => {
		expect(await refusal(ab, a, { a: "1", b: blank })).toEqual(naming("b"));
		expect(await refusal(at(point), at(pointX), { at: { x: "1", y: blank } })).toEqual(naming("at.y"));
		expect(await refusal(at(list(point)), at(list(pointX)), { at: [{ y: blank }] })).toEqual(naming("at.y"));
		expect(await refusal(at(point), at(pointX), { at: JSON.stringify({ y: blank }) })).toEqual(naming("at.y"));

		const before = object({ l: list(text), at: point, b: text });
		const now = object({ l: list(text), at: pointX });
		const recovered = { a: `1${pair("b", blank)}${pair("n", "3")}` };
		expect(await refusal(spillable({ b: text }), spillable({}), recovered)).toEqual(naming("b"));
		const inside = pair("at", JSON.stringify({ y: blank }));
		expect(await refusal(before, now, { l: `["1"]${inside}` })).toEqual(naming("at.y"));
	});

	it.each(["\n", "\r\n"])("counts %j as sent in a field whose line ends argument repair trims", async blank => {
		const before = object({ l: list(text), at: object({ x: text, title: text }), label: text });
		const now = object({ l: list(text), at: pointX });
		const inner = { x: "1", title: blank };
		expect(await refusal(before, now, { label: blank })).toEqual(naming("label"));
		expect(await refusal(before, now, { at: inner })).toEqual(naming("at.title"));
		expect(await refusal(before, now, { at: JSON.stringify(inner) })).toEqual(naming("at.title"));
		const discarded = { l: `["1"]${pair("at", JSON.stringify(inner))}` };
		expect(await refusal(before, now, discarded)).toEqual(naming("at.title"));
	});

	// Repair renames no key to a field that is also sent, and rebuilds no flattened key if one of them collides.
	const tagged = (item: Json) => object({ at: list({ ...item, ...closed }), tags: list(text) }, [], closed);
	const collision = { "tags[0]": "a", tags: ["b"] };
	it.each<[string, Json, Json, Json, string]>([
		["a quoted key", { ...ab, ...closed }, { ...a, ...closed }, { a: "1", b: null, '"b"': "2" }, "b"],
		["a nested quoted key", at(point), at(pointX), { at: { x: "1", y: null, '"y"': "2" } }, "at.y"],
		[
			"a nested quoted key of an object sent as text",
			object({ in: at(point) }),
			object({ in: at(pointX) }),
			{ in: { at: null, '"at"': JSON.stringify(sent.at) } },
			"in.at.y",
		],
		["a flattened key beside a collision", tagged(point), tagged(pointX), { ...collision, "at[0].y": "2" }, "at.y"],
		[
			"a flattened item beside a collision",
			tagged(point),
			tagged(pointX),
			{ ...collision, "at[0]": sent.at },
			"at.y",
		],
		["a flattened key before its list", tagged(point), tagged(pointX), { "at[0].y": "2", at: [{ x: "1" }] }, "at.y"],
		[
			"a flattened key that a later item replaces",
			tagged(point),
			tagged(pointX),
			{ "at[0].y": "2", "at[0]": { x: "1" } },
			"at.y",
		],
	])(
		"refuses a field removed under %s that repair does not move into place",
		async (_name, before, now, args, field) => {
			expect(await refusal(before, now, args)).toEqual(naming(field));
		},
	);

	// Under the earlier definition each of these reached the server by its literal name.
	const indexed = object({ x: text, "b[0]": text });
	it.each<[string, Json, Json, Json, string]>([
		["a path", at(indexed), at(pointX), { at: { x: "1", "b[0]": "2" } }, "at.b[0]"],
		[
			"a path, in a closed object",
			at({ ...indexed, ...closed }),
			at({ ...pointX, ...closed }),
			{ at: { x: "1", "b[0]": "2" } },
			"at.b[0]",
		],
		["a path, in a list item", at(list(indexed)), at(list(pointX)), { at: [{ "b[0]": "2" }] }, "at.b[0]"],
		["a path, in text", at(indexed), at(pointX), { at: JSON.stringify({ "b[0]": "2" }) }, "at.b[0]"],
		["a path, quoted", at(indexed), at(pointX), { at: { '"b[0]"': "2" } }, "at.b[0]"],
		[
			"a path, beside a collision",
			object({ tags: list(text), "b[0]": text }),
			object({ tags: list(text) }),
			{ ...collision, "b[0]": "2" },
			"b[0]",
		],
		[
			"a quoted key, beside the unquoted one",
			at(object({ x: text, '"x"': text })),
			at(pointX),
			{ at: { x: "1", '"x"': "2" } },
			'at."x"',
		],
	])("refuses a removed field whose own name reads as %s", async (_name, before, now, args, field) => {
		expect(await refusal(before, now, args)).toEqual(naming(field));
	});

	it("runs a call whose quoted and flattened keys hold no removed field", async () => {
		const quotedEmpty = { a: "1", b: null, '"b"': "" };
		expect(await refusal(ab, a, quotedEmpty)).toBeUndefined();
		const args = { ...collision, "at[0].x": "1", "at[1]": { x: "1" }, "at[2].y": "" };
		expect(await refusal(tagged(point), tagged(pointX), args)).toBeUndefined();
		// However many flattened items there are.
		const items = Array.from({ length: 1000 }, (_, i) => [`at[${i}]`, { x: "1" }]);
		expect(await refusal(tagged(point), tagged(pointX), Object.fromEntries(items))).toBeUndefined();
		// The name of a current field, although it reads as a path to a removed one.
		const literal = { "b[0]": text };
		for (const name of ["b[0]", '"b[0]"']) {
			const named = { b: null, [name]: "1" };
			expect(await refusal(object({ b: text, ...literal }), object(literal), named)).toBeUndefined();
		}
	});

	it.each(["path", "file", "url", "title", "label"])(
		"finds a removed field beside the object field %j sent as a line end",
		async name => {
			const fields = (rest: Json) => {
				const inside = object({ force: text, ...rest }, [], closed);
				return object({ [name]: inside, options: inside }, [], closed);
			};
			const args = { [name]: "\n", options: JSON.stringify({ gone: "1", force: "1" }) };
			expect(await refusal(fields({ gone: text }), fields({}), args)).toEqual(naming("options.gone"));
		},
	);

	it("refuses a field removed under a flattened key when all arguments are sent as text", async () => {
		const args = JSON.stringify({ "at[0].y": "2" }) as unknown as Json;
		expect(await refusal(tagged(point), tagged(pointX), args)).toEqual(naming("at.y"));
	});

	it.each([
		["a removed field", "b[0].x", "1", "b"],
		["a removed field, over the index limit of repair", "b[99999999]", "1", "b"],
		["a removed field, quoted", '"b"', "1", "b"],
		["a removed field, quoted twice", JSON.stringify('"b"'), "1", "b"],
		["a removed field of an item", "at[99999].z", "1", "at.z"],
		["an item", "at[99999]", '{"z":"1"}', "at.z"],
		["an item deeper down", "deep.in[3].at[0]", '{"y":"1"}', "deep.in.at.y"],
		["a lone item", "at.z[0]", "1", "at.z"],
	])("finds %s in discarded text by the path in its name", async (_name, name, value, field) => {
		const fields = (item: Json, deeper: Json) =>
			object({
				l: list(text),
				at: list(item),
				deep: object({ in: list(at(list(deeper))) }),
				...(item === pointX ? {} : { b: text }),
			});
		const args = { l: `["1"]${pair(name, value)}` };
		expect(await refusal(fields(object({ x: text, z: text }), point), fields(pointX, pointX), args)).toEqual(
			naming(field),
		);
	});

	it.each([
		["a[99999].x", "1"],
		["at[99999].x", "1"],
		["at[99999]", '{"x":"1"}'],
	])("runs a call with %j and %j in discarded text", async (name, value) => {
		const fields = (item: Json) => ({ l: list(text), at: list(item) });
		const args = { l: `["1"]${pair(name, value)}` };
		expect(await refusal(object({ ...fields(point), b: text }), object(fields(pointX)), args)).toBeUndefined();
	});

	it("finds a removed field however discarded text names it", async () => {
		const fields = (rest: Json, inside: Json) =>
			object({ l: list(text), options: object({ region: text, ...inside }, [], closed), ...rest }, ["l"], closed);
		const before = fields({ "page[size]": text, größe: text, "$a.b": text, 'c:\\d"': text }, { dryRun: text });
		const now = fields({}, {});
		/** Sends `discarded` after a list and in an undeclared field, as it is, in an object and as JSON text. */
		const refusals = async (discarded: string) => {
			let encoded = discarded;
			const found = new Set<string | undefined>();
			for (let level = 0; level < 4; level++) {
				for (const sent of [{ l: `["1"]${encoded}` }, { l: ["1"], x: encoded }, { l: ["1"], x: [{ encoded }] }]) {
					found.add(await refusal(before, now, sent));
				}
				encoded = JSON.stringify({ note: encoded });
			}
			return [...found];
		};
		for (const discarded of [
			pair("options", '{"dryRun":true}'),
			pair("options\n", '{"dryRun":true}'),
			pair("\r\noptions\r\n", '{"dryRun":true}'),
			pair("options", '{"dryRun":true,"region":"e').slice(0, -12),
			pair("options", "{\n\tdryRun: null}"),
			pair("\ndryRun\n", "\\t"),
			"<arg_key>options[0].dryRun",
			"dryRun</arg_key>",
		]) {
			expect(await refusals(discarded)).toEqual([naming("options.dryRun")]);
		}
		for (const name of ["page[size]", "größe", "$a.b", 'c:\\d"'])
			expect(await refusals(pair(name, ""))).toEqual([naming(name)]);
		expect(await refusals(pair("gr\\u00f6\\u00DFe", "1"))).toEqual([naming("größe")]);
		for (const name of ["dryRunner", "my_dryRun", "ädryRun", "dryRun2", "page", "groesse"]) {
			expect(await refusals(pair(name, "true"))).toEqual([undefined]);
		}
		expect(await refusals(" dryRun: true")).toEqual([undefined]);
	});

	const inOptions = '{"dryRun":true}';
	it.each<[string, Json, string]>([
		[
			"in JSON text in an undeclared field",
			{ x: JSON.stringify({ note: pair("options", inOptions) }) },
			"options.dryRun",
		],
		[
			"in JSON text of a pair after a list",
			{ targets: `["prod"]${pair("x", JSON.stringify({ note: pair("options", inOptions) }))}` },
			"options.dryRun",
		],
		["after a line end behind the name", { targets: `["prod"]${pair("options\n", inOptions)}` }, "options.dryRun"],
		["beside a bigint", { x: { n: 1n, note: pair("options", inOptions) } }, "options.dryRun"],
		["in the name of an undeclared field", { "x</arg_key><arg_key>delimiter": "1" }, "delimiter"],
		["with a tab escape as its value", { targets: `["prod"]${pair("delimiter", "\\t")}` }, "delimiter"],
		["with a line end escape as its value", { x: pair("delimiter", "\\n") }, "delimiter"],
		["with a space escape as its value", { x: { note: pair("delimiter", "\\u0020") } }, "delimiter"],
		["without a value", { x: pair("delimiter", "") }, "delimiter"],
	])("refuses a field that discarded text names %s", async (_name, args, field) => {
		const fields = (rest: Json, inside: Json) =>
			object(
				{ targets: list(text), options: object({ region: text, ...inside }, [], closed), ...rest },
				["targets"],
				closed,
			);
		const before = fields({ delimiter: text }, { dryRun: text });
		expect(await refusal(before, fields({}, {}), { targets: ["prod"], ...args })).toEqual(naming(field));
	});

	const namesDryRun = "b</arg_value><arg_key>dryRun</arg_key><arg_value>true";
	it.each<[string, Json]>([
		["null", { at: [{ x: "1", [namesDryRun]: null }] }],
		["null as text", { at: [{ x: "1", [namesDryRun]: "null" }] }],
		["null in an object sent as text", { at: [JSON.stringify({ x: "1", [namesDryRun]: null })] }],
	])("refuses a field named in an undeclared key that repair drops for its value %s", async (_name, args) => {
		const before = at(list(object({ x: text, dryRun: text })));
		expect(await refusal(before, at(list({ ...pointX, ...closed }), closed), args)).toEqual(naming("at.dryRun"));
	});

	it("refuses a field named in the key of a lone string that repair moves to the only parameter", async () => {
		const before = object({ cmd: text, dryRun: text }, ["cmd"]);
		const args = { [namesDryRun]: "go" };
		for (const now of [object({ cmd: text }, ["cmd"]), object({ cmd: text }, ["cmd"], closed)]) {
			expect(await refusal(before, now, args)).toEqual(naming("dryRun"));
			expect(await refusal(before, now, JSON.stringify(args) as unknown as Json)).toEqual(naming("dryRun"));
		}
	});

	it("does not read the letter of an escape in discarded text as part of a name", async () => {
		const before = object({ l: list(text), n: text, t: text, note: text });
		const refused = (note: unknown) => refusal(before, object({ l: list(text) }, [], closed), { l: ["1"], x: note });
		for (const lineEnd of ["\n", "\t"]) {
			const q = `one${lineEnd}<arg_key>zz</arg_key>`;
			for (const note of [q, { q }, { [q]: 1 }, JSON.stringify({ q }), { q: JSON.stringify({ q }) }]) {
				expect(await refused(note)).toBeUndefined();
			}
		}
		expect(await refused({ q: "one\note <arg_key>zz</arg_key>" })).toBeUndefined();
		for (const name of ["n", "note"]) {
			const q = `one\n${name}<arg_key>zz</arg_key>`;
			for (const note of [q, { q }, { q: JSON.stringify({ q }) }]) expect(await refused(note)).toEqual(naming(name));
		}
		// This may be a line end before `ote` or a backslash before the name, so the call is not run.
		expect(await refused("one\\note <arg_key>zz</arg_key>")).toEqual(naming("note"));
	});

	it("refuses a call with more text in recovered arguments than it reads", async () => {
		const long = (length: number) => spill("at", JSON.stringify({ x: "1".repeat(length) }));
		expect(await refusal(spillable({ at: point }), spillable({ at: pointX }), long(300_000))).toEqual(naming("at.y"));
		expect(await refusal(spillable({ at: point }), spillable({ at: pointX }), long(100_000))).toBeUndefined();
	});

	it.each(["", "null", "[]", " [ ]\n", "{}"])("counts the text %j as not sent", async empty => {
		const before = object({ at: list(text), b: text });
		const now = object({ at: list(text) });
		// Discarded text is not read, so there the name alone counts.
		expect(await refusal(before, now, { at: `["1"]${pair("b", empty)}` })).toEqual(naming("b"));
		expect(await refusal(before, now, { at: ["1"], b: empty })).toBeUndefined();
		const recovered = (value: string) => ({ a: `1${pair("b", value)}${pair("n", "3")}` });
		expect(await refusal(spillable({ b: text }), spillable({}), recovered(empty))).toBeUndefined();
		expect(await refusal(spillable({ b: text }), spillable({}), recovered("[0]"))).toEqual(naming("b"));
	});

	it("reads the definition no more often when more arguments ran into another one", async () => {
		let reads = 0;
		const counted = {
			get type() {
				reads++;
				return "string";
			},
		};
		const before = object({ list: list(text), at: point, b: text });
		const tool = offered(object({ list: list(text), at: object({ x: counted }) }));
		const session = declared(tool.name, toolWireSchema(offered(before)));
		const readsFor = async (count: number) => {
			const spilled = Array.from({ length: count }, (_, i) => pair("at", `{"x":"${i}"}`) + pair(`c${i}`, "1"));
			reads = 0;
			expect(await blocked(session, tool, { list: `["1"]${spilled.join("")}` })).toBeUndefined();
			return reads;
		};
		expect(await readsFor(200)).toBe(await readsFor(1));
		const last = `["1"]${pair("at", '{"x":"1"}')}${pair("at", '{"y":"1"}')}`;
		expect(await blocked(session, tool, { list: last })).toEqual(naming("at.y"));
	});

	it("counts an earlier definition from another kind of tool", async () => {
		const tool = offered(a);
		const session = declared(tool.name, ab);
		expect(await blocked(session, tool, sentAb)).toEqual(naming("b"));
		expect(await blocked(session, tool, { a: "1" })).toBeUndefined();
	});

	it("lists the current parameters, or says that there are none", async () => {
		const now = object({ a: text, c: text }, ["a"]);
		expect(await refusal(ab, now, sentAb)).toEndWith("Expected parameters: a (required), c");
		expect(await refusal(ab, object({}, [], closed), sentAb)).toEndWith("It takes no parameters.");
	});
});
