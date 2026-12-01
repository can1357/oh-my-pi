import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	combineDiagnosticsOutputs,
	combineProjectDescriptions,
	detectProjectTypes,
	interpretEmptyDiagnosticsResult,
} from "../src/lsp/workspace-diagnostics";

const command = ["npx", "tsc", "--noEmit"];

test.each([
	[17, null, "the checker exited with code 17 without reporting anything, so the workspace was not verified"],
	[137, "SIGKILL", "the checker was killed by SIGKILL without reporting anything, so the workspace was not verified"],
	[0, null, "No issues found"],
] as const)("interprets a silent checker exiting %d with signal %s", (code, signal, message) => {
	const expected = code === 0 ? message : `Failed to run npx tsc --noEmit: ${message}`;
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
	await using root = await TempDir.create("@omp-workspace-diagnostics-");
	for (const marker of markers) await Bun.write(root.join(marker), "");
	const detected = await detectProjectTypes(root.path());
	expect(detected.map(entry => entry.type)).toEqual([...types]);
	for (const entry of detected) {
		if (entry.type === "unknown") expect(entry.command).toBeUndefined();
		else if (entry.type === "typescript") expect(entry.command).toEqual(command);
		else if (entry.type === "go" && markers[0] === "go.work")
			expect(entry.description).toBe("Go workspace (go build)");
		else expect(entry.command?.length ?? 0).toBeGreaterThan(0);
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
