import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { BiomeClient } from "../src/lsp/clients/biome-client";
import { writeFakeExecutable } from "./helpers/fake-executable";

const repoRoot = path.resolve(import.meta.dir, "../../..");

function resolveRepoBiome(): string | null {
	const platformPackages: Partial<Record<NodeJS.Platform, Partial<Record<NodeJS.Architecture, string[]>>>> = {
		darwin: { arm64: ["cli-darwin-arm64"], x64: ["cli-darwin-x64"] },
		linux: { arm64: ["cli-linux-arm64", "cli-linux-arm64-musl"], x64: ["cli-linux-x64", "cli-linux-x64-musl"] },
		win32: { arm64: ["cli-win32-arm64"], x64: ["cli-win32-x64"] },
	};
	const executable = process.platform === "win32" ? "biome.exe" : "biome";
	for (const packageName of platformPackages[process.platform]?.[process.arch] ?? []) {
		try {
			return Bun.resolveSync(`@biomejs/${packageName}/${executable}`, repoRoot);
		} catch {}
	}
	return Bun.which("biome");
}

const repoBiome = resolveRepoBiome();
let tmp: TempDir;
let dir: string;

beforeEach(() => {
	tmp = TempDir.createSync("omp-biome-client-test-");
	dir = fs.realpathSync(tmp.path());
});
afterEach(() => tmp.remove());

const client = (command: string) =>
	new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, dir);

describe("BiomeClient format", () => {
	test("formats the supplied content instead of stale on-disk content", async () => {
		const target = path.join(dir, "example.ts");
		const unformatted = "export const value:number=1\n";
		const formatted = "export const value: number = 1;\n";
		await Bun.write(target, "export const stale = true;\n");
		const command = writeFakeExecutable(
			dir,
			"biome",
			`import * as fs from "node:fs";
const [command, flag, target] = process.argv.slice(2);
if (command !== "format" || flag !== "--write" || target !== ${JSON.stringify(target)}) process.exit(7);
if (fs.readFileSync(target, "utf8") !== ${JSON.stringify(unformatted)}) process.exit(9);
fs.writeFileSync(target, ${JSON.stringify(formatted)});
`,
		);
		expect(await client(command).format(target, unformatted)).toBe(formatted);
		expect(await Bun.file(target).text()).toBe(formatted);
	});

	test("returns the original content when Biome fails", async () => {
		const command = writeFakeExecutable(dir, "biome-failure", "process.exit(1);\n");
		const content = "export const value = 1;\n";
		expect(await client(command).format(path.join(dir, "example.ts"), content)).toBe(content);
	});

	test.skipIf(repoBiome === null)("honors config includes with a real Biome", async () => {
		await Bun.write(
			path.join(dir, "biome.json"),
			JSON.stringify({ formatter: { enabled: true }, files: { includes: ["src/**/*.ts"] } }),
		);
		const results: string[] = [];
		for (const file of ["src/configured.ts", "excluded/excluded.ts"]) {
			await Bun.write(path.join(dir, file), "export const v:number=1\n");
			results.push(await client(repoBiome!).format(path.join(dir, file), "export const v:number=1\n"));
		}
		expect(results).toEqual(["export const v: number = 1;\n", "export const v:number=1\n"]);
	});
});

describe("BiomeClient lint", () => {
	test("cancels a hung Biome process when diagnostics are aborted", async () => {
		const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
		await Bun.write(path.join(dir, "example.ts"), "export const value = 1;\n");
		const started = Date.now();
		await expect(client(command).lint(path.join(dir, "example.ts"), AbortSignal.timeout(50))).rejects.toBeDefined();
		expect(Date.now() - started).toBeLessThan(2_000);
	}, 5_000);

	test.each([
		{ name: "missing", output: "" },
		{ name: "malformed", output: "{broken" },
	])("retains CLI stderr when an exit-1 $name report is unusable", async ({ output }) => {
		const target = path.join(dir, "unusable.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-unusable-report",
			`
process.stdout.write(${JSON.stringify(output)});
process.stderr.write("  Invalid configuration:\\n\\tunknown field badOption\\n");
process.exit(1);
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow("badOption");
		} finally {
			await biome.dispose();
		}
	});

	test("retains CLI stderr when a report uses an unrecognized severity", async () => {
		const target = path.join(dir, "severity.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-unknown-severity",
			`
const target = process.argv.at(-1);
process.stdout.write(JSON.stringify({ diagnostics: [{ message: "drift", severity: "bogus", location: { path: target, start: { line: 1, column: 1 } } }] }));
process.stderr.write("schema version mismatch\\n");
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow(
				/unrecognized diagnostic severity: bogus.*schema version mismatch/,
			);
		} finally {
			await biome.dispose();
		}
	});

	test.skipIf(repoBiome === null)("maps Biome 2.x --reporter=json diagnostics to 0-indexed LSP ranges", async () => {
		await Bun.write(
			path.join(dir, "biome.json"),
			JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
		);
		await Bun.write(path.join(dir, "lint-me.ts"), "const x: number = 1;\nif (x == 2) {\n}\n");
		await Bun.write(path.join(dir, "clean.ts"), "export const value = 1;\n");

		const diagnostics = await client(repoBiome!).lint(path.join(dir, "lint-me.ts"));
		expect(diagnostics.find(d => d.code === "lint/suspicious/noDoubleEquals")).toMatchObject({
			source: "biome",
			severity: 1,
			message: expect.stringContaining("=="),
			range: { start: { line: 1, character: 6 }, end: { line: 1, character: 8 } },
		});
		expect(await client(repoBiome!).lint(path.join(dir, "clean.ts"))).toEqual([]);
	});

	test.skipIf(repoBiome === null)(
		"ignores excluded files but reports included findings with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({
					linter: { enabled: true, rules: { recommended: true } },
					files: { includes: ["**", "!excluded/**"] },
				}),
			);
			const excludedTarget = path.join(dir, "excluded", "lint-me.ts");
			const includedTarget = path.join(dir, "included", "lint-me.ts");
			const content = "const x: number = 1;\nif (x == 2) {\n}\n";
			await Bun.write(excludedTarget, content);
			await Bun.write(includedTarget, content);
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(excludedTarget)).resolves.toEqual([]);
				const diagnostics = await biome.lint(includedTarget);
				expect(diagnostics.find(d => d.code === "lint/suspicious/noDoubleEquals")).toBeDefined();
			} finally {
				await biome.dispose();
			}
		},
	);
});
