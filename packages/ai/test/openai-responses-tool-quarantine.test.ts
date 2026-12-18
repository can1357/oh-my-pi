import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { buildParams, convertTools } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, Tool, ToolChoice } from "@oh-my-pi/pi-ai/types";
import { findStrictToolSchemaViolation } from "@oh-my-pi/pi-ai/utils/schema";
import { responsesModel } from "./helpers/tai4";

const openai = responsesModel();
const xai = responsesModel({ id: "grok-4", provider: "xai-oauth", baseUrl: "https://api.x.ai/v1" });

const rawTool = (name: string, parameters: Record<string, unknown>): Tool => ({
	name,
	description: name,
	parameters: parameters as unknown as Tool["parameters"],
});
const badTool = rawTool("mcp__server__bad", {
	type: "object",
	properties: { choice: { enum: ["A", "B"], type: "null" } },
	required: ["choice"],
});
const coverageTool = rawTool("mcp__codebase_memory_check_index_coverage", {
	type: "object",
	properties: { project: { type: "string" }, paths: { type: "array" }, scopes: { type: "array" } },
	required: ["project"],
	anyOf: [{ required: ["paths"] }, { required: ["scopes"] }],
});
const leftoverTool = rawTool("mcp__leftover_union", {
	type: "object",
	properties: { kind: { type: "string" } },
	anyOf: [{ required: ["kind"] }, { minProperties: 2 }],
});
const objectUnionTool = rawTool("mcp__object_union", {
	type: "object",
	properties: { kind: { type: "string" } },
	anyOf: [
		{ type: "object", properties: { a: { type: "string" } } },
		{ type: "object", properties: { b: { type: "number" } } },
	],
});
const goodTool: Tool = { name: "read_file", description: "read a file", parameters: type({ path: "string" }) };

describe("findStrictToolSchemaViolation (#2652)", () => {
	it.each([
		["nullable-enum", { enum: ["A", "B"], type: "null" }, "#/enum"],
		["enum-on-array", { enum: [0, 1, 2], items: { type: "integer" }, type: "array" }, "#/enum"],
		["anyOf/const", { anyOf: [{ const: 5, type: "string" }, { type: "null" }] }, "#/anyOf/0/const"],
		[
			"nested",
			{ type: "object", properties: { tag: { enum: ["x"], type: "null" } }, required: ["tag"] },
			"#/properties/tag/enum",
		],
		["valid enum", { enum: ["a", "b"], type: "string" }, null],
		["nullable union", { enum: ["a", null], type: ["string", "null"] }, null],
		["valid const", { const: 5, type: "integer" }, null],
		["enum on array items", { type: "array", items: { enum: [1, 2], type: "integer" } }, null],
		["untyped enum", { enum: ["x"] }, null],
	])("%s shape reports %p", (_label, schema, expected) => {
		expect(findStrictToolSchemaViolation(schema)).toBe(expected);
	});

	it("accepts a root anyOf of typed object branches even for xAI", () => {
		const schema = {
			anyOf: [
				{ type: "object", properties: { a: { type: "string" } } },
				{ type: "object", properties: { b: { type: "number" } } },
			],
		};
		expect(findStrictToolSchemaViolation(schema, "#", { rejectRootObjectUnion: true })).toBeNull();
	});

	it("rejects an object-typed root that still carries an object-branch anyOf for xAI", () => {
		const schema = {
			type: "object",
			properties: { kind: { type: "string" } },
			anyOf: [
				{ type: "object", properties: { a: { type: "string" } } },
				{ type: "object", properties: { b: { type: "number" } } },
			],
		};
		expect(findStrictToolSchemaViolation(schema, "#", { rejectRootObjectUnion: true })).toBe("#/anyOf");
		expect(findStrictToolSchemaViolation(schema)).toBeNull();
	});
});

describe("convertTools quarantine (#2652)", () => {
	it.each([
		["drops only the provider-rejecting tool", badTool, openai, ["read_file"], undefined],
		["flattens an exclusive-required tool on xAI", coverageTool, xai, [coverageTool.name, "read_file"], undefined],
		["preserves an exclusive-required tool on OpenAI", coverageTool, openai, [coverageTool.name, "read_file"], 2],
		["keeps a leftover object-root union on OpenAI", leftoverTool, openai, [leftoverTool.name, "read_file"], 2],
		["quarantines a leftover object-root union on xAI", leftoverTool, xai, ["read_file"], undefined],
		["quarantines an object-branch root union on xAI", objectUnionTool, xai, ["read_file"], undefined],
		["keeps an object-branch root union on OpenAI", objectUnionTool, openai, [objectUnionTool.name, "read_file"], 2],
	] as const)("%s", (_label, tool, model, names, anyOfLength) => {
		const out = convertTools([tool, goodTool], true, model) as Array<{
			name: string;
			parameters: { anyOf?: unknown[] };
		}>;
		expect(out.map(t => t.name)).toEqual([...names]);
		expect(out[0]?.parameters.anyOf?.length).toBe(anyOfLength);
	});

	it("reports the hidden tool name and the offending schema path", () => {
		const dropped: Array<{ name: string; path: string }> = [];
		convertTools([badTool], true, openai, (name, path) => dropped.push({ name, path }));
		expect(dropped).toEqual([{ name: "mcp__server__bad", path: "#/properties/choice/enum" }]);
	});
});

describe("buildParams tool_choice reconciliation (#2652)", () => {
	const readFn = { type: "function", name: "read_file" } as const;
	const paramsFor = (tools: Tool[], toolChoice: ToolChoice, model = openai) =>
		buildParams(model, { systemPrompt: [], messages: [], tools } as unknown as Context, { toolChoice }, undefined)
			.params;

	it.each([
		[
			"drops a forced quarantined tool",
			[goodTool, badTool],
			{ type: "tool", name: badTool.name },
			["read_file"],
			undefined,
		],
		["drops 'required' when every tool was quarantined", [badTool], "required", [], undefined],
		[
			"keeps a forced surviving tool",
			[goodTool, badTool],
			{ type: "tool", name: "read_file" },
			["read_file"],
			readFn,
		],
	] as const)("%s", (_label, tools, toolChoice, names, expected) => {
		const params = paramsFor([...tools], toolChoice as ToolChoice);
		expect((params.tools as Array<{ name: string }>).map(t => t.name)).toEqual([...names]);
		expect(params.tool_choice).toEqual(expected);
	});

	it("keeps a forced native computer choice when only a sibling tool is quarantined", () => {
		const computer: Tool = { ...rawTool("computer", {}), parameters: type({}), native: { type: "computer" } };
		const params = paramsFor([computer, badTool], { type: "computer" }, { ...openai, supportsComputerUse: true });
		expect(params.tools).toEqual([{ type: "computer" }]);
		expect(params.tool_choice).toEqual({ type: "computer" });
	});
});
