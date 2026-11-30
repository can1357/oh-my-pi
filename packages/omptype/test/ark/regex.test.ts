import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

it.each([
	["distinct strings", () => type("/a/&/b/"), ["ab"], ["a", "b"]],
	["identical strings", () => type("/a/&/a/"), ["a"], ["b"]],
	["distinct lists", () => type(["/a/&/b/", "&", "/c/&/d/"]), ["abcd"], ["abc"]],
	["overlapping lists", () => type(["/a/&/b/", "&", "/c/&/b/"]), ["abc"], ["ab"]],
	["identical lists", () => type(["/a/&/b/", "&", "/b/&/a/"]), ["ab"], ["a"]],
	["flag preserved", () => type(/a/i), ["A"], ["b"]],
	["anchored instance", () => type(/^a.*z$/), ["abz"], ["ab"]],
] as const)("%s", (_, T, accepted, rejected) => {
	expectAllows(T(), [...accepted], [...rejected]);
});

it("chained matching rejects non-string operand", () => {
	expect(() => type("number").matching("foo")).toThrow();
});
