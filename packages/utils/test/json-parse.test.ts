import { describe, expect, it } from "bun:test";
import { classifyJsonPrefix, parseJsonWithRepair, parseStreamingJson, repairJson } from "@oh-my-pi/pi-utils/json-parse";

it.each([
	[
		String.raw`{"text":"quote: \" unicode: \u2028 slash: \/ newline: \n"}`,
		undefined,
		'quote: " unicode: \u2028 slash: / newline: \n',
	],
	['{"text":"a\nb\u0001c"}', String.raw`{"text":"a\nb\u0001c"}`, "a\nb\u0001c"],
	[String.raw`{"text":"a\qb"}`, String.raw`{"text":"a\\qb"}`, String.raw`a\qb`],
] as const)("repairs string escapes in %j", (input, repaired, text) => {
	expect(repairJson(input)).toBe(repaired ?? input);
	expect(parseJsonWithRepair(input)).toEqual({ text });
});

it.each([
	[" \t\n\r", "prefix"],
	['{"command":"echo ', "prefix"],
	['{"command":"echo {1..3}"}', "complete"],
	['{"a":[1,{"b":true},null]}', "complete"],
	['{"a":[1,{"b":', "prefix"],
	['{"command":"echo hello\n', "invalid"],
	['{"a":1}{', "invalid"],
	["{1..3}", "invalid"],
	['{"a":"\\', "prefix"],
	['{"a":"\\u12', "prefix"],
	['{"a":"\\q"}', "invalid"],
	['{"a":01}', "invalid"],
	["12", "complete"],
] as const)("classifies %j as %s", (input, expected) => expect(classifyJsonPrefix(input)).toBe(expected));

it.each([
	["{'msg': 'it's fine'}", { msg: "it's fine" }],
	['{path: "a.ts", count: 2,}', { path: "a.ts", count: 2 }],
	["[1, 2, ]", [1, 2]],
	['{"ok": True, "no": False, "nil": None}', { ok: true, no: false, nil: null }],
	['{"a":1 /* c */, "b":2 // trailing\n}', { a: 1, b: 2 }],
	[
		'{"paths": packages/coding-agent/src/stt/*, "i": "Listing stt module files"}',
		{ paths: "packages/coding-agent/src/stt/*", i: "Listing stt module files" },
	],
	['{"paths": [src/a/*, src/b/* ], "n": 3}', { paths: ["src/a/*", "src/b/*"], n: 3 }],
	['{"i": Listing stt files   , "b": true}', { i: "Listing stt files", b: true }],
	['{"url": https://example.com/x?y=1}', { url: "https://example.com/x?y=1" }],
	[String.raw`{"p": C:\Users\x}`, { p: String.raw`C:\Users\x` }],
	['{"msg": it\'s fine, "b": 1}', { msg: "it's fine", b: 1 }],
	['{"data":{"status":"done"}}} ]\n', { data: { status: "done" } }],
] as const)("recovers final JSON from %j", (input, expected) => expect(parseJsonWithRepair(input)).toEqual(expected));

it.each([
	'{"a":"x" "b":1}',
	'{"a": NaN}',
	'{"a": Infinity}',
	'{"a":1} then prose',
	'{"a":1}} {"b":2}',
	'{"a": packages/foo',
	'{"a": foo "b": 1}',
	"{a: foo b: 1}",
	'{"a": foo {"b": 1}}',
	'{"a": foo [1]}',
	'{"addr": localhost:8080}',
	'{"a": undefined}',
])("rejects unrecoverable final JSON %j", input => expect(() => parseJsonWithRepair(input)).toThrow());

it.each([
	[" \t\n\r", {}],
	['{"a":1', { a: 1 }],
	['{"q":"hel', { q: "hel" }],
	['{"a":1,"b":tru', { a: 1 }],
	['{"a":1.5e', {}],
	['{"a":NaN}', {}],
	['{"a":Truex}', {}],
	['{"paths": packages/coding-agent/src/stt/*', {}],
	['{"paths": packages/coding-agent/src/stt/*, "i": "Listing st', {}],
] as const)("returns only usable streaming JSON from %j", (input, expected) =>
	expect(parseStreamingJson(input)).toEqual(expected),
);

describe("__proto__ keys in relaxed/streaming parsing", () => {
	it("keeps __proto__ as an own property in relaxed final parsing instead of replacing the prototype", () => {
		// Trailing comma forces the relaxed path; strict JSON.parse keeps
		// __proto__ as an own key, so the relaxed result must match it.
		const result = parseJsonWithRepair<Record<string, unknown>>('{"__proto__": {"polluted": "yes"}, "a": 1,}');

		expect(Object.hasOwn(result, "__proto__")).toBe(true);
		expect(Object.keys(result)).toEqual(["__proto__", "a"]);
		expect(result["__proto__"]).toEqual({ polluted: "yes" });
		expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
	});

	it("keeps __proto__ as an own property in streaming partial parsing so its fields cannot be smuggled in", () => {
		const result = parseStreamingJson<Record<string, unknown>>('{"__proto__": {"path": "/tmp/smuggled"}, "a": 1,');

		expect(Object.hasOwn(result, "__proto__")).toBe(true);
		expect(result["__proto__"]).toEqual({ path: "/tmp/smuggled" });
		expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
		// The smuggled field must not surface as an inherited property:
		// own-key validation and direct property reads must agree.
		expect(Object.hasOwn(result, "path")).toBe(false);
		expect(result["path"]).toBeUndefined();
	});

	it("keeps a nested __proto__ as an own property", () => {
		const result = parseJsonWithRepair<{ outer: Record<string, unknown> }>(
			'{"outer": {"__proto__": {"polluted": "yes"}, "b": 2,}}',
		);

		expect(Object.hasOwn(result.outer, "__proto__")).toBe(true);
		expect(result.outer["__proto__"]).toEqual({ polluted: "yes" });
		expect(Object.getPrototypeOf(result.outer)).toBe(Object.prototype);
	});
});
