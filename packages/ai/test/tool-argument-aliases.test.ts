import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { repairToolArgumentsLosslessly, validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

// The shapes of omp's `write`, `bash`, replace-mode `edit`, and `todo` parameters.
const writeShape = type({ path: "string", content: "string" });
const bashShape = type({ command: "string", "timeout?": "number" });
const replaceShape = type({ path: "string", old_string: "string", new_string: "string", "replace_all?": "boolean" });
const todoShape = type({ op: "'init' | 'append'", "phase?": "string", "items?": type("string").array() });

function run(parameters: Tool["parameters"], args: Record<string, unknown>): unknown {
	return validateToolArguments(
		{ name: "t", description: "", parameters },
		{ type: "toolCall", id: "call", name: "t", arguments: args },
	);
}

/** The arguments a `lenientArgValidation` tool receives once its call failed validation. */
function repair(parameters: Tool["parameters"], args: Record<string, unknown>): unknown {
	return repairToolArgumentsLosslessly(
		{ name: "t", description: "", parameters },
		{ type: "toolCall", id: "call", name: "t", arguments: args },
	);
}

function errorOf(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw error;
	}
	throw new Error("expected a throw");
}

/** The error text before the echoed arguments, which carry the model's own key order. */
const header = (message: string) => message.split("Received arguments:")[0];

describe("cross-harness argument aliases", () => {
	it.each(["file_path", "filePath", "filename", "file", "absolute_path"])("validates %s as path", alias => {
		expect(run(writeShape, { [alias]: "src/a.ts", content: "x" })).toEqual({ path: "src/a.ts", content: "x" });
	});

	it("validates cmd as command", () => {
		expect(run(bashShape, { cmd: "ls -la", timeout: 5 })).toEqual({ command: "ls -la", timeout: 5 });
	});

	it.each([
		{ path: "a.ts", old_text: "a", new_text: "b" },
		{ file_path: "a.ts", original: "a", new_text: "b" },
	])("maps replace-edit aliases onto old_string/new_string: %j", args => {
		expect(run(replaceShape, args)).toEqual({ path: "a.ts", old_string: "a", new_string: "b" });
	});

	it("fills a missing required path from file and keeps file, which an open schema accepts", () => {
		// An MCP-style schema: unknown keys allowed.
		const open = {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
			additionalProperties: true,
		};
		expect(run(open, { file: "report", content: "x" })).toEqual({ file: "report", content: "x", path: "report" });
	});

	it("never overwrites a supplied path with an alias", () => {
		const closed = {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
			additionalProperties: false,
		};
		// The closed schema rejects `file_path`, so the call goes through repair.
		expect(run(closed, { path: "keep.txt", file_path: "other.txt", content: "x" })).toEqual({
			path: "keep.txt",
			content: "x",
		});
	});

	it("does not fill path from a file_path the tool's own schema declares", () => {
		const shape = type({ path: "string", "file_path?": "string" });
		expect(header(errorOf(() => run(shape, { file_path: "a.txt" })))).toContain(
			"path must be a string (was missing)",
		);
	});

	it("does not choose between two aliases of one parameter", () => {
		const [first, second] = [
			{ file_path: "a.ts", filename: "b.ts", content: "x" },
			{ filename: "b.ts", file_path: "a.ts", content: "x" },
		].map(args => header(errorOf(() => run(writeShape, args))));
		expect(second).toBe(first);
		expect(first).toContain("path must be a string (was missing)");
	});

	const pathBranch = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
	const commandBranch = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
	it.each([
		["path branch first", [pathBranch, commandBranch]],
		["command branch first", [commandBranch, pathBranch]],
	])("fills no argument that only a guessed union branch requires (%s)", (_label, anyOf) => {
		// Filling the first failing branch's requirement would pick the payload by branch order.
		expect(() => run({ anyOf }, { file: "a.ts", cmd: "ls" })).toThrow("is required");
	});

	it("lists every expected parameter when a required argument is missing", () => {
		const message = errorOf(() => run(replaceShape, { path: "a.ts", old_text: "a", replacement: "b" }));
		expect(header(message)).toContain(
			"Expected parameters: path (required), old_string (required), new_string (required), replace_all (optional)",
		);
	});

	it("labels no parameter optional when a composed constraint can require it", () => {
		const schema = {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["content"],
			allOf: [{ required: ["path"] }],
		};
		const message = header(errorOf(() => run(schema, { content: "x" })));
		expect(message).toContain("path: is required");
		expect(message).toContain("Expected parameters: path, content (required)");
	});
});

describe("JSON-encoded containers", () => {
	it("decodes a JSON array string where the schema expects an array", () => {
		expect(run(todoShape, { op: "append", phase: "P", items: '["a","b"]' })).toEqual({
			op: "append",
			phase: "P",
			items: ["a", "b"],
		});
	});

	it("repairs losslessly for arguments that skip validation, leaving every other value as sent", () => {
		const parameters = type({
			op: "'append'",
			path: "string",
			"items?": type("string").array(),
			"meta?": type({ "tag?": "string" }),
			"limit?": "number",
		});
		// `op` is missing, so validation fails; a lenient tool still gets these repairs.
		expect(repair(parameters, { file_path: "a.md", items: '["x"]', meta: '["not an object"]', limit: "5" })).toEqual({
			file_path: "a.md",
			path: "a.md",
			items: ["x"],
			meta: '["not an object"]',
			limit: "5",
		});
	});

	const arrayBranch = { type: "object", properties: { value: { type: "array" } }, required: ["a"] };
	const stringBranch = { type: "object", properties: { value: { type: "string" } }, required: ["b"] };
	it.each([
		["array branch first", [arrayBranch, stringBranch]],
		["string branch first", [stringBranch, arrayBranch]],
	])("repairs what the schema itself reports but not a guessed union branch (%s)", (_label, anyOf) => {
		// `items` is the schema's own array; `value` is an array in one branch only, and neither branch validates.
		const schema = { type: "object", properties: { items: { type: "array" } }, anyOf };
		expect(repair(schema, { items: '["x"]', value: "[]" })).toEqual({ items: ["x"], value: "[]" });
	});
});
