import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { MCPTool, type MCPToolDefinition } from "@oh-my-pi/pi-coding-agent/mcp";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { createMockConnection, createMockTransport } from "./mcp-test-utils";

type CapturedRequest = {
	method: string;
	params: Record<string, unknown> | undefined;
};

const unusedContext = {} as CustomToolContext;

const searchSchema: MCPToolDefinition["inputSchema"] = {
	type: "object",
	properties: {
		symbol: { type: "string" },
		language: { type: "string" },
		file: { type: "string" },
		line: { type: "number" },
		column: { type: "number" },
		filters: { type: "object" },
		exact: { type: "boolean" },
	},
	required: ["symbol", "language"],
};

function createCapturedConnection(calls: CapturedRequest[]): MCPServerConnection {
	const transport = createMockTransport(
		new Map([["tools/call", [{ content: [{ type: "text", text: "ok" }] }]]]),
		(method, params) => calls.push({ method, params }),
	);
	return createMockConnection({ tools: {} }, transport);
}

const imageToolDefinition: MCPToolDefinition = {
	name: "read_image_with_model",
	description: "Read an image from a local filesystem path",
	inputSchema: {
		type: "object",
		properties: {
			image_path: { type: "string" },
		},
		required: ["image_path"],
	},
};

async function createLocalImageContext(
	tempDir: TempDir,
): Promise<{ context: CustomToolContext; expectedPath: string }> {
	const artifactsDir = tempDir.join("artifacts");
	const writtenPath = path.join(artifactsDir, "local", "image-issue.png");
	await Bun.write(writtenPath, "png bytes");
	const expectedPath = await fs.realpath(writtenPath);
	return {
		context: {
			localProtocolOptions: {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => "session-id",
			},
		} as CustomToolContext,
		expectedPath,
	};
}

async function expectForwarded(
	inputSchema: MCPToolDefinition["inputSchema"],
	args: Record<string, unknown>,
	expected: Record<string, unknown>,
	context = unusedContext,
) {
	const calls: CapturedRequest[] = [];
	await new MCPTool(createCapturedConnection(calls), { name: "search", inputSchema }).execute(
		"call",
		args,
		undefined,
		context,
	);
	expect(calls).toEqual([{ method: "tools/call", params: { name: "search", arguments: expected } }]);
}

describe("MCP tool arguments", () => {
	it("preserves nested required null values", async () => {
		const payload = { keep: null };
		await expectForwarded(
			{
				type: "object",
				properties: { payload: { type: "object", properties: { keep: { type: "null" } }, required: ["keep"] } },
				required: ["payload"],
			},
			{ payload },
			{ payload },
		);
	});

	it("omits optional object placeholders without dropping required or falsy values", async () => {
		const kept = { symbol: "Foo", language: "", line: 0, exact: false };
		// `file` is unconstrained, so `""` is a placeholder and stays omitted (#3302).
		await expectForwarded(searchSchema, { ...kept, file: "", filters: {} }, kept);
	});

	it("forwards an explicit clear only when the schema pins the empty string (#23182)", async () => {
		// A clear/reset fixture: the server pins "" as the reset value.
		const clearSchema: MCPToolDefinition["inputSchema"] = {
			type: "object",
			properties: { mode: { type: "string", enum: ["", "all", "none"] } },
			required: ["symbol"],
		};
		await expectForwarded(clearSchema, { symbol: "Foo", mode: "" }, { symbol: "Foo", mode: "" });
	});

	it("strips optional empty strings unless the schema explicitly accepts them", async () => {
		// minLength > 0: "" is not a valid value, so it is treated as a placeholder.
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string", minLength: 1 } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo" },
		);
		// pattern rejecting "": "" is not a valid value, so it is stripped.
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string", pattern: "^[a-z]+$" } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo" },
		);
		// enum without "": "" is not a valid value, so it is stripped.
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string", enum: ["a", "b"] } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo" },
		);
		// enum including "": "" is a valid, meaningful value, so it is forwarded.
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string", enum: ["", "a", "b"] } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo", file: "" },
		);
		// const "": an explicit reset/clear value, so it is forwarded.
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string", const: "" } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo", file: "" },
		);
		// pattern matching "" accepts the empty string, so it is forwarded.
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string", pattern: "^[a-z]+$|$" } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo", file: "" },
		);
		// unconstrained string: "" cannot be distinguished from a placeholder, so it is dropped (#3302).
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string" } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo" },
		);
	});

	it("does not throw or forward on schemas that reject or break on the empty string", async () => {
		// A non-string property: "" is invalid against the schema, so it is omitted (#23182 regression).
		await expectForwarded(
			{ type: "object", properties: { column: { type: "number" } }, required: ["symbol"] },
			{ symbol: "Foo", column: "" },
			{ symbol: "Foo" },
		);
		// A pattern the JS engine cannot compile must not abort argument preparation; the
		// schema cannot prove "" acceptable, so the placeholder is omitted.
		await expectForwarded(
			{ type: "object", properties: { file: { type: "string", pattern: "[" } }, required: ["symbol"] },
			{ symbol: "Foo", file: "" },
			{ symbol: "Foo" },
		);
	});

	const intent = { [INTENT_FIELD]: "token" };
	const intentProperty = { properties: { i: { type: "string" } }, required: ["i"] };
	type SchemaCase = [string, Omit<MCPToolDefinition["inputSchema"], "type">, boolean, Record<string, unknown>?];
	const schemas: SchemaCase[] = [
		["ordinary search", searchSchema, false, { symbol: "Foo", language: "TypeScript" }],
		["declared property", intentProperty, true],
		[
			"closed property names",
			{ properties: { value: {} }, propertyNames: { type: "string" }, additionalProperties: false },
			false,
			{ value: "x" },
		],
		["object const", { const: intent }, true],
		["object enum", { enum: [intent] }, true],
		["false property", { properties: { i: false } }, false],
		["false pattern", { patternProperties: { "^i$": false } }, false],
		["unevaluated properties", { unevaluatedProperties: { type: "string" }, minProperties: 1 }, true],
		["forbidden required property", { not: { required: ["i"] } }, false],
		["admitted property name", { propertyNames: { const: INTENT_FIELD }, minProperties: 1 }, true],
		[
			"excluded property name",
			{ properties: { value: { type: "string" } }, propertyNames: { not: { const: INTENT_FIELD } } },
			false,
			{ value: "x" },
		],
		[
			"referenced definition",
			{ $ref: "#/$defs/input", $defs: { input: { type: "object", ...intentProperty } } },
			true,
		],
		[
			"legacy dependencies",
			{ properties: { mode: { type: "string" } }, dependencies: { mode: [INTENT_FIELD] } },
			true,
			{ mode: "active" },
		],
		[
			"unreferenced definition",
			{ ...searchSchema, $defs: { unused: { type: "object", ...intentProperty } } },
			false,
			{ symbol: "Foo", language: "TypeScript" },
		],
	];
	it.each(schemas.map(([name, schema, ownsIntent, args = {}]) => [name, schema, ownsIntent, args] as const))(
		"forwards intent only when the MCP schema owns it: %s",
		async (_name, schema, ownsIntent, args = {}) => {
			await expectForwarded(
				{ type: "object", ...schema },
				{ ...args, ...intent },
				ownsIntent ? { ...args, ...intent } : args,
			);
		},
	);

	it("resolves only standalone local image paths before tools/call", async () => {
		using tempDir = TempDir.createSync("pi-mcp-local-image-");
		const { context, expectedPath } = await createLocalImageContext(tempDir);
		for (const [input, output] of [
			["local://image-issue.png", expectedPath],
			["Attached notes/local://image-issue.png", "Attached notes/local://image-issue.png"],
		]) {
			await expectForwarded(imageToolDefinition.inputSchema, { image_path: input }, { image_path: output }, context);
		}
	});
});
