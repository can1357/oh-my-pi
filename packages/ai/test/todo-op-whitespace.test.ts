import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

function check(
	name: string,
	parameters: Tool["parameters"],
	args: Record<string, unknown>,
	expected: Record<string, unknown>,
) {
	const result = validateToolArguments(
		{ name, description: "", parameters },
		{ type: "toolCall", id: "call", name, arguments: args },
	);
	expect(result).toEqual(expected);
}

const operation = type.enumeration(["init", "done"]);
const str = type("string");

it("trims trailing whitespace from an ArkType enum", () => {
	check("todo", type({ op: operation }), { op: "init\n" }, { op: "init" });
});

it("trims enum and const strings behind local JSON Schema refs", () => {
	const schema = {
		type: "object",
		properties: { op: { $ref: "#/$defs/Op" }, view: { $ref: "#/definitions/View" } },
		required: ["op", "view"],
		additionalProperties: false,
		$defs: { Op: { enum: ["init", "done"] } },
		definitions: { View: { const: "summary" } },
	};
	check("todo", schema, { op: "init\n", view: "summary\n" }, { op: "init", view: "summary" });
});

it("trims enum strings inside tuple prefix items", () => {
	check("tuple-op", type({ args: type.tuple([operation]) }), { args: ["init\n"] }, { args: ["init"] });
});

it("trims line terminators from a path without trimming adjacent freeform content", () => {
	check("read", type({ path: str }), { path: "examples/main.py:36-55\n" }, { path: "examples/main.py:36-55" });
	check(
		"write",
		type({ path: str, content: str }),
		{ path: "docs/a.md\n", content: "hello\n" },
		{ path: "docs/a.md", content: "hello\n" },
	);
});

it.each([false, true])("trims path array line terminators but not trailing spaces after coercion: %s", stringify => {
	const paths = ["src/foo.ts\n", "src/bar.ts "];
	const schema = type({ paths: stringify ? type.union([str, str.array()]) : str.array() });
	check(
		"search",
		schema,
		{ paths: stringify ? JSON.stringify(paths) : paths },
		{ paths: ["src/foo.ts", "src/bar.ts "] },
	);
});

it("does not trim identifier fields nested under content payloads", () => {
	const args = { body: { title: "Draft \n" } };
	check("http", type({ body: type({ title: str }) }), args, { body: { title: "Draft \n" } });
});

it("trims title and language fields while keeping code bytes", () => {
	const code = "console.log('hi')\n";
	check(
		"eval",
		type({ language: type.enumeration(["py", "js"]), code: str, title: str.optional() }),
		{ language: "js\n", title: "read example\n", code },
		{ language: "js", title: "read example", code },
	);
});
