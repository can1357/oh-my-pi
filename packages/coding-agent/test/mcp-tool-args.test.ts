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
		file: { $ref: "#/$defs/nonEmptyPath" },
		line: { type: "number" },
		column: { type: "number" },
		filters: { type: "object" },
		exact: { type: "boolean" },
	},
	required: ["symbol", "language"],
	$defs: { nonEmptyPath: { type: "string", minLength: 1 } },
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

	it("omits optional empty placeholders without dropping required or falsy values", async () => {
		const kept = { symbol: "Foo", language: "", line: 0, exact: false };
		await expectForwarded(searchSchema, { ...kept, file: "", filters: {} }, kept);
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
