import { expect, it } from "bun:test";
import { mapPromptArguments } from "../src/mcp/prompt-args";

const declared = [{ name: "path" }, { name: "ref" }, { name: "depth" }];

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
