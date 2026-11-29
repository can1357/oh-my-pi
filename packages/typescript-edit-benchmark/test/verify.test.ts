import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { verifyExpectedFiles } from "@oh-my-pi/typescript-edit-benchmark/verify";

type Files = Record<string, string>;

/** Writes both trees, verifies, and returns the result plus the actual tree's contents afterwards. */
async function verify(expected: Files, actual: Files) {
	await using tempDir = await TempDir.create("@reach-benchmark-verify-");
	const write = async (dir: string, files: Files) => {
		await fs.mkdir(dir, { recursive: true });
		for (const name in files) await Bun.write(path.join(dir, name), files[name]);
	};
	const [expectedDir, actualDir] = [tempDir.join("expected"), tempDir.join("actual")];
	await write(expectedDir, expected);
	await write(actualDir, actual);
	const result = await verifyExpectedFiles(expectedDir, actualDir);
	const after: Files = {};
	for (const name in actual) after[name] = await Bun.file(path.join(actualDir, name)).text();
	return { result, after };
}

const ts = (content: string): Files => ({ "index.ts": content });

describe("verifyExpectedFiles", () => {
	it.each([
		["missing", ts("export const value = 1;\n"), {}, "Missing files: index.ts"],
		[
			"unexpected",
			ts("export const value = 1;\n"),
			{ ...ts("export const value = 1;\n"), "extra.ts": "export const extra = true;\n" },
			"Unexpected files: extra.ts",
		],
	])("reports %s files", async (_, expected, actual, error) => {
		const { result } = await verify(expected, actual);
		expect(result.success).toBe(false);
		expect(result.error).toContain(error);
	});

	it("fails with diff output when formatted content differs", async () => {
		const { result } = await verify(ts("const value = 1;\n"), ts("const value = 2;\n"));
		expect(result.success).toBe(false);
		expect(result.diff).toContain("-const value = 1;");
		expect(result.diff).toContain("+const value = 2;");
		expect(result.diffStats?.linesChanged).toBeGreaterThan(0);
		expect(result.diffStats?.charsChanged).toBeGreaterThan(0);
	});

	it.each([
		// Formatting equivalence must not rewrite the agent's file.
		["whitespace differences", "function test() {\n  return 1;\n}\n", "function test(){\nreturn 1;\n}\n"],
		// A block move leaving one extra blank line at the seam: prettier keeps single blank lines,
		// so formatting alone cannot repair this.
		[
			"a stray seam blank line",
			"function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n",
			"function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n",
		],
	])("treats code differing only by %s as formatted-equivalent", async (_, expected, actual) => {
		const { result, after } = await verify(ts(expected), ts(actual));
		expect(result.success).toBe(true);
		expect(result.formattedEquivalent).toBe(true);
		expect(after["index.ts"]).toBe(actual);
	});

	it.each([
		["normalizes line endings", ts("export const value = 1;\r\n"), ts("export const value = 1;\n"), true],
		[
			"accepts whitespace-only diffs in non-formatted files",
			{ "notes.txt": "alpha  beta\ngamma\n" },
			{ "notes.txt": "alpha beta\ngamma\n" },
			true,
		],
		// One paragraph vs two is a real markdown content difference.
		[
			"keeps blank lines significant for markdown",
			{ "README.md": "alpha\nbeta\n" },
			{ "README.md": "alpha\n\nbeta\n" },
			false,
		],
	])("%s", async (_, expected, actual, success) => {
		expect((await verify(expected, actual)).result.success).toBe(success);
	});

	it("normalizes indent-only diffs even when earlier insertions shift line indices", async () => {
		// Unbalanced paren makes prettier bail, forcing the whitespace-restore pass on raw content.
		const head = "function broken(\n  // missing close paren on purpose\n";
		const { result } = await verify(
			ts(`${head}  return {\n      a: 1,\n      b: 2,\n  };\n}\n`),
			ts(`${head}  const inserted = true;\n  return {\n    a: 1,\n    b: 2,\n  };\n}\n`),
		);
		// Only the inserted const is a real change; the body's indent drift must not show up.
		expect(result.success).toBe(false);
		const changes = (result.diff ?? "").split("\n").filter(line => /^[+-]/.test(line));
		expect(changes.some(line => line.includes("const inserted"))).toBe(true);
		expect(changes.some(line => /\b[ab]:/.test(line))).toBe(false);
	});
});
