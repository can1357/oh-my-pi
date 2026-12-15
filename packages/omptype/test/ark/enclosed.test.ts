import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

const pi = `3.
14159265358979323846264338327950288419716939937510
58209749445923078164062862089986280348253421170679
82148086513282306647093844609550582231725359408128`;

it.each([
	["with spaces", "'this has spaces'", ["this has spaces"], ["this"]],
	["with neighbors", "'foo'|/.*/[]", ["foo", ["x"]], ["bar"]],
	["single-quoted", "'hello'", ["hello"], ["'hello'"]],
	["double-quoted", '"goodbye"', ["goodbye"], ['"goodbye"']],
	["regex literal", "/^a.*/", ["abc"], ["bc"]],
	[
		"mixed quote types",
		`"'single-quoted'"|'"double-quoted"'`,
		["'single-quoted'", '"double-quoted"'],
		["single-quoted"],
	],
	["enclosed operators", "'yes|no|maybe'", ["yes|no|maybe"], ["yes"]],
	["mixed enclosed and unenclosed operators", "'yes|no'|'true|false'", ["yes|no", "true|false"], ["no"]],
	["escaped enclosing", "'don\\'t'", ["don't"], ["don\\'t"]],
	["escaped backslash", "'\\\\'", ["\\"], ["\\\\"]],
	["escaped quoted union member", "'one\\\\two' | 'three'", ["one\\two", "three"], ["one\\\\two"]],
	["string literal stress", `"${pi}"`, [pi], [pi.slice(1)]],
] as const)("%s", (_, def, accepted, rejected) => {
	expectAllows(type(def), [...accepted], [...rejected]);
});

it.each([
	["/.*", ""],
	["'.*", ""],
	['".*', ""],
	["/[/", 'invalid regular expression "/[/"'],
	["x/[/", 'invalid regular expression "/[/"'],
])("rejects %s", (def, message) => {
	expect(() => type(def)).toThrow(message);
});

it("regex exec literal", () => {
	expect(type("x/^a(b)c$/")("abc")).toEqual(["abc", "b"]);
	const User = type({ birthday: "x/^(?<month>\\d{2})-(?<day>\\d{2})-(?<year>\\d{4})$/" });
	expect(User.assert({ birthday: "05-21-1993" }).birthday.groups).toEqual({ month: "05", day: "21", year: "1993" });
});
