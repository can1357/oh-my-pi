import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	cursorExecReadPath,
	cursorRawReadPath,
	omitUndefinedArgs,
	piGrepSkip,
	piReadPath,
} from "../src/providers/cursor-pi-args";
import { validateToolArguments } from "../src/utils/validation";

it("omits unset Cursor optionals before ArkType validation without dropping false or zero", () => {
	const tool = {
		name: "grep",
		description: "",
		parameters: type({ pattern: "string", "path?": "string", "case?": "boolean", "skip?": "number | null" }),
	};
	const args = { pattern: "needle", path: undefined, case: false, skip: piGrepSkip(undefined) };
	const call = { type: "toolCall", id: "g1", name: tool.name, arguments: args } as const;
	expect(() => validateToolArguments(tool, call)).toThrow(/path/);
	expect(validateToolArguments(tool, { ...call, arguments: omitUndefinedArgs(args) })).toEqual({
		pattern: "needle",
		case: false,
	});
	expect(omitUndefinedArgs({ timeout: 0, cwd: undefined })).toEqual({ timeout: 0 });
});

it.each([
	["", ":raw"],
	[":10-20", ":raw:10-20"],
	[":10", ":raw:10-"],
	[":raw", ":raw"],
	[":raw:2+3", ":raw:2+3"],
])("normalizes Cursor read path suffix %j to %j", (suffix, expected) => {
	expect(cursorRawReadPath(`/tmp/note.txt${suffix}`)).toBe(`/tmp/note.txt${expected}`);
});

it("adds a range without stacking a second :raw", () => {
	expect(piReadPath("/tmp/note.txt:raw", 2, 1)).toBe("/tmp/note.txt:raw:2+1");
	expect(cursorExecReadPath("/tmp/note.txt", 2, 1)).toBe("/tmp/note.txt:raw:2+1");
});
