import { expect, it } from "bun:test";
import { compileLiteralTest } from "../src/regex/literal-test";

it("finds either alignment of every literal, including UTF-16 halves and folded probes", () => {
	const raw = ["$$", "a*b", "CaseSensitive", "Zebra", "🦊kit", "\ud83d", "\udd8akit", "x\n[]"];
	const folded = ["ghp_", "sk-key", "Bearer "];
	for (const mode of ["i", "iu"] as const) {
		const test = compileLiteralTest(raw, folded, mode);
		const regexes = folded.map(literal => new RegExp(RegExp.escape(literal), mode));
		for (const word of [...raw, ...folded, "GHP_", "SK-KEY", "ſK-KEY", "casesensitive", "A*B", "xx", ""]) {
			for (const prefix of ["", "!", "!!", "😀!"]) {
				const input = prefix + word;
				expect(test(input), JSON.stringify(input)).toBe(
					raw.some(literal => input.includes(literal)) || regexes.some(re => re.test(input)),
				);
			}
		}
	}
});

it("retains case mode and both candidate starts when a dense run hands off to native search", () => {
	const words = Array.from({ length: 10 }, (_, n) => `aa-key-${n}`);
	const test = compileLiteralTest([], words);
	for (let offset = 60; offset < 68; offset++) expect(test(`${"a".repeat(offset)}AA-KEY-9`)).toBe(true);
	expect(test("a".repeat(256))).toBe(false);
});
