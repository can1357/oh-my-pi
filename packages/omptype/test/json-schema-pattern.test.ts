import { expect, it } from "bun:test";
import { compileSimplePattern } from "../src/jsonschema/pattern";

it.each([
	["^[0-9a-f]{8}$", ["deadbeef", "deadbee", "DEADBEEF"]],
	["^\\d{4}-\\d{2}-\\d{2}$", ["2026-10-31", "2026-1-031"]],
	["^[A-Za-z0-9._-]+$", ["A.b_c-9", "a b"]],
	["^a?b$", ["b", "ab", "aab"]],
	["^[a-z]+[0-9]{2}$", ["a12", "a1", "abc12"]],
	["^x*$", ["x", "xxxx"]],
	["^\\d{2,4}$", ["1", "12", "1234", "12345"]],
	["^\\w+\\.json$", ["A_1.json", "a-json"]],
	["^ab{2,}c$", ["abbc", "abc", "abbbbbc"]],
	["^$", ["x", "$"]],
	["^\\$$", ["$", "a$"]],
] as const)("agrees with the u-flag RegExp for %s", (source, inputs) => {
	const helper = compileSimplePattern(source, "test");
	if (helper === undefined) throw new Error(`no optimized pattern for ${source}`);
	const compiled = new Function(`${helper};return test`)() as (value: string) => boolean;
	const regex = new RegExp(source, "u");
	for (const input of ["", "\n", "😀", ...inputs, ...inputs.map(value => `${value}\n`)]) {
		expect({ input, matches: compiled(input) }).toEqual({ input, matches: regex.test(input) });
	}
});

it.each(["^a\\$", "^(a|b)$", "^[^a]+$", "^.$", "abc", "^a+b+$", "^[a-z]+?$", "^é+$", "^\\s+$"])(
	"falls back to RegExp for %s",
	source => expect(compileSimplePattern(source, "test")).toBeUndefined(),
);
