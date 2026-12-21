import { describe, expect, it } from "bun:test";
import { mapPromptArguments, missingRequiredPromptArguments } from "../src/mcp/prompt-args";
import { parseCommandArgs } from "../src/utils/command-args";

const declared = [{ name: "path" }, { name: "ref" }, { name: "depth" }];

/** Shape of a prompt with two required paths followed by optional arguments. */
const compareVersions = [
	{ name: "left_target_path", required: true },
	{ name: "right_target_path", required: true },
	{ name: "left_manifest_id" },
	{ name: "right_manifest_id" },
	{ name: "focus_occurrence_id" },
];

it.each([
	[["a", "b"], { path: "a", ref: "b" }],
	[["depth=y"], { depth: "y" }],
	[["path=a.ts", "ref=main", "3"], { path: "a.ts", ref: "main", depth: "3" }],
	[["ref=given", "first"], { ref: "given", path: "first" }],
	[["a", "b", "c", "ignored"], { path: "a", ref: "b", depth: "c" }],
])("maps prompt tokens %j into declared slots without replacing named values", (tokens, expected) => {
	expect(mapPromptArguments(declared, tokens)).toEqual(expected);
});

it("only forwards explicit names when there are no declared slots", () => {
	expect(mapPromptArguments(undefined, ["ignored", "ref=main"])).toEqual({ ref: "main" });
});

it("forwards names colliding with inherited properties as own arguments", () => {
	const args = mapPromptArguments([{ name: "toString" }, { name: "__proto__" }], ["hello", "dotted"]);
	expect(args).toEqual({ toString: "hello", ["__proto__"]: "dotted" });
	expect(Object.hasOwn(args, "__proto__")).toBe(true);
});

describe("required argument validation and '=' in positional values", () => {
	it("maps two positional paths in declaration order", () => {
		const args = mapPromptArguments(compareVersions, ["/tmp/old.app", "/tmp/new.app"]);
		expect(args).toEqual({ left_target_path: "/tmp/old.app", right_target_path: "/tmp/new.app" });
		expect(missingRequiredPromptArguments(compareVersions, args)).toEqual([]);
	});

	it("reports both required arguments when invoked with none", () => {
		const args = mapPromptArguments(compareVersions, []);
		expect(missingRequiredPromptArguments(compareVersions, args)).toEqual(["left_target_path", "right_target_path"]);
	});

	it("reports only the second required argument when invoked with one positional", () => {
		const args = mapPromptArguments(compareVersions, ["/tmp/old.app"]);
		expect(args).toEqual({ left_target_path: "/tmp/old.app" });
		expect(missingRequiredPromptArguments(compareVersions, args)).toEqual(["right_target_path"]);
	});

	it("accepts name=value for both required arguments", () => {
		const args = mapPromptArguments(compareVersions, [
			"left_target_path=/tmp/old.app",
			"right_target_path=/tmp/new.app",
		]);
		expect(missingRequiredPromptArguments(compareVersions, args)).toEqual([]);
	});

	it("treats an empty name=value as missing, not as a supplied value", () => {
		const args = mapPromptArguments(compareVersions, ["left_target_path=", "/tmp/new.app"]);
		expect(missingRequiredPromptArguments(compareVersions, args)).toEqual(["left_target_path"]);
	});

	it("keeps quoted paths containing spaces as single positional values", () => {
		const tokens = parseCommandArgs('"/tmp/My Apps/old.app" "/tmp/My Apps/new.app"');
		const args = mapPromptArguments(compareVersions, tokens);
		expect(args).toEqual({ left_target_path: "/tmp/My Apps/old.app", right_target_path: "/tmp/My Apps/new.app" });
		expect(missingRequiredPromptArguments(compareVersions, args)).toEqual([]);
	});

	it("does not mistake a positional path containing '=' for a named argument", () => {
		const args = mapPromptArguments(compareVersions, ["/tmp/a=b/old.app", "/tmp/new.app"]);
		expect(args).toEqual({ left_target_path: "/tmp/a=b/old.app", right_target_path: "/tmp/new.app" });
		expect(missingRequiredPromptArguments(compareVersions, args)).toEqual([]);
	});
});
