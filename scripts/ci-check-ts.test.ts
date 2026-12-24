import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { type CheckPlan, collectCheckJobs, runCheckJobs } from "./ci-check-ts";

test("runs fast failure, slow failure and pass jobs, and retains attributed diagnostics", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	const plan: CheckPlan = {
		toolChecks: [
			{
				name: "tool lint (oxlint)",
				command: [
					"bun",
					"-e",
					`await Bun.write(${JSON.stringify(tmp.join("started-fast"))}, "started"); console.error('src/fast.ts:4:7: expected: "green"'); console.error('received: "red"'); process.exit(2)`,
				],
				cwd: dir,
			},
			{
				name: "slow package type check",
				command: [
					"bun",
					"-e",
					`await Bun.write(${JSON.stringify(tmp.join("started-slow"))}, "started"); await Bun.sleep(30); console.error("src/slow.ts:9:2: expected 2, received 3"); process.exit(3)`,
				],
				cwd: dir,
			},
			{
				name: "passing neighboring package type check",
				command: ["bun", "-e", `await Bun.write(${JSON.stringify(tmp.join("started-pass"))}, "started")`],
				cwd: dir,
			},
		],
		typeChecks: [],
	};
	const lines: string[] = [];

	const exitCode = await runCheckJobs(plan, { concurrency: 2, emit: line => lines.push(line) });
	const report = lines.join("\n");

	expect(exitCode).toBe(1);
	expect(await Bun.file(tmp.join("started-fast")).exists()).toBe(true);
	expect(await Bun.file(tmp.join("started-slow")).exists()).toBe(true);
	expect(await Bun.file(tmp.join("started-pass")).exists()).toBe(true);
	const progressIndex = lines.findIndex(line => /^✗ tool lint \(oxlint\) \(\d+\.\ds, exit 2\)$/.test(line));
	const failureDumpIndex = lines.findIndex(line => line.startsWith("\n✗ tool lint (oxlint) (exit 2)"));
	expect(progressIndex).toBeGreaterThanOrEqual(0);
	expect(failureDumpIndex).toBeGreaterThan(progressIndex);
	expect(report).toContain("slow package type check");
	expect(report).toContain("passing neighboring package type check");
	expect(report).toContain("(cd ");
	expect(report).toContain("src/fast.ts:4:7");
	expect(report).toContain('expected: "green"');
	expect(report).toContain('received: "red"');
	expect(report).toContain("src/slow.ts:9:2");
	expect(report).toContain("expected 2, received 3");
});

test("a failing linter does not prevent collected package type checks from running", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	await Bun.write(
		tmp.join("package.json"),
		JSON.stringify({
			scripts: {
				"check:tools:lint": `bun -e 'await Bun.write(${JSON.stringify(tmp.join("started-lint"))}, "ran"); console.error("scripts/example.ts:6:3: expected true, received false"); process.exit(2)'`,
				"check:tools:format": `bun -e 'await Bun.write(${JSON.stringify(tmp.join("started-format"))}, "ran")'`,
			},
		}),
	);
	for (const name of ["first", "second"]) {
		await Bun.write(
			tmp.join("packages", name, "package.json"),
			JSON.stringify({
				name,
				scripts: {
					"check:types": `bun -e 'await Bun.write(${JSON.stringify(tmp.join(`started-${name}`))}, "ran")'`,
				},
			}),
		);
	}
	const lines: string[] = [];
	const exitCode = await runCheckJobs(await collectCheckJobs(dir), {
		concurrency: 2,
		emit: line => lines.push(line),
	});
	const report = lines.join("\n");

	expect(exitCode).toBe(1);
	for (const name of ["lint", "format", "first", "second"]) {
		expect(await Bun.file(tmp.join(`started-${name}`)).exists()).toBe(true);
	}
	expect(report).toContain("tool lint (oxlint)");
	expect(report).toContain("first check:types");
	expect(report).toContain("second check:types");
	expect(report).toContain("scripts/example.ts:6:3");
	expect(report).toContain("expected true, received false");
});

test("returns success when every independent check passes", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	const plan: CheckPlan = {
		toolChecks: ["one", "two", "three"].map(name => ({
			name,
			command: ["bun", "-e", "await Bun.sleep(5)"],
			cwd: dir,
		})),
		typeChecks: [],
	};
	const exitCode = await runCheckJobs(plan, { concurrency: 2, emit: () => {} });

	expect(exitCode).toBe(0);
});

test("keeps the pool bounded to the requested concurrency", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	const plan: CheckPlan = {
		toolChecks: Array.from({ length: 8 }, (_, index) => ({
			name: `check ${index}`,
			command: ["bun", "-e", "await Bun.sleep(20)"],
			cwd: dir,
		})),
		typeChecks: [],
	};
	let active = 0;
	let maximum = 0;

	const exitCode = await runCheckJobs(plan, {
		concurrency: 3,
		emit: () => {},
		spawn: (command, options) => {
			active += 1;
			maximum = Math.max(maximum, active);
			const child = Bun.spawn(command, options);
			void child.exited.then(() => {
				active -= 1;
			});
			return child;
		},
	});

	expect(exitCode).toBe(0);
	expect(maximum).toBeLessThanOrEqual(3);
	expect(maximum).toBeGreaterThanOrEqual(1);
	expect(active).toBe(0);
});

test("collects all package type checks independently from the tool checks", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	await Bun.write(
		tmp.join("packages", "first", "package.json"),
		JSON.stringify({ name: "first", scripts: { "check:types": "tsgo" } }),
	);
	await Bun.write(
		tmp.join("packages", "second", "package.json"),
		JSON.stringify({ name: "second", scripts: { "check:types": "tsgo" } }),
	);
	await Bun.write(
		tmp.join("packages", "no-types", "package.json"),
		JSON.stringify({ name: "no-types", scripts: { lint: "oxlint" } }),
	);

	const plan = await collectCheckJobs(dir);

	expect(plan.toolChecks.map(job => job.name)).toEqual(["tool lint (oxlint)", "tool format (oxfmt)"]);
	expect(plan.genPrompts).toBeUndefined();
	expect(plan.typeChecks.map(job => job.name)).toEqual(["first check:types", "second check:types"]);
	expect(plan.typeChecks.every(job => job.command.at(-1) === "check:types")).toBe(true);
});

test("records a process-start error as a failure and still prints the summary", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	const missing = tmp.join("definitely-not-an-executable");
	const plan: CheckPlan = {
		toolChecks: [
			{ name: "broken launcher", command: [missing], cwd: dir },
			{ name: "passing neighboring check", command: ["bun", "-e", "process.exit(0)"], cwd: dir },
		],
		typeChecks: [],
	};
	const lines: string[] = [];

	const exitCode = await runCheckJobs(plan, { concurrency: 2, emit: line => lines.push(line) });
	const report = lines.join("\n");

	expect(exitCode).toBe(1);
	expect(report).toContain("broken launcher");
	expect(report).toContain("failed to start");
	expect(report).toContain("passing neighboring check");
	expect(report).toContain("1/2 checks passed; 1 failed");
});

test("keeps warnings from passing checks and prints a copy-pasteable rerun command", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = path.join(tmp.path(), "path with space");
	await fs.mkdir(dir);
	const lines: string[] = [];

	const exitCode = await runCheckJobs(
		{
			toolChecks: [
				{ name: "warns", command: ["bun", "-e", "console.error('warning: kept'); "], cwd: dir },
				{ name: "fails", command: ["bun", "-e", "process.exit(4)"], cwd: dir },
			],
			typeChecks: [],
		},
		{ concurrency: 2, emit: line => lines.push(line) },
	);
	const report = lines.join("\n");

	expect(exitCode).toBe(1);
	expect(report).toContain("warning: kept");
	expect(report).toContain(`$ (cd '${dir}' && bun -e 'process.exit(4)')`);
});

test("runs gen:prompts before package type checks when defined", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	const generated = tmp.join("generated.flag");
	await Bun.write(
		tmp.join("package.json"),
		JSON.stringify({
			scripts: {
				"check:tools:lint": "bun -e 'process.exit(0)'",
				"check:tools:format": "bun -e 'process.exit(0)'",
				"gen:prompts": `bun -e 'await Bun.sleep(20); await Bun.write(${JSON.stringify(generated)}, "ready")'`,
			},
		}),
	);
	await Bun.write(
		tmp.join("packages", "first", "package.json"),
		JSON.stringify({
			name: "first",
			scripts: {
				"check:types": `bun -e 'if (!(await Bun.file(${JSON.stringify(generated)}).exists())) process.exit(9)'`,
			},
		}),
	);
	const lines: string[] = [];

	const exitCode = await runCheckJobs(await collectCheckJobs(dir), {
		concurrency: 4,
		emit: line => lines.push(line),
	});
	const report = lines.join("\n");

	expect(exitCode).toBe(0);
	expect(report).toContain("prompt declarations (gen:prompts)");
	expect(report).toContain("first check:types");
	expect(report).toContain("4/4 checks passed; 0 failed");
});

test("skips dependent type checks if gen:prompts fails while still running tool checks", async () => {
	await using tmp = await TempDir.create("omp-ci-check-");
	const dir = tmp.path();
	await Bun.write(
		tmp.join("package.json"),
		JSON.stringify({
			scripts: {
				"check:tools:lint": `bun -e 'await Bun.write(${JSON.stringify(tmp.join("started-lint"))}, "ran")'`,
				"check:tools:format": `bun -e 'await Bun.write(${JSON.stringify(tmp.join("started-format"))}, "ran")'`,
				"gen:prompts": `bun -e 'console.error("broken prompt template"); process.exit(2)'`,
			},
		}),
	);
	await Bun.write(
		tmp.join("packages", "first", "package.json"),
		JSON.stringify({
			name: "first",
			scripts: {
				"check:types": `bun -e 'await Bun.write(${JSON.stringify(tmp.join("started-first"))}, "ran")'`,
			},
		}),
	);
	const lines: string[] = [];

	const exitCode = await runCheckJobs(await collectCheckJobs(dir), {
		concurrency: 4,
		emit: line => lines.push(line),
	});
	const report = lines.join("\n");

	expect(exitCode).toBe(1);
	expect(await Bun.file(tmp.join("started-lint")).exists()).toBe(true);
	expect(await Bun.file(tmp.join("started-format")).exists()).toBe(true);
	expect(await Bun.file(tmp.join("started-first")).exists()).toBe(false);
	expect(report).toContain("broken prompt template");
	expect(report).toContain("Skipped 1 dependent checks");
	expect(report).toContain("2/3 checks passed; 1 failed; 1 skipped");
});
