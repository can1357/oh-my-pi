import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

const getPlaces = () =>
	scope({
		rainForest: { climate: "'wet'", color: "'green'", isRainForest: "true" },
		desert: { climate: "'dry'", color: "'brown'", isDesert: "true" },
		sky: { climate: "'dry'", color: "'blue'", isSky: "true" },
		ocean: { climate: "'wet'", color: "'blue'", isOcean: "true" },
	});
const ocean = { climate: "wet", color: "blue", isOcean: true };
const s = Symbol("lobmyS");

it.each([
	// <=2 branches avoid a switch
	["2 literal branches", () => type("'a'|'b'"), ["a", "b"], ["c"]],
	[">2 literal branches", () => type("'a'|'b'|'c'"), ["a", "b", "c"], ["d"]],
	[">2 domain branches", () => type("string|bigint|number"), ["foo", 5n, 5], [true]],
	["literals in domain branches", () => type("string|bigint|true"), ["foo", 5n, true], [5]],
	[
		"indiscriminable",
		() => getPlaces().type(["ocean", "|", { climate: "'wet'", color: "'blue'", indistinguishableFrom: "ocean" }]),
		[ocean, { climate: "wet", color: "blue", indistinguishableFrom: ocean }],
		[{ climate: "wet", color: "green" }],
	],
	[
		"optional key",
		() =>
			type({ direction: "'forward' | 'backward'", "operator?": "'by'" }).or({
				duration: "'s' | 'min' | 'h'",
				operator: "'to'",
			}),
		[{ direction: "forward" }, { direction: "backward", operator: "by" }, { duration: "min", operator: "to" }],
		[{ duration: "min", operator: "by" }],
	],
	[
		"overlapping default case",
		() => getPlaces().type(["ocean|rainForest", "|", { temperature: "'hot'" }]),
		[ocean, { climate: "wet", color: "green", isRainForest: true }, { temperature: "hot" }],
		[{ temperature: "cold" }],
	],
	[
		"discriminable default",
		() => getPlaces().type([{ temperature: "'cold'" }, "|", ["ocean|rainForest", "|", { temperature: "'hot'" }]]),
		[{ temperature: "cold" }, { temperature: "hot" }, ocean],
		[{ temperature: "warm" }],
	],
	["possibly empty arrays", () => type("string[]|boolean[]"), [[], ["value"], [false]], [[1]]],
	["symbol path", () => type({ [s]: "0" }).or({ [s]: "1" }), [{ [s]: 0 }], [{ [s]: -1 }]],
	[
		"strict discriminated keys",
		() => type({ type: "'A'" }).or({ type: "'B'" }).onUndeclaredKey("reject"),
		[{ type: "A" }, { type: "B" }],
		[{ type: "A", extra: true }],
	],
	[
		"disjoint strict keys",
		() => type({ "+": "reject", something: "'A'" }).or({ "+": "reject", something: "'B'", somethingelse: "number" }),
		[{ something: "A" }, { something: "B", somethingelse: 1 }],
		[{ something: "B" }],
	],
	[
		"array and tuple",
		() => type("null[] | false").or([type.undefined]),
		[false, [null, null], [undefined]],
		[true, [undefined, undefined]],
	],
	[
		"bounded array and tuple",
		() => type("3 <= null[] <= 10 | false").or([type.undefined]),
		[false, [null, null, null], Array.from({ length: 10 }, () => null), [undefined]],
		[[null, null], Array.from({ length: 11 }, () => null)],
	],
	["literal undefined tuple", () => type(["number[]", "|", ["undefined"]]), [[], [undefined]], [[null]]],
] as const)("discriminates %s", (_, T, accepted, rejected) => {
	expectAllows(T(), [...accepted], [...rejected]);
});

it("nested error messages", () => {
	const climate = getPlaces().type("ocean | sky | rainForest | desert");
	expect(climate({ climate: "wet", color: "blue" }).toString()).toBe("isOcean must be true (was missing)");
	expect(climate({ color: "blue" }).toString()).toBe('climate must be "wet" or "dry" (was undefined)');
});

it("symbol path error", () => {
	const T = type({ [s]: "0" }).or({ [s]: "1" });
	expect(T({ [s]: 1 })).toEqual({ [s]: 1 });
	expect(T({ [s]: 2 }).toString()).toBe("[Symbol(lobmyS)] must be 0 or 1 (was 2)");
});

// https://github.com/arktypeio/arktype/issues/1100
it("discriminated null + object", () => {
	const Company = type({ id: "number" }).or("string | null");
	expect(Company(null)).toEqual(null);
	expect(Company({ id: 1 })).toEqual({ id: 1 });
	expect(Company("foo")).toEqual("foo");
	expect(String(Company(5))).toBe("must be { id: a number }, a string or null (was a number)");
});

it("differing inner discriminated paths", () => {
	const T = type({ innerA: { id: "1" } }, "|", { innerB: { id: "1" } })
		.or({ innerA: { id: "2" } })
		.or({ innerB: { id: "2" } });
	for (const value of [{ innerA: { id: 1 } }, { innerB: { id: 1 } }, { innerA: { id: 2 } }, { innerB: { id: 2 } }])
		expect(T(value)).toEqual(value);
	expect(T({})?.toString()).toBe("innerB.id must be 1 or 2 (was undefined)");
});

it("includes non-disjoint branches in corresponding cases", () => {
	const base = type({ id: "0", k1: "number" }).or({ id: "1", k1: "number" });
	// hits the id: 1 case but still resolves via the { name: string } branch
	expect(base.or({ name: "string" })({ name: "foo", id: 1 })).toEqual({ name: "foo", id: 1 });
	// rejecting undeclared keys makes all branches fail
	expect(base.or({ "+": "reject", name: "string" })({ name: "foo", id: 1 }).toString()).toBe(
		"k1 must be a number (was missing)",
	);
});

// https://github.com/arktypeio/arktype/issues/1547
it("discriminates cyclic union on nested path", () => {
	const Thing = scope({
		AChild: { type: "'AChild'", children: "(AParent)[] > 0" },
		AParent: { type: "'AParent'", children: "(AChild)[] > 0" },
		BChild: { type: "'BChild'", children: "unknown[]" },
		BParent: { type: "'BParent'", layout: "number[]", children: "(BChild)[] > 0" },
	}).type("AParent | BParent");
	expect(Thing({ type: "BParent", layout: "", children: [{ type: "BChild", children: [] }] }).toString()).toBe(
		"layout must be an array (was a string)",
	);
});
