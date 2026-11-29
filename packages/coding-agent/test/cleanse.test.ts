import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as cleanseAgent from "@oh-my-pi/pi-coding-agent/cleanse/agent";
import * as cleanseCheckers from "@oh-my-pi/pi-coding-agent/cleanse/checkers";
import { runCleanseCommand } from "@oh-my-pi/pi-coding-agent/cleanse/index";
import { runCleanseLoop } from "@oh-my-pi/pi-coding-agent/cleanse/loop";
import { type CleanseParserKind, parseCleanseDiagnostics } from "@oh-my-pi/pi-coding-agent/cleanse/parsers";
import type {
	CleanseAgentOutcome,
	CleanseAssignment,
	CleanseDiagnostic,
	CleanseDiagnosticReport,
} from "@oh-my-pi/pi-coding-agent/cleanse/types";
import { createProgressReporter } from "@oh-my-pi/pi-coding-agent/cli/progress-reporter";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("cleanse diagnostics", () => {
	test("parses cargo clippy JSON into a project-relative actionable diagnostic", () => {
		const stdout = JSON.stringify({
			reason: "compiler-message",
			message: {
				message: "useless use of vec!",
				code: { code: "clippy::useless_vec" },
				level: "warning",
				spans: [
					{
						file_name: "src/main.rs",
						is_primary: true,
						line_start: 2,
						column_start: 18,
						line_end: 2,
						column_end: 31,
						suggested_replacement: "[1, 2, 3]",
					},
				],
			},
		});

		const diagnostics = parseCleanseDiagnostics("rust", {
			checker: "cargo clippy (.)",
			projectCwd: "/repo",
			checkerCwd: "/repo",
			stdout,
			stderr: "",
		});

		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]).toMatchObject({
			checker: "cargo clippy (.)",
			file: "src/main.rs",
			line: 2,
			column: 18,
			endLine: 2,
			endColumn: 31,
			code: "clippy::useless_vec",
			severity: "warning",
			message: "useless use of vec!",
			suggestion: "[1, 2, 3]",
		});
	});

	test("discovers package test scripts only when test mode is enabled", async () => {
		using temp = TempDir.createSync("@omp-cleanse-tests-");
		const root = temp.path();
		// The suite runs the package's test script with the package manager it finds on PATH, as it
		// must for a real project; the bun running this test goes first there, so the result does not
		// depend on which bun, if any, the machine's PATH holds. The script names that bun by its path,
		// because the checker's child gets the environment this process started with, not this PATH.
		const bin = path.join(root, "bin");
		await fs.mkdir(bin);
		await fs.symlink(process.execPath, path.join(bin, "bun"));
		const pathBefore = process.env.PATH;
		process.env.PATH = `${bin}${path.delimiter}${pathBefore ?? ""}`;
		try {
			await Bun.write(
				path.join(root, "package.json"),
				JSON.stringify({
					packageManager: "bun@1.3.14",
					scripts: { test: `${JSON.stringify(process.execPath)} -e "process.exit(3)"` },
				}),
			);
			await Bun.write(path.join(root, "src", "index.ts"), "export const value = 1;\n");

			const withoutTests = await cleanseCheckers.discoverCleanseDiagnosticSuite(root);
			const withTests = await cleanseCheckers.discoverCleanseDiagnosticSuite(root, { includeTests: true });
			const report = await withTests.run();

			expect(withoutTests.checkers).toHaveLength(0);
			expect(withTests.checkers).toHaveLength(1);
			expect(report.checks[0]).toMatchObject({
				label: "bun test (.)",
				exitCode: 3,
			});
			expect(report.diagnostics[0]?.message).toContain("bun test (.) failed with exit code 3");
		} finally {
			if (pathBefore === undefined) delete process.env.PATH;
			else process.env.PATH = pathBefore;
		}
	});

	test("excludes generated Bazel trees from checker discovery", async () => {
		using temp = TempDir.createSync("@omp-cleanse-ignore-");
		const root = temp.path();
		await Bun.write(path.join(root, "src", "index.ts"), "export const value = 1;\n");
		await Bun.write(
			path.join(root, "bazel-output", "fixture", "package.json"),
			JSON.stringify({ scripts: { test: `bun -e "process.exit(3)"` } }),
		);

		const suite = await cleanseCheckers.discoverCleanseDiagnosticSuite(root, { includeTests: true });

		expect(suite.checkers).toHaveLength(0);
	});
});

describe("cleanse progress", () => {
	test.each([true, false])("reports worker completion only on a TTY: %s", isTTY => {
		const writes: string[] = [];
		const progress = createProgressReporter("Repairing", {
			isTTY,
			write(text) {
				writes.push(text);
				return true;
			},
		});
		progress.start(2);
		progress.complete();
		progress.complete();
		progress.finish();
		if (isTTY) {
			expect(writes).toHaveLength(4);
			for (let index = 0; index < 3; index++) {
				expect(writes[index]).toMatch(new RegExp(`^\\rRepairing \\[.*${index}/2.*\\x1b\\[K$`));
			}
			expect(writes[3]).toBe("\n");
		} else {
			expect(writes).toEqual([]);
		}
	});

	test("renders a live repair board and permanent outcome lines on TTY output", async () => {
		const output: string[] = [];
		const isTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
		vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			output.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		});

		const initial = report([...fileDiagnostics("a.rs", 1), ...fileDiagnostics("b.rs", 1)]);
		const clean = report([]);
		let runCount = 0;
		const descriptors = [{ id: "mock", label: "mock checker", language: "Test", cwd: ".", command: "mock" }];
		const suite: cleanseCheckers.CleanseDiagnosticSuite = {
			checkers: descriptors,
			selected: descriptors,
			skipped: [],
			select() {},
			async run(options) {
				runCount += 1;
				const current = runCount === 1 ? initial : clean;
				const descriptor = suite.checkers[0];
				if (descriptor) {
					options?.events?.onCheckerStart?.(descriptor);
					if (current.diagnostics.length > 0) {
						options?.events?.onDiagnostics?.(descriptor, current.diagnostics);
					}
					options?.events?.onCheckerEnd?.(
						{
							id: descriptor.id,
							label: descriptor.label,
							language: descriptor.language,
							cwd: "/repo",
							command: descriptor.command,
							exitCode: current.diagnostics.length === 0 ? 0 : 1,
							diagnostics: current.diagnostics,
						},
						5,
					);
				}
				return current;
			},
		};
		let hooks: cleanseAgent.CleanseAgentHooks | undefined;
		const runtime: cleanseAgent.CleanseAgentRuntime = {
			model: "test/model",
			sessionFile: "/tmp/cleanse.jsonl",
			async discoverCheckers() {
				return [];
			},
			async dispatchWorker(assignment, context) {
				const name = `CleanseA${context.worker}`;
				hooks?.onStart?.(name, assignment);
				const outcome: CleanseAgentOutcome = { name, success: true, output: "" };
				hooks?.onFinish?.(outcome, assignment);
				return outcome;
			},
			async followUp() {
				return false;
			},
			async close() {},
		};
		vi.spyOn(cleanseCheckers, "discoverCleanseDiagnosticSuite").mockResolvedValue(suite);
		vi.spyOn(cleanseAgent, "createCleanseAgentRuntime").mockImplementation(async options => {
			hooks = options.hooks;
			return runtime;
		});

		try {
			const result = await runCleanseCommand({ maxAgents: 2, all: true });

			expect(result.status).toBe("clean");
			// Strip ANSI control sequences; the board's repaint framing is not the contract.
			const text = output.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
			// Live repair header painted while workers stream in.
			expect(text).toContain("Repairing [");
			// Checker results and agent outcomes promoted to permanent lines.
			expect(text).toMatch(/●.*mock checker.*2 issues/);
			expect(text).toMatch(/✓.*mock checker.*clean/);
			expect(text).toMatch(/✓.*CleanseA1/);
			expect(text).toMatch(/✓.*CleanseA2/);
			expect(text).toContain("a.rs");
			expect(text).toContain("b.rs");
		} finally {
			if (isTtyDescriptor) Object.defineProperty(process.stdout, "isTTY", isTtyDescriptor);
			else Reflect.deleteProperty(process.stdout, "isTTY");
		}
	});
});

describe("cleanse orchestration", () => {
	test("dispatches streamed diagnostics while checkers are still running", async () => {
		const firstDispatch = Promise.withResolvers<void>();
		let collectSettled = false;
		let dispatchedBeforeCollectEnd = false;

		const result = await runCleanseLoop(
			{ maxAgents: 4 },
			{
				collect: async onDiagnostics => {
					onDiagnostics(fileDiagnostics("a.rs", 2));
					await firstDispatch.promise;
					onDiagnostics(fileDiagnostics("b.rs", 1));
					collectSettled = true;
					return report([...fileDiagnostics("a.rs", 2), ...fileDiagnostics("b.rs", 1)]);
				},
				verify: async () => report([]),
				dispatch: async (_assignment, worker) => {
					if (!collectSettled) dispatchedBeforeCollectEnd = true;
					firstDispatch.resolve();
					return { name: `CleanseA${worker}`, success: true, output: "" };
				},
			},
		);

		expect(dispatchedBeforeCollectEnd).toBe(true);
		expect(result.status).toBe("clean");
		expect(result.workers).toBe(2);
	});

	test.each([true, false])(
		"hands off diagnostics for a running worker's file (steer succeeds: %s)",
		async deliveryWorks => {
			const workerStarted = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const late = { ...fileDiagnostics("a.rs", 1)[0], line: 99, message: "late problem" };
			const followUp = vi.fn(async (_worker: number, _diagnostics: readonly CleanseDiagnostic[]) => {
				release.resolve();
				return deliveryWorks;
			});
			const assignments: CleanseAssignment[] = [];
			let firstFinished = false;
			const result = await runCleanseLoop(
				{ maxAgents: 4 },
				{
					collect: async onDiagnostics => {
						const [initial] = fileDiagnostics("a.rs", 1);
						onDiagnostics([initial]);
						await workerStarted.promise;
						onDiagnostics([late]);
						return report([initial, late]);
					},
					verify: async () => report([]),
					dispatch: async (assignment, worker) => {
						assignments.push(assignment);
						if (worker === 1) {
							workerStarted.resolve();
							await release.promise;
							firstFinished = true;
						} else {
							expect(firstFinished).toBe(true);
						}
						return { name: `CleanseA${worker}`, success: true, output: "" };
					},
					followUp,
				},
			);
			expect(followUp.mock.calls).toEqual([[1, [late]]]);
			expect(result.workers).toBe(deliveryWorks ? 1 : 2);
			if (!deliveryWorks) expect(assignments[1]?.groups[0]?.diagnostics).toEqual([late]);
		},
	);

	test("caps concurrent workers while draining the queue", async () => {
		const started: number[] = [];
		const gates = new Map<number, PromiseWithResolvers<void>>();
		const thirdStarted = Promise.withResolvers<void>();

		const result = await runCleanseLoop(
			{ maxAgents: 2 },
			{
				collect: async onDiagnostics => {
					onDiagnostics(fileDiagnostics("a.rs", 1));
					onDiagnostics(fileDiagnostics("b.rs", 1));
					onDiagnostics(fileDiagnostics("c.rs", 1));
					// Both slots are busy, so the third file must queue.
					expect(started).toEqual([1, 2]);
					gates.get(1)?.resolve();
					await thirdStarted.promise;
					gates.get(2)?.resolve();
					return report([
						...fileDiagnostics("a.rs", 1),
						...fileDiagnostics("b.rs", 1),
						...fileDiagnostics("c.rs", 1),
					]);
				},
				verify: async () => report([]),
				dispatch: async (_assignment, worker) => {
					started.push(worker);
					if (worker === 3) {
						thirdStarted.resolve();
						return { name: `CleanseA${worker}`, success: true, output: "" };
					}
					const gate = Promise.withResolvers<void>();
					gates.set(worker, gate);
					await gate.promise;
					return { name: `CleanseA${worker}`, success: true, output: "" };
				},
			},
		);

		expect(started).toEqual([1, 2, 3]);
		expect(result.status).toBe("clean");
		expect(result.workers).toBe(3);
	});

	test("skips verification when no diagnostics stream in", async () => {
		let verified = false;

		const result = await runCleanseLoop(
			{ maxAgents: 2 },
			{
				collect: async () => report([]),
				verify: async () => {
					verified = true;
					return report([]);
				},
				dispatch: async () => {
					throw new Error("no dispatch expected");
				},
			},
		);

		expect(result).toMatchObject({ status: "clean", workers: 0 });
		expect(verified).toBe(false);
	});

	test("reports stalled when verification still finds diagnostics", async () => {
		const initial = fileDiagnostics("a.rs", 1);

		const result = await runCleanseLoop(
			{ maxAgents: 8 },
			{
				collect: async onDiagnostics => {
					onDiagnostics(initial);
					return report(initial);
				},
				verify: async () => report(initial),
				dispatch: async (_assignment, worker) => ({ name: `CleanseA${worker}`, success: true, output: "" }),
			},
		);

		expect(result.status).toBe("stalled");
		expect(result.workers).toBe(1);
		expect(result.report.diagnostics).toHaveLength(1);
	});
});

describe("cleanse alternative-tooling parsers", () => {
	const parse = (kind: CleanseParserKind, stdout: string) =>
		parseCleanseDiagnostics(kind, {
			checker: "checker",
			projectCwd: "/repo",
			checkerCwd: "/repo",
			stdout,
			stderr: "",
		});

	const cases: [CleanseParserKind, string, Partial<CleanseDiagnostic>[]][] = [
		[
			"staticcheck",
			'{"code":"S1002","severity":"error","location":{"file":"/repo/main.go","line":5,"column":7},"end":{"line":5,"column":20},"message":"comparison to bool"}',
			[
				{
					checker: "checker",
					file: "main.go",
					line: 5,
					column: 7,
					endLine: 5,
					endColumn: 20,
					code: "S1002",
					severity: "error",
					message: "comparison to bool",
				},
			],
		],
		[
			"golangci",
			"main.go:10:2: ineffectual assignment to err (ineffassign)\n",
			[{ file: "main.go", line: 10, column: 2, code: "ineffassign", severity: "warning" }],
		],
		[
			"pylint",
			'[{"type":"error","path":"src/app.py","line":3,"column":0,"endLine":3,"endColumn":10,"symbol":"undefined-variable","message-id":"E0602","message":"Undefined variable"}]',
			[{ file: "src/app.py", line: 3, column: 1, endColumn: 11, code: "undefined-variable", severity: "error" }],
		],
		[
			"flake8",
			"src/app.py:1:1: F401 unused import\nsrc/app.py:2:80: W291 trailing whitespace",
			[
				{ file: "src/app.py", line: 1, code: "F401", severity: "error" },
				{ file: "src/app.py", line: 2, code: "W291", severity: "warning" },
			],
		],
		[
			"ty",
			"src/main.py:1:8: error[unresolved-import] Cannot resolve imported module `foo`\nFound 1 diagnostic\n",
			[
				{
					checker: "checker",
					file: "src/main.py",
					line: 1,
					column: 8,
					code: "unresolved-import",
					severity: "error",
					message: "Cannot resolve imported module `foo`",
				},
			],
		],
		[
			"oxlint",
			"src/index.ts:4:10: Variable 'x' is unused. [Warning/no-unused-vars]\n",
			[{ file: "src/index.ts", line: 4, column: 10, code: "no-unused-vars", severity: "warning" }],
		],
		[
			"deno-lint",
			JSON.stringify({
				diagnostics: [
					{
						filename: "file:///repo/mod.ts",
						range: { start: { line: 2, col: 4 }, end: { line: 2, col: 9 } },
						code: "no-var",
						message: "Avoid var",
						hint: "Use let",
					},
				],
				errors: [],
			}),
			[{ file: "mod.ts", line: 2, column: 5, code: "no-var", severity: "warning", suggestion: "Use let" }],
		],
		[
			"stylelint",
			'[{"source":"/repo/styles/site.css","warnings":[{"line":7,"column":3,"rule":"color-no-invalid-hex","severity":"error","text":"Invalid hex"}]}]',
			[{ file: "styles/site.css", line: 7, column: 3, code: "color-no-invalid-hex", severity: "error" }],
		],
		[
			"actionlint",
			'[{"message":"shellcheck reported issue","filepath":".github/workflows/ci.yml","line":12,"column":9,"kind":"shellcheck"}]',
			[{ file: ".github/workflows/ci.yml", line: 12, column: 9, code: "shellcheck", severity: "error" }],
		],
	];
	test.each(cases)("normalizes %s diagnostics", (kind, stdout, expected) => {
		expect(parse(kind, stdout)).toMatchObject(expected);
	});
});

describe("cleanse custom suite", () => {
	test("builds runnable plans from discovery specs and skips unrunnable ones", async () => {
		using temp = TempDir.createSync("@omp-cleanse-custom-");
		const root = temp.path();
		await Bun.write(path.join(root, "src", "a.ts"), "export const value = 1;\n");
		const suite = await cleanseCheckers.buildCustomCleanseSuite(root, [
			{
				label: "fake tsc",
				language: "TypeScript",
				command: [process.execPath, "-e", "console.log('src/a.ts:1:1: error: boom'); process.exit(1)"],
			},
			{ label: "missing tool", command: ["definitely-not-a-real-binary-xyz"] },
			{ label: "escaping cwd", cwd: "../outside", command: [process.execPath, "-e", "1"] },
		]);

		expect(suite.checkers).toMatchObject([{ id: "custom-1", label: "fake tsc", language: "TypeScript" }]);
		expect(suite.skipped).toMatchObject([
			{ label: "missing tool", reason: "executable not found: definitely-not-a-real-binary-xyz" },
			{ label: "escaping cwd" },
		]);

		const report = await suite.run();
		expect(report.checks).toHaveLength(1);
		expect(report.diagnostics).toMatchObject([
			{ checker: "fake tsc", file: "src/a.ts", line: 1, severity: "error", message: "boom" },
		]);
	});

	test("select() narrows which checkers a run executes", async () => {
		using temp = TempDir.createSync("@omp-cleanse-select-");
		const root = temp.path();
		const suite = await cleanseCheckers.buildCustomCleanseSuite(root, [
			{ label: "first", command: [process.execPath, "-e", "console.log('ok')"] },
			{ label: "second", command: [process.execPath, "-e", "console.log('ok')"] },
		]);
		suite.select(["custom-2"]);

		const report = await suite.run();
		expect(report.checks.map(check => check.id)).toEqual(["custom-2"]);
	});
	test("streams partial diagnostics before a long-running checker exits", async () => {
		using temp = TempDir.createSync("@omp-cleanse-stream-");
		const root = temp.path();
		await Bun.write(path.join(root, "f.ts"), "export const a = 1;\n");
		await Bun.write(path.join(root, "g.ts"), "export const b = 2;\n");
		// Integration test of real streaming: the child sleeps to keep the
		// checker alive across flush ticks; fake timers cannot drive a
		// subprocess clock.
		const suite = await cleanseCheckers.buildCustomCleanseSuite(root, [
			{
				label: "slow checker",
				command: [
					process.execPath,
					"-e",
					"console.log('f.ts:1:1: error: first'); await Bun.sleep(700); console.log('g.ts:1:1: error: second')",
				],
			},
		]);
		const batches: CleanseDiagnostic[][] = [];
		const report = await suite.run({
			flushMs: 25,
			events: {
				onDiagnostics(_checker, diagnostics) {
					batches.push([...diagnostics]);
				},
			},
		});

		// The first batch is parsed from partial output while the checker is
		// still sleeping; the rest arrive by the final parse at exit.
		expect(batches.length).toBeGreaterThanOrEqual(2);
		expect(batches[0]).toMatchObject([{ file: "f.ts", severity: "error", message: "first" }]);
		expect(batches.flat()).toMatchObject([
			{ file: "f.ts", message: "first" },
			{ file: "g.ts", message: "second" },
		]);
		expect(report.diagnostics).toMatchObject([
			{ file: "f.ts", message: "first" },
			{ file: "g.ts", message: "second" },
		]);
	});
});

function fileDiagnostics(file: string, count: number): CleanseDiagnostic[] {
	return Array.from({ length: count }, (_, index) => ({
		checker: "checker",
		file,
		line: index + 1,
		code: `E${index + 1}`,
		severity: "error",
		message: `problem ${index + 1}`,
		suggestion: "known fix",
	}));
}

function report(diagnostics: CleanseDiagnostic[]): CleanseDiagnosticReport {
	return {
		checks: [],
		diagnostics,
		skipped: [],
	};
}
