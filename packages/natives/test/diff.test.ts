import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
	type DiffChange,
	DiffSide,
	DiffStream,
	diffLineRuns,
	diffLineRunsWithin,
	diffLines,
	diffWords,
	type PatchHunk,
	structuredPatchHunks,
} from "@oh-my-pi/pi-natives";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

function applyHunks(oldText: string, hunks: PatchHunk[]): string {
	const oldLines = oldText.split("\n");
	const result: string[] = [];
	let oldIdx = 0;
	let removeEofNewline = false;
	for (const hunk of hunks) {
		while (oldIdx < Math.max(hunk.oldStart - 1, 0) && oldIdx < oldLines.length) result.push(oldLines[oldIdx++]!);
		for (const [i, line] of hunk.lines.entries()) {
			if (line.startsWith("\\ No newline at end of file")) {
				if (/^[+ ]/.test(hunk.lines[i - 1] ?? "")) removeEofNewline = true;
				continue;
			}
			if (line[0] !== "+") oldIdx++;
			if (line[0] !== "-") result.push(line.slice(1));
		}
	}
	result.push(...oldLines.slice(oldIdx));
	if (removeEofNewline && result.at(-1) === "") result.pop();
	return result.join("\n");
}

/** diffLines, structuredPatchHunks and diffLineRuns each reconstruct both sides exactly. */
function verifyDiffInvariants(oldText: string, newText: string) {
	const sides = { old: "", new: "" };
	for (const change of diffLines(oldText, newText)) {
		if (!change.added) sides.old += change.value;
		if (!change.removed) sides.new += change.value;
	}
	expect(sides).toEqual({ old: oldText, new: newText });

	for (const context of [0, 3, 4])
		expect(applyHunks(oldText, structuredPatchHunks(oldText, newText, context))).toBe(newText);

	const counts = { old: 0, new: 0 };
	for (const run of diffLineRuns(oldText, newText)) {
		if (!run.added) counts.old += run.count;
		if (!run.removed) counts.new += run.count;
	}
	expect(counts).toEqual({ old: oldText.split("\n").length, new: newText.split("\n").length });
}

/** Deterministic LCG so failures are reproducible. */
function makeRng(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

function randomText(rng: () => number, lines: number, { crlf = false, unicode = false } = {}) {
	const words = unicode
		? ["alpha", "béta", "γάμμα", "デルタ", "🚀rocket", "ω"]
		: ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
	const eol = crlf ? "\r\n" : "\n";
	const out = Array.from({ length: lines }, () =>
		Array.from({ length: 1 + Math.floor(rng() * 4) }, () => pick(rng, words)).join(" "),
	);
	return out.join(eol) + (rng() > 0.5 ? eol : "");
}

function mutate(rng: () => number, text: string, density: number) {
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const roll = rng();
		if (roll < density / 3) lines[i] = `${lines[i]} edited`;
		else if (roll < (density * 2) / 3) lines.splice(i--, 1);
		else if (roll < density) lines.splice(i, 0, `inserted ${Math.floor(rng() * 1000)}`);
	}
	return lines.join("\n");
}

const change = (value: string, kind?: "added" | "removed") => ({
	value,
	count: 1,
	added: kind === "added",
	removed: kind === "removed",
});

describe("native diff correctness", () => {
	test("streamed chunks produce the exact complete-file hunks", async () => {
		const oldText = "same\nold 🚀\ntail\n";
		const newText = "same\nnew 🚀\ntail\n";
		const stream = new DiffStream();
		for (const [side, text] of [
			[DiffSide.Old, oldText],
			[DiffSide.New, newText],
		] as const) {
			const bytes = new TextEncoder().encode(text);
			stream.pushBytes(side, bytes.subarray(0, 11));
			stream.pushBytes(side, bytes.subarray(11));
		}
		expect(stream.progress().stableCommonLines).toBe(1);
		stream.finishSide(DiffSide.Old);
		stream.finishSide(DiffSide.New);

		expect((await stream.finish(3)).hunks).toEqual(structuredPatchHunks(oldText, newText, 3));
		expect(stream.text(DiffSide.Old)).toBe(oldText);
		expect(stream.text(DiffSide.New)).toBe(newText);
		expect(stream.lines(DiffSide.New, 1, 1)).toEqual(["new 🚀"]);
	});

	test("native file open streams complete lines without a JS file read", async () => {
		const file = path.join(tempDir("pi-diff-stream-"), "source.txt");
		await Bun.write(file, "first\nsecond\n");
		const stream = new DiffStream();
		stream.finishSide(DiffSide.Old);
		await stream.openFile(DiffSide.New, file, 1024);
		expect(stream.progress()).toMatchObject({ newDone: true, newLines: 2, tooLarge: false });
		expect(stream.lines(DiffSide.New, 0)).toEqual(["first", "second"]);
	});

	test.each([
		["", ""],
		["", "a\nb\n"],
		["a\nb\n", ""],
		["same\ntext\n", "same\ntext\n"],
		["a\nb\nc", "a\nx\nc"],
		["a\r\nb\r\nc\r\n", "a\r\nx\r\nc\r\n"],
		["a\nb\n", "a\r\nb\r\n"],
		["líne ünicode 🚀\nsecond\n", "líne ünicode 🚀\nsécond\n"],
		["lone\rcarriage\n", "lone\rreturn\n"],
		// A legitimate embedded NUL is content, not a terminator.
		["a\u0000\nb\n", "a\u0000\nc\n"],
	])("edge case %j -> %j", (oldText, newText) => {
		verifyDiffInvariants(oldText, newText);
	});

	test("word diff behavior", () => {
		expect(diffWords("foo bar baz", "foo qux baz")).toEqual([
			change("foo "),
			change("bar", "removed"),
			change("qux", "added"),
			change(" baz"),
		]);
	});

	test("ill-formed UTF-16 is legal content, preserved code unit for code unit", () => {
		// UTF-8 conversion would collapse distinct lone surrogates into U+FFFD and report "no change".
		const a = "a\ud800b";
		const b = "a\ud801b";
		expect(diffLines(a, b)).toEqual([change(a, "removed"), change(b, "added")]);
		expect(diffWords("alpha \ud800 beta", "alpha \ud801 beta")).toEqual([
			change("alpha "),
			change("\ud800", "removed"),
			change("\ud801", "added"),
			change(" beta"),
		]);
		expect(diffLineRuns(a, b)).toEqual([
			{ count: 1, added: false, removed: true },
			{ count: 1, added: true, removed: false },
		]);
		verifyDiffInvariants(a, b);
	});

	test("bounded line runs stop exactly past the edit limit", () => {
		// One line replaced by two: three edits.
		const before = "a\nb\nc\nd";
		const after = "a\nx\ny\nc\nd";
		expect(diffLineRunsWithin(before, after, 3)).toEqual(diffLineRuns(before, after));
		expect(diffLineRunsWithin(before, after, 2)).toBeNull();
		expect(diffLineRunsWithin(before, before, 0)).toEqual([{ count: 4, added: false, removed: false }]);
	});

	test("seeded random word diffs reconstruct the new text exactly", () => {
		// Stresses word/whitespace boundaries: mixed whitespace, punctuation runs, non-Latin scripts,
		// emoji (surrogate pairs), digits, and lone surrogates.
		const tokens = [
			..."word Wörter naïve λέξη слово 単語 🚀 👍🏽 can't co-op ... !? ; (x) 42 3.14".split(" "),
			" ",
			"  ",
			"\t",
			" \t ",
			"\n",
			"\n\n",
			" \n ",
			"\ud800",
			"\udc00",
		];
		const rng = makeRng(0xd1ff);
		const build = () => Array.from({ length: Math.floor(rng() * 40) }, () => pick(rng, tokens)).join("");
		const joined = (changes: DiffChange[], skip: "added" | "removed") =>
			changes
				.filter(c => !c[skip])
				.map(c => c.value)
				.join("");
		for (let round = 0; round < 200; round++) {
			const a = build();
			const b = build();
			const changes = diffWords(a, b);
			// Common tokens carry the new text's whitespace, so the kept+added side is the new text byte for
			// byte, while the kept+removed side keeps all non-whitespace content of the old text in order.
			expect(joined(changes, "removed")).toBe(b);
			expect(joined(changes, "added").replace(/\s+/gu, "")).toBe(a.replace(/\s+/gu, ""));
		}
	});

	test("seeded random documents, including a 10k-line one", () => {
		const rng = makeRng(0xc0ffee);
		for (let round = 0; round < 30; round++) {
			const base = randomText(rng, 5 + Math.floor(rng() * 120), { crlf: round % 3 === 1, unicode: round % 4 === 2 });
			verifyDiffInvariants(base, mutate(rng, base, round % 2 === 0 ? 0.01 : 0.2));
		}
		const large = randomText(rng, 10_000);
		verifyDiffInvariants(large, mutate(rng, large, 0.01));
	});

	test.each(["\n", "\r\n"])("a rewrite past the exact limit rebuilds the new file with %j line ends", eol => {
		const old = Array.from({ length: 8_000 }, (_, i) => (i % 4 === 3 ? "}" : `const a${i} = ${i};`));
		const next = old.map((line, i) => (i < 1_000 || i >= 7_000 || i % 4 === 3 ? line : `let b${i} = ${i};`));
		next[100] = "changed near the start";
		next[7_999] = "changed at the end";
		const oldText = old.join(eol) + eol;
		const newText = next.join(eol);

		const hunks = structuredPatchHunks(oldText, newText, 3);
		expect(applyHunks(oldText, hunks)).toBe(newText);
		expect(hunks).toHaveLength(3);
		expect(hunks[0]).toMatchObject({ oldStart: 98, oldLines: 7, newStart: 98, newLines: 7 });
		expect(hunks[2]).toMatchObject({ oldStart: 7_997, oldLines: 4, newStart: 7_997, newLines: 4 });
		expect(hunks[2]!.lines.at(-1)).toBe("\\ No newline at end of file");
	});

	test("distant edits in reordered sections of similar records keep their own hunks", () => {
		const section = (name: string, records: number, k: number, edited: boolean) =>
			Array.from({ length: records }, (_, q) => [
				"  {",
				`    "name": "${name}${q}${edited && q % 20 === 10 ? " edited" : ""}",`,
				`    "type": "t${(q * k) % 5}",`,
				`    "on": ${(q * k) % 3 === 0},`,
				`    "n": ${(q * k) % 19},`,
				'    "k": [',
				"    ]",
				"  },",
			]).flat();
		const unique = (word: string) => Array.from({ length: 50 }, (_, i) => `${word} ${i}`);
		const file = (edited: boolean, order: readonly (readonly [string, number, number])[]) =>
			[...unique("header"), ...order.flatMap(([n, r, k]) => section(n, r, k, edited)), ...unique("footer"), ""].join(
				"\n",
			);
		const [a, b, c, d] = [
			["a", 150, 1],
			["b", 200, 2],
			["c", 250, 3],
			["d", 300, 4],
		] as const;
		const oldText = file(false, [a, b, c, d]);
		const newText = file(true, [b, a, d, c]);

		const hunks = structuredPatchHunks(oldText, newText, 3);
		expect(applyHunks(oldText, hunks)).toBe(newText);
		const editsAlone = hunks.filter(hunk => {
			const changed = hunk.lines.filter(line => !line.startsWith(" "));
			return changed.length === 2 && changed.some(line => line.endsWith(' edited",'));
		});
		expect(editsAlone).toHaveLength(25);
	});
});
