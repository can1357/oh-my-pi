import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { customToolInput, wireGrammarDefinition } from "@oh-my-pi/pi-ai/providers/grammar";
import type { CustomToolFormat, Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

/** A format that never spells the closer: the wire grammar admits it, the input loses it. */
const FREE: CustomToolFormat = { syntax: "lark", definition: "start: ROW+\nROW: /[^\\n]*\\n/" };
/** A format whose grammar spells the closer itself owns it. */
const OWNED: CustomToolFormat = {
	syntax: "lark",
	definition: 'start: "*** Begin Patch" LF "*** End Patch" LF?\n%import common.LF',
};
const EDIT = "@@:open a.ts\n@@:find\nold\n@@:rep\nnew\n";

describe("wireGrammarDefinition", () => {
	it("admits one trailing closer, renaming the start rule but no literal that spells it", () => {
		const format: CustomToolFormat = {
			syntax: "lark",
			definition: '// payload\n?start: "start" body | start\nbody: /start/ starter',
		};
		expect(wireGrammarDefinition(format)).toBe(
			[
				'?omp_payload: "start" body | omp_payload',
				"body: /start/ starter",
				'start: omp_payload ("\\n"? "*** End Patch" "\\n"?)?',
			].join("\n"),
		);
	});

	it("sends a grammar that spells the closer unchanged", () => {
		expect(wireGrammarDefinition(OWNED)).toBe(OWNED.definition);
	});

	it("admits the closer after a regex grammar", () => {
		expect(wireGrammarDefinition({ syntax: "regex", definition: "[a-z]+" })).toBe(
			"(?:[a-z]+)(?:\\n?\\*\\*\\* End Patch\\n?)?",
		);
	});
});

describe("customToolInput", () => {
	it("rechecks trailer ownership when a tool changes its grammar or syntax", () => {
		const format: CustomToolFormat = { syntax: "lark", definition: 'start: "ok" // End Patch' };
		const input = "ok\n*** End Patch\n";
		expect(customToolInput(format, input)).toBe("ok\n");
		format.syntax = "regex";
		expect(customToolInput(format, input)).toBe(input);
		format.syntax = "lark";
		format.definition = OWNED.definition;
		expect(customToolInput(format, input)).toBe(input);
		format.definition = FREE.definition;
		expect(customToolInput(format, input)).toBe("ok\n");
	});

	it.each([
		["a bare closer", `${EDIT}*** End Patch`],
		["a closer with trailing blank and fence rows", `${EDIT}*** End Patch\n\n\`\`\`\n`],
		["a closer in another case with CRLF", `${EDIT}*** end   PATCH \r\n`],
	])("drops %s", (_, input) => {
		expect(customToolInput(FREE, input)).toBe(EDIT);
	});

	it.each([
		["the format owns the closer", OWNED, "*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\n"],
		["the payload opened the envelope", FREE, "*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\n"],
		["the closer is an interior row", FREE, `${EDIT}*** End Patch\nmore\n`],
		["the closer is escaped", FREE, `${EDIT}\\*** End Patch\n`],
		["the closer is indented", FREE, `${EDIT}  *** End Patch\n`],
		["another row ends the input", FREE, `${EDIT}*** End Patching\n`],
	])("keeps the input when %s", (_, format, input) => {
		expect(customToolInput(format, input)).toBe(input);
	});
});

describe("validateToolArguments with a custom-format tool", () => {
	const tool: Tool = {
		name: "edit",
		description: "edit files",
		parameters: type({ input: "string" }),
		customFormat: FREE,
	};
	const call = (customWireName?: string): ToolCall => ({
		type: "toolCall",
		id: "call_1",
		name: "edit",
		arguments: { input: `${EDIT}*** End Patch` },
		...(customWireName ? { customWireName } : {}),
	});

	it("drops the closer from a payload sent as a JSON function call", () => {
		expect(validateToolArguments(tool, call())).toEqual({ input: EDIT });
	});

	it("leaves a custom call to its provider, which already read it through the format", () => {
		expect(validateToolArguments(tool, call("edit"))).toEqual({ input: `${EDIT}*** End Patch` });
	});
});
