import { expect, it } from "bun:test";
import {
	placementsFromDiff,
	type RenderedHunk,
	renderHunks,
	solveRenderedHunks,
} from "@oh-my-pi/typescript-edit-benchmark/hunks";

const filler = Array.from({ length: 10 }, (_, i) => `line${i}();`).join("\n");
const repeated = Array.from({ length: 4 }, () => "value += 1;");

it.each<[string, string, string, (hunks: RenderedHunk[], inputLines: string[]) => void]>([
	[
		"a block replacement",
		"const a = 1;\nfunction f() {\n\treturn a;\n}\nexport { f };\n",
		"const a = 1;\nfunction f() {\n\treturn a + 1;\n}\nexport { f };\n",
		hunks => {
			expect(hunks).toHaveLength(1);
			expect(hunks[0].unique).toBe(true);
		},
	],
	[
		"a pure insertion below a blank line (anchor must be a visible line)",
		"function f() {\n\n\treturn 1;\n}\n",
		"function f() {\n\n\tconst x = 0;\n\treturn 1;\n}\n",
		([hunk]) => expect(hunk.oldBlock.some(line => line.trim().length > 0)).toBe(true),
	],
	[
		"a pure deletion (context anchor keeps the replacement non-empty)",
		"a();\nb();\nc();\n",
		"a();\nc();\n",
		([hunk]) => {
			expect(hunk.newBlock.length).toBeGreaterThan(0);
			expect(hunk.oldBlock.length).toBeGreaterThan(hunk.newBlock.length);
		},
	],
	[
		"a repeated block (extended with context until unique)",
		"start();\nif (x) {\n\tstop();\n}\nif (y) {\n\tstop();\n}\n",
		"start();\nif (x) {\n\tstop();\n}\nif (y) {\n\thalt();\n}\n",
		([hunk]) => {
			expect(hunk.unique).toBe(true);
			expect(hunk.oldBlock.length).toBeGreaterThan(1);
		},
	],
	[
		"an ambiguous block (non-unique, startLine locates a real occurrence)",
		`${repeated.join("\n")}\n`,
		`${repeated.toSpliced(2, 1, "value += 2;").join("\n")}\n`,
		([hunk], inputLines) => {
			expect(hunk.unique).toBe(false);
			expect(inputLines.slice(hunk.startLine - 1, hunk.startLine - 1 + hunk.oldBlock.length)).toEqual(hunk.oldBlock);
		},
	],
	[
		"two adjacent swapped statements (merged into one hunk)",
		"setup();\nsecond();\nfirst();\nteardown();\n",
		"setup();\nfirst();\nsecond();\nteardown();\n",
		hunks => expect(hunks).toHaveLength(1),
	],
	[
		"distant changes (kept as separate hunks)",
		`alpha();\n${filler}\nomega();\n`,
		`alpha2();\n${filler}\nomega2();\n`,
		hunks => expect(hunks).toHaveLength(2),
	],
])("round-trips %s", (_, input, expected, check) => {
	const inputLines = input.replace(/\n$/, "").split("\n");
	const hunks = renderHunks(inputLines, placementsFromDiff(input, expected));
	if (!hunks) throw new Error("renderHunks returned null");
	check(hunks, inputLines);
	expect(solveRenderedHunks(inputLines, hunks)?.join("\n").concat("\n")).toBe(expected);
});
