import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { customToolInput, wireGrammarDefinition } from "@oh-my-pi/pi-ai/providers/grammar";
import type { CustomToolFormat, ProviderSessionState, Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { completionsModel, deltaStream, runStream, userContext, type WirePayload } from "./helpers/tai8";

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

describe("argument grammars on chat completions", () => {
	const edit: Tool = {
		name: "edit",
		description: "Edits files.",
		parameters: type({ input: type("string").describe("The patch.") }),
		customFormat: { syntax: "lark", definition: "// rows\nstart: ROW+\nROW: /[^\\n]*\\n/" },
	};
	const context = userContext("hello", { tools: [edit] });
	const muse = (provider: string) =>
		completionsModel({ id: "meta/muse-glimmer-1.5", provider, baseUrl: "https://example.test/v1" });
	const input = (body: WirePayload) =>
		(body.tools![0].function.parameters!.properties as Record<string, Record<string, unknown>>).input;
	const answer = () => deltaStream([{ content: "ok" }]);

	it("sends a tool's grammar on its input to our engines, and to no other host of the model", async () => {
		const ours = await runStream(muse("stencil"), context, [answer]);
		expect(input(ours.fetch.bodies[0])).toMatchObject({
			type: "string",
			"x-grammar": { syntax: "lark", definition: "start: ROW+\nROW: /[^\\n]*\\n/" },
		});
		const other = await runStream(muse("openrouter"), context, [answer]);
		expect(input(other.fetch.bodies[0])).not.toHaveProperty("x-grammar");
	});

	it("resends without the grammar when a host refuses it, and leaves it out of later turns", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const refusal = () =>
			Response.json(
				{ error: { type: "invalid_request_error", message: "Unrecognized keyword: x-grammar" } },
				{ status: 400 },
			);
		const first = await runStream(muse("stencil"), context, [refusal, answer], { providerSessionState });
		expect(first.result.stopReason).toBe("stop");
		expect(first.fetch.bodies.map(body => "x-grammar" in input(body))).toEqual([true, false]);
		const next = await runStream(muse("stencil"), context, [answer], { providerSessionState });
		expect(next.fetch.bodies.map(body => "x-grammar" in input(body))).toEqual([false]);
	});
});
