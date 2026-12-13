import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

// Issue #8886 — some providers (notably Gemini) serialize array arguments as
// flattened property paths (`questions[0].id`) instead of a nested array.

// Mirrors the shape of OMP's `ask` tool (`packages/coding-agent/src/tools/ask.ts`).
const questionItem = type({
	id: type("string"),
	question: type("string"),
	options: type({ label: type("string") }).array(),
	"recommended?": type("number"),
});

const askTool: Tool = {
	name: "ask",
	description: "Ask the user a question",
	parameters: type({ questions: questionItem.array().atLeastLength(1) }),
};

function validate(parameters: Record<string, unknown>, tool = askTool) {
	return validateToolArguments(tool, { type: "toolCall", id: "call-1", name: tool.name, arguments: parameters });
}

describe("Flattened array-property normalization (issue #8886)", () => {
	it("rebuilds a nested questions array from flattened property paths", () => {
		const result = validate({
			"questions[0].id": "doc_structure",
			"questions[0].question": "Which format should we adopt?",
			"questions[0].options[0].label": "Structured Markdown",
			"questions[0].options[1].label": "Plain text",
			"questions[0].recommended": 0,
		});

		expect(result).toEqual({
			questions: [
				{
					id: "doc_structure",
					question: "Which format should we adopt?",
					options: [{ label: "Structured Markdown" }, { label: "Plain text" }],
					recommended: 0,
				},
			],
		});
	});

	it("handles multiple array elements across the same property", () => {
		const result = validate({
			"questions[0].id": "q1",
			"questions[0].question": "First",
			"questions[0].options[0].label": "A",
			"questions[1].id": "q2",
			"questions[1].question": "Second",
			"questions[1].options[0].label": "B",
		});

		expect(result).toEqual({
			questions: [
				{ id: "q1", question: "First", options: [{ label: "A" }] },
				{ id: "q2", question: "Second", options: [{ label: "B" }] },
			],
		});
	});

	it("supports bare leaf array elements", () => {
		const tool: Tool = {
			name: "t",
			description: "",
			parameters: type({ tags: type("string").array().atLeastLength(2) }),
		};
		const result = validate({ "tags[0]": "alpha", "tags[1]": "beta" }, tool);
		expect(result).toEqual({ tags: ["alpha", "beta"] });
	});

	it("preserves non-flattened sibling keys", () => {
		const result = validate({
			title: "Session",
			"questions[0].id": "q",
			"questions[0].question": "Go?",
			"questions[0].options[0].label": "Yes",
		});
		expect(result).toEqual({
			title: "Session",
			questions: [{ id: "q", question: "Go?", options: [{ label: "Yes" }] }],
		});
	});

	it("leaves non-array dotted keys untouched", () => {
		const tool: Tool = { name: "t", description: "", parameters: type({ "a.b": type("number"), c: type("number") }) };
		const args = { "a.b": 1, c: 2 };
		const result = validate(args, tool);
		expect(result).toEqual(args);
	});

	it.each([
		["an invalid array index", { "questions[foo]": "nope" }],
		[
			"a flattened path colliding with a literal key",
			{ questions: [5], "questions[0].id": "x" } satisfies Record<string, unknown>,
		],
	] as const)("surfaces a validation error rather than dropping %s", (_case, args) => {
		expect(() => validate(args)).toThrow(/Validation failed for tool "ask"/);
	});
});
