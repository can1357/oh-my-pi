import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	repairToolArgumentsLosslessly,
	type ValidateToolArgumentsOptions,
	validateToolArguments,
} from "@oh-my-pi/pi-ai/utils/validation";

// The shapes of omp's `write`, `bash`, and replace-mode `edit` parameters.
const writeShape = type({ path: "string", content: "string" });
const bashShape = type({ command: "string", "timeout?": "number" });
const replaceShape = type({ path: "string", old_string: "string", new_string: "string", "replace_all?": "boolean" });

function run(parameters: unknown, args: Record<string, unknown>, options?: ValidateToolArgumentsOptions): unknown {
	return validateToolArguments(
		{ name: "t", description: "", parameters: parameters as never },
		{ type: "toolCall", id: "call", name: "t", arguments: args },
		options,
	);
}

function errorOf(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		return (error as Error).message;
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

	it("keeps a supplied path and leaves file_path an unknown key, handled as before", () => {
		const args = { path: "keep.txt", file_path: "other.txt", content: "x" };
		// An open schema passes unknown root keys through; a lenient tool keeps the
		// ones its closed schema would drop, so it can refuse them itself.
		expect(run(writeShape, args)).toEqual(args);
		const closed = {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
			additionalProperties: false,
		};
		expect(run(closed, args, { keepUnknownRootKeys: true })).toEqual(args);
		const message = errorOf(() => run(writeShape, { path: "keep.txt", file_path: "other.txt" }));
		expect(header(message)).toContain("content must be a string (was missing)");
		expect(message).toContain('"file_path": "other.txt"');
	});

	it("leaves file_path alone for a tool whose own schema declares it", () => {
		const shape = type({ "path?": "string", "file_path?": "string" });
		expect(run(shape, { file_path: "a.txt" })).toEqual({ file_path: "a.txt" });
	});

	it("does not choose between two aliases of one parameter", () => {
		const [first, second] = [
			{ file_path: "a.ts", filename: "b.ts", content: "x" },
			{ filename: "b.ts", file_path: "a.ts", content: "x" },
		].map(args => header(errorOf(() => run(writeShape, args))));
		expect(second).toBe(first);
		expect(first).toContain("path must be a string (was missing)");
	});

	it("lists every expected parameter when a required argument is missing", () => {
		const message = errorOf(() => run(replaceShape, { path: "a.ts", old_text: "a", replacement: "b" }));
		expect(header(message)).toContain(
			"Expected parameters: path (required), old_string (required), new_string (required), replace_all (optional)",
		);
	});
});

describe("JSON-encoded containers", () => {
	const todoShape = type({ op: "'init' | 'append'", "phase?": "string", "items?": type("string").array() });

	it("decodes a JSON array string where the schema expects an array", () => {
		expect(run(todoShape, { op: "append", phase: "P", items: '["a","b"]' })).toEqual({
			op: "append",
			phase: "P",
			items: ["a", "b"],
		});
	});

	it("keeps a JSON-looking string where the schema expects a string", () => {
		const args = { path: "list.json", content: '["a","b"]' };
		expect(run(writeShape, args)).toEqual(args);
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
		const args = { file_path: "a.md", items: '["x"]', meta: '["not an object"]', limit: "5" };
		const repaired = repairToolArgumentsLosslessly(
			{ name: "t", description: "", parameters },
			{ type: "toolCall", id: "call", name: "t", arguments: args },
		);
		expect(repaired).toEqual({
			path: "a.md",
			items: ["x"],
			meta: '["not an object"]',
			limit: "5",
		});
	});
});
