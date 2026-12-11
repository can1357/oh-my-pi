import { describe, expect, test } from "bun:test";
import { parseCodeStatus } from "@oh-my-pi/pi-natives";
import { computeRepairRegion, repairParseRegression } from "./auto-repair";

const PATH = "/repo/src/sample.ts";

function sourceParses(code: string): boolean {
	return parseCodeStatus({ code: code.length === 0 ? "\n" : code, path: PATH }).parsed;
}

/** A parseable base file with distinct sections so multi-hunk edits stay apart. */
const BASE = [
	"export function alpha(a: number): number {",
	"\treturn a + 1;",
	"}",
	...Array.from({ length: 10 }, (_, i) => `export const pad${i} = ${i};`),
	"export function beta(b: number): number {",
	"\tconst doubled = b * 2;",
	"\treturn doubled;",
	"}",
	...Array.from({ length: 10 }, (_, i) => `export const tail${i} = ${i};`),
].join("\n");
const broken = BASE.replace("const doubled = b * 2;", "const doubled = (b * 2;");
const section = (built: string, label: string) => built.split(label)[1].split("```")[1].trim();
const closeParen = (built: string) => section(built, "AFTER (broken):").replace("(b * 2;", "(b * 2);");

describe("computeRepairRegion", () => {
	test("isolates the breaking hunk of a multi-hunk edit and its reference restores the parse", () => {
		const next = broken.replace("return a + 1;", "return a + 2;");
		const region = computeRepairRegion({ path: PATH, prev: BASE, next });
		if (!region) throw new Error("Expected a repair region");
		expect(region.brokenText).not.toContain("return a + 2;");
		expect(region.brokenText).toContain("(b * 2;");
		expect(region.language).toBe("typescript");
		const lines = next.split("\n");
		lines.splice(region.bStart, region.bEnd - region.bStart, ...region.referenceText.split("\n"));
		expect(sourceParses(lines.join("\n"))).toBe(true);
	});

	test("returns undefined when the broken span exceeds the region cap", () => {
		const bigBody = Array.from({ length: 200 }, (_, i) => `\tconst v${i} = ${i};`).join("\n");
		const prev = `export function big(): void {\n${bigBody}\n}\n`;
		const next = `export function big(: void {\n${bigBody.replaceAll("const", "let")}\n}\n`;
		expect(computeRepairRegion({ path: PATH, prev, next })).toBeUndefined();
	});
});

describe("repairParseRegression", () => {
	test.each([24, 26])("repairs both syntax culprits among %i separate changes", async count => {
		const before = Array.from({ length: count }, (_, i) => [
			`export function step${i}(): number {`,
			`\treturn ${i} + 0;`,
			"}",
			`// separator ${i}`,
			"",
		]).flat();
		before.push("export const unchangedTail = 1;");
		const after = [...before];
		const repaired = [...before];
		for (let i = 0; i < count; i++) {
			after[i * 5 + 1] = i < count - 2 ? `\treturn ${i} + 1;` : `\treturn (${i} + 1;`;
			repaired[i * 5 + 1] = i < count - 2 ? `\treturn ${i} + 1;` : `\treturn (${i} + 1);`;
		}
		const bStart = (count - 3) * 5;
		const reference = [...after];
		for (let i = count - 2; i < count; i++) reference[i * 5 + 1] = before[i * 5 + 1];
		let completions = 0;
		const repair = await repairParseRegression(
			{ path: PATH, prev: before.join("\n"), next: after.join("\n") },
			async () => {
				completions++;
				return repaired.slice(bStart).join("\n");
			},
		);
		expect(completions).toBe(1);
		expect(repair).toEqual({
			content: repaired.join("\n"),
			attempts: 1,
			region: {
				bStart,
				bEnd: after.length,
				brokenText: after.slice(bStart).join("\n"),
				referenceText: reference.slice(bStart).join("\n"),
				language: "typescript",
			},
		});
	});

	test("accepts a candidate that fixes the syntax while keeping the intended change", async () => {
		const repair = await repairParseRegression({ path: PATH, prev: BASE, next: broken }, async built => {
			expect(built).toContain("const doubled = b * 2;");
			return closeParen(built);
		});
		expect(repair?.attempts).toBe(1);
		expect(repair?.content).toBe(BASE.replace("b * 2;", "(b * 2);"));
	});

	test.each([
		["a parseable revert", (built: string) => section(built, "BEFORE (valid typescript):")],
		["a still-broken candidate", () => "const doubled = (b * 2; // still broken"],
	])("rejects %s after the feedback retry", async (_label, complete) => {
		let calls = 0;
		const repair = await repairParseRegression({ path: PATH, prev: BASE, next: broken }, async built => {
			calls++;
			return complete(built);
		});
		expect(repair).toBeUndefined();
		expect(calls).toBe(2);
	});

	test("rescues a candidate whose echoed context lost its indentation", async () => {
		const repair = await repairParseRegression({ path: PATH, prev: BASE, next: broken }, async built =>
			closeParen(built)
				.split("\n")
				.map(line => line.trimStart())
				.join("\n"),
		);
		if (!repair) throw new Error("Expected a repair");
		expect(sourceParses(repair.content)).toBe(true);
		// Realignment restored original bytes for echoed context; only the changed line keeps the model's shape.
		expect(repair.content).toContain("\treturn doubled;");
		expect(repair.content).toContain("(b * 2);");
	});

	test("feeds the failed attempt back and succeeds on the retry", async () => {
		let calls = 0;
		const repair = await repairParseRegression({ path: PATH, prev: BASE, next: broken }, async built => {
			if (++calls === 1) return "const doubled = (b * 2;";
			expect(built).toContain("PREVIOUS ATTEMPT (rejected):");
			return closeParen(built);
		});
		expect(repair?.attempts).toBe(2);
		expect(sourceParses(repair?.content ?? "(")).toBe(true);
	});
});
