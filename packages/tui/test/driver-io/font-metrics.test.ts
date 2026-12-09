import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type FontIo, findCellFontMetrics } from "../../src/driver/caps/font-metrics";
import { buildCollection, buildFont, type FontSpec } from "../helpers/opentype";

function fontIo(files: Record<string, Uint8Array>): FontIo & { reads: string[] } {
	const reads: string[] = [];
	return {
		reads,
		readDir: async dir => {
			const names = Object.keys(files)
				.filter(file => path.posix.dirname(file) === dir)
				.map(file => path.posix.basename(file));
			if (names.length === 0) throw Object.assign(new Error(`ENOENT: ${dir}`), { code: "ENOENT" });
			return names;
		},
		readBytes: async (file, offset, length) => {
			reads.push(file);
			const bytes = files[file];
			if (bytes === undefined) throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
			return bytes.subarray(offset, offset + length);
		},
	};
}

const base: FontSpec = {
	family: "Test Mono",
	unitsPerEm: 2000,
	hhea: [1600, -400, 0],
	typo: [1500, -500, 100],
	win: [1800, 600],
	useTypoMetrics: true,
	zeroAdvance: 1200,
};

const find = (faces: string[], io: FontIo, dirs = ["/fonts"], weight = 400) =>
	findCellFontMetrics(faces, weight, dirs, io, path.posix.join);

describe("findCellFontMetrics", () => {
	it("reads the typo metrics when the font sets USE_TYPO_METRICS", async () => {
		const metrics = await find(["test mono"], fontIo({ "/fonts/TestMono.ttf": buildFont(base) }));
		expect(metrics?.lineHeight).toBeCloseTo(2100 / 2000, 9);
		expect(metrics?.zeroAdvance).toBeCloseTo(0.6, 9);
	});

	it("reads the Win metrics plus the hhea line spacing they fall short of otherwise", async () => {
		// Win 1800+600 = 2400; hhea spacing 1600+400+600 = 2600 → gap 200.
		const winOnly = { ...base, useTypoMetrics: false, hhea: [1600, -400, 600] as const };
		const metrics = await find(["Test Mono"], fontIo({ "/fonts/TestMono.ttf": buildFont(winOnly) }));
		expect(metrics?.lineHeight).toBeCloseTo(2600 / 2000, 9);
		// No gap when the Win metrics already exceed the hhea spacing.
		const tall = { ...winOnly, hhea: [1600, -400, 0] as const };
		expect((await find(["Test Mono"], fontIo({ "/fonts/TestMono.ttf": buildFont(tall) })))?.lineHeight).toBeCloseTo(
			2400 / 2000,
			9,
		);
	});

	it("assumes 0.5em for ch when the font maps no 0", async () => {
		const metrics = await find(
			["Test Mono"],
			fontIo({ "/fonts/TestMono.ttf": buildFont({ ...base, zeroAdvance: undefined }) }),
		);
		expect(metrics?.zeroAdvance).toBe(0.5);
	});

	it("maps 0 through a format 12 cmap and clamps past the last hmtx metric", async () => {
		const io = fontIo({
			"/fonts/TestMono.ttf": buildFont({ ...base, cmap12: true, shortHmtx: true, zeroAdvance: 1100 }),
		});
		expect((await find(["Test Mono"], io))?.zeroAdvance).toBeCloseTo(0.55, 9);
	});

	it("finds a face inside a collection by family name, whatever the file is called", async () => {
		const io = fontIo({
			"/fonts/zz.ttc": buildCollection([
				{ ...base, family: "Other Sans", zeroAdvance: 1000 },
				{ ...base, family: "Narrow Mono", zeroAdvance: 900 },
			]),
		});
		expect((await find(["Narrow Mono"], io))?.zeroAdvance).toBeCloseTo(0.45, 9);
	});

	it("picks the face closest to the requested weight, upright first, reading files named like the family first", async () => {
		const io = fontIo({
			"/fonts/aaa-unrelated.ttf": buildFont({ ...base, family: "Unrelated" }),
			"/fonts/TestMono-Bold.ttf": buildFont({ ...base, weight: 700, zeroAdvance: 1300 }),
			"/fonts/TestMono-BoldItalic.ttf": buildFont({ ...base, weight: 700, italic: true, zeroAdvance: 1400 }),
			"/fonts/TestMono-Regular.ttf": buildFont(base),
		});
		expect((await find(["Test Mono"], io))?.zeroAdvance).toBeCloseTo(0.6, 9);
		expect((await find(["Test Mono"], io, ["/fonts"], 700))?.zeroAdvance).toBeCloseTo(0.65, 9);
		// 600 sits between 400 and 700: the closer, bold, wins.
		expect((await find(["Test Mono"], io, ["/fonts"], 600))?.zeroAdvance).toBeCloseTo(0.65, 9);
		expect(io.reads.some(file => file.includes("unrelated"))).toBe(false);
	});

	it("takes the first installed face of a fallback list and searches every directory", async () => {
		const io = fontIo({ "/user/fonts/Second.ttf": buildFont({ ...base, family: "Second", zeroAdvance: 1100 }) });
		const metrics = await find(["Missing Mono", "Second"], io, ["/fonts", "/user/fonts"]);
		expect(metrics?.zeroAdvance).toBeCloseTo(0.55, 9);
		expect(await find(["Missing Mono"], io, ["/fonts", "/user/fonts"])).toBeNull();
	});

	it("skips a truncated font file", async () => {
		const io = fontIo({
			"/fonts/TestMono.ttf": buildFont(base).subarray(0, 40),
			"/fonts/zz.ttf": buildFont({ ...base, zeroAdvance: 1000 }),
		});
		expect((await find(["Test Mono"], io))?.zeroAdvance).toBeCloseTo(0.5, 9);
	});
});
