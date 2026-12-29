import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	combineDiagnosticsOutputs,
	combineProjectDescriptions,
	detectProjectTypes,
	interpretEmptyDiagnosticsResult,
	runWorkspaceDiagnostics,
} from "../src/lsp/workspace-diagnostics";

const command = ["tsc", "--noEmit"];

test.each([
	[17, null, "the checker exited with code 17 without reporting anything, so the workspace was not verified"],
	[137, "SIGKILL", "the checker was killed by SIGKILL without reporting anything, so the workspace was not verified"],
	[0, null, "No issues found"],
] as const)("interprets a silent checker exiting %d with signal %s", (code, signal, message) => {
	const expected = code === 0 ? message : `Failed to run tsc --noEmit: ${message}`;
	expect(interpretEmptyDiagnosticsResult(code, signal, command)).toBe(expected);
});

test.each([
	[
		"polyglot root (#8385)",
		["Cargo.toml", "tsconfig.json", "go.mod", "pyproject.toml"],
		["rust", "typescript", "go", "python"],
	],
	["single toolchain", ["tsconfig.json"], ["typescript"]],
	["overlapping Go markers", ["go.work", "go.mod"], ["go"]],
	["overlapping Python markers", ["pyproject.toml", "pyrightconfig.json"], ["python"]],
	["no markers", [], ["unknown"]],
] as const)("detects toolchains in %s", async (_name, markers, types) => {
	await using root = await TempDir.create("omp-workspace-diagnostics-");
	for (const marker of markers) await Bun.write(root.join(marker), "");
	const detected = await detectProjectTypes(root.path());
	expect(detected.map(entry => entry.type)).toEqual([...types]);
	for (const entry of detected) {
		if (entry.type === "unknown") expect(entry.command).toBeUndefined();
		else if (entry.type === "typescript") continue;
		else if (entry.type === "go" && markers[0] === "go.work")
			expect(entry.description).toBe("Go workspace (go build)");
		else expect(entry.command?.length ?? 0).toBeGreaterThan(0);
	}
});

async function writeExecutable(file: string, output: string): Promise<void> {
	await Bun.write(file, `#!/bin/sh\necho "${output}"\nexit 2\n`);
	await fs.chmod(file, 0o755);
}

// #23729: `npx tsc` without a local `typescript` downloads the registry package `tsc`.
test.skipIf(process.platform === "win32").each([
	["project-local tsc wins over PATH", { local: true, global: true }, "local tsc ran"],
	["tsc on PATH without a local install", { local: false, global: true }, "global tsc ran"],
	["no tsc anywhere", { local: false, global: false }, "TypeScript check skipped"],
] as const)("runs the TypeScript checker for %s", async (_name, setup, expected) => {
	await using root = await TempDir.create("omp-workspace-diagnostics-tsc-");
	await Bun.write(root.join("tsconfig.json"), "{}");
	await Bun.write(root.join("package.json"), "{}");
	const binDir = root.join("bin");
	await fs.mkdir(binDir);
	// A package runner on PATH must never be used as the checker.
	await writeExecutable(path.join(binDir, "npx"), "npx ran");
	if (setup.local) await writeExecutable(root.join("node_modules/.bin/tsc"), "local tsc ran");
	if (setup.global) await writeExecutable(path.join(binDir, "tsc"), "global tsc ran");

	const originalPath = process.env.PATH;
	process.env.PATH = binDir;
	try {
		const { output } = await runWorkspaceDiagnostics(root.path());
		expect(output).toContain(expected);
		expect(output).not.toContain("npx ran");
	} finally {
		process.env.PATH = originalPath;
	}
});

test("attributes diagnostics to each checker when the root is polyglot", () => {
	const rust = { type: "rust", description: "Rust (cargo check)", output: "No issues found" } as const;
	const ts = {
		type: "typescript",
		description: "TypeScript (tsc --noEmit)",
		output: "src/a.ts(1,1): error TS2304",
	} as const;
	expect(combineProjectDescriptions([rust, ts])).toBe("Rust (cargo check) + TypeScript (tsc --noEmit)");
	expect(combineDiagnosticsOutputs([rust])).toBe("No issues found");
	expect(combineDiagnosticsOutputs([rust, ts])).toBe(
		"=== Rust (cargo check) ===\nNo issues found\n\n=== TypeScript (tsc --noEmit) ===\nsrc/a.ts(1,1): error TS2304",
	);
});
