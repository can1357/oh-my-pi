import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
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
	test("a request whose target read finishes after a newer request's scan started cannot cancel it", async () => {
		const started = path.join(dir, "started");
		const release = path.join(dir, "release");
		const log = path.join(dir, "attempts");
		const command = writeFakeExecutable(
			dir,
			"biome-request-order",
			`
const fs = require("node:fs");
const target = process.argv.at(-1);
const content = fs.readFileSync(target, "utf8").trim();
fs.appendFileSync(${JSON.stringify(log)}, content + "\\n");
fs.writeFileSync(${JSON.stringify(started)}, "started");
while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
console.log(JSON.stringify({diagnostics:[{message:content, severity:"error", category:"lint/test",
	location:{path:target,start:{line:1,column:1},end:{line:1,column:2}}}]}));
process.exit(1);
`,
		);
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "x\n");
		const biome = client(command);
		const realFile = Bun.file.bind(Bun);
		const staleRead = Promise.withResolvers<void>();
		const finishStaleRead = Promise.withResolvers<void>();
		let held = false;
		// Hold the first request's bytes until the newer request starts its native scan.
		const fileSpy = spyOn(Bun, "file").mockImplementation((source, options) => {
			const file = realFile(source as string, options);
			if (held || String(source) !== target) return file;
			held = true;
			const bytes = file.arrayBuffer();
			file.arrayBuffer = async () => {
				const read = await bytes;
				staleRead.resolve();
				await finishStaleRead.promise;
				return read;
			};
			return file;
		});
		try {
			const stale = biome.lint(target).then(
				() => "completed",
				error => String(error),
			);
			await staleRead.promise;
			await Bun.write(target, "y\n");
			const latest = biome.lint(target).then(
				diagnostics => diagnostics.map(diagnostic => diagnostic.message),
				error => String(error),
			);
			// The real child publishes readiness through the filesystem; fake timers cannot drive it.
			const deadline = Date.now() + 5_000;
			while (!(await Bun.file(started).exists())) {
				if (Date.now() > deadline) throw new Error(`Fixture did not create ${started}`);
				await Bun.sleep(10);
			}
			finishStaleRead.resolve();
			const staleOutcome = await stale;
			await Bun.write(release, "release");
			expect({
				stale: staleOutcome,
				latest: await latest,
				attempts: (await Bun.file(log).text()).trim().split("\n"),
			}).toEqual({
				stale: expect.stringMatching(/superseded by a newer target state/),
				latest: ["y"],
				attempts: ["y"],
			});
		} finally {
			finishStaleRead.resolve();
			await Bun.write(release, "release");
			fileSpy.mockRestore();
			await biome.dispose();
		}
	}, 10_000);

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

	test.skipIf(repoBiome === null)(
		"reports a file type Biome cannot handle as incomplete with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
			);
			const target = path.join(dir, "notes.txt");
			await Bun.write(target, "plain notes\n");
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(target)).rejects.toThrow(
					/unsupported file type: Biome could not determine the language/,
				);
			} finally {
				await biome.dispose();
			}
		},
	);

	test.skipIf(repoBiome === null)(
		"ignores an unknown file type Biome is configured to ignore with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({
					linter: { enabled: true, rules: { recommended: true } },
					files: { ignoreUnknown: true },
				}),
			);
			const target = path.join(dir, "notes.txt");
			await Bun.write(target, "plain notes\n");
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(target)).resolves.toEqual([]);
			} finally {
				await biome.dispose();
			}
		},
	);

	test.skipIf(repoBiome === null)(
		"ignores a Biome-protected file but reports included findings with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
			);
			const protectedTarget = path.join(dir, "package-lock.json");
			const includedTarget = path.join(dir, "included.json");
			const content = '{"a":1,"a":2}\n';
			await Bun.write(protectedTarget, content);
			await Bun.write(includedTarget, content);
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(protectedTarget)).resolves.toEqual([]);
				const diagnostics = await biome.lint(includedTarget);
				expect(diagnostics.find(d => d.code === "lint/suspicious/noDuplicateObjectKeys")).toBeDefined();
			} finally {
				await biome.dispose();
			}
		},
	);

	test.each([
		{
			name: "a foreign-target finding",
			finding: {
				category: "lint/suspicious/noDoubleEquals",
				severity: "error",
				message: "Use strict equality",
				location: { path: "other.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 3 } },
			},
			reason: /no diagnostics attributable to the requested target.*native diagnostic context/,
		},
		{
			name: "a target finding without a start",
			finding: {
				category: "lint/suspicious/noDoubleEquals",
				severity: "error",
				message: "Use strict equality",
				location: { path: "target.ts", end: { line: 1, column: 3 } },
			},
			reason: /unusable diagnostic location.*native diagnostic context/,
		},
		{
			name: "a target finding with an invalid severity",
			finding: {
				category: "lint/suspicious/noDoubleEquals",
				severity: "bogus",
				message: "Use strict equality",
				location: { path: "target.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 3 } },
			},
			reason: /unrecognized diagnostic severity: bogus.*native diagnostic context/,
		},
		{
			name: "a target missing-handler diagnostic",
			finding: {
				category: "files/missingHandler",
				severity: "warning",
				message: "Biome could not determine the language of the file.",
				location: { path: "target.ts", start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
			},
			reason: /unsupported file type: Biome could not determine the language.*native diagnostic context/,
		},
	])("does not let a protection note hide $name", async ({ finding, reason }) => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-protected-mixed",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}, ${JSON.stringify(finding)}]
}));
process.stderr.write("native diagnostic context\\n");
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow(reason);
		} finally {
			await biome.dispose();
		}
	});

	test("returns a located target error alongside a protection note", async () => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-protected-finding",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}, {
		category: "lint/suspicious/noDoubleEquals", severity: "error", message: "Use strict equality",
		location: { path: target, start: { line: 2, column: 3 }, end: { line: 2, column: 5 } }
	}]
}));
`,
		);
		const biome = client(command);
		try {
			expect(await biome.lint(target)).toEqual([
				{
					range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
					severity: 1,
					source: "biome",
					code: "lint/suspicious/noDoubleEquals",
					message: "Use strict equality",
				},
			]);
		} finally {
			await biome.dispose();
		}
	});

	test("keeps a located project info diagnostic when no files were processed", async () => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-located-project",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Located project information",
		location: { path: target, start: { line: 2, column: 3 }, end: { line: 2, column: 5 } }
	}]
}));
`,
		);
		const biome = client(command);
		try {
			expect(await biome.lint(target)).toEqual([
				{
					range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
					severity: 3,
					source: "biome",
					code: "project",
					message: "Located project information",
				},
			]);
		} finally {
			await biome.dispose();
		}
	});

	test.each([
		{ name: "missing", summary: undefined },
		{ name: "changed-file", summary: { changed: 1, unchanged: 0 } },
		{ name: "unchanged-file", summary: { changed: 0, unchanged: 1 } },
	])("rejects a protection-shaped note with a $name summary", async ({ summary }) => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-protected-summary",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: ${JSON.stringify(summary)},
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}]
}));
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow(/unusable diagnostic location/);
		} finally {
			await biome.dispose();
		}
	});
});
