#!/usr/bin/env bun

import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..");
const concurrency = 7;

interface CheckJob {
	name: string;
	command: string[];
	cwd: string;
	after?: string;
}

type JobStatus = "pending" | "running" | "done" | "skipped";

interface CheckResult extends CheckJob {
	exitCode: number;
	output: string;
	seconds: number;
}

type CheckSpawn = (
	command: string[],
	options: { cwd: string; stdout: "pipe"; stderr: "pipe" },
) => Bun.Subprocess<"ignore", "pipe", "pipe">;

function shellQuote(word: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

export async function collectCheckJobs(root = repoRoot): Promise<CheckJob[]> {
	const jobs: CheckJob[] = [
		{
			name: "tool lint (oxlint)",
			command: ["bun", "run", "check:tools:lint"],
			cwd: root,
		},
		{
			name: "tool format (oxfmt)",
			command: ["bun", "run", "check:tools:format"],
			cwd: root,
		},
	];
	const rootPackageFile = Bun.file(path.join(root, "package.json"));
	const rootPackageJson = (await rootPackageFile.exists())
		? ((await rootPackageFile.json()) as { scripts?: Record<string, string> })
		: undefined;
	const genPromptsJobName = "prompt declarations (gen:prompts)";
	const hasGenPrompts = rootPackageJson?.scripts?.["gen:prompts"] != null;
	if (hasGenPrompts) {
		jobs.push({
			name: genPromptsJobName,
			command: ["bun", "run", "gen:prompts"],
			cwd: root,
		});
	}
	const packageFiles = await Array.fromAsync(new Bun.Glob("packages/*/package.json").scan({ cwd: root }));
	packageFiles.sort();

	for (const packageFile of packageFiles) {
		const packageRoot = path.dirname(path.join(root, packageFile));
		const packageJson = (await Bun.file(path.join(root, packageFile)).json()) as {
			name?: string;
			scripts?: Record<string, string>;
		};
		if (packageJson.scripts?.["check:types"] == null) continue;
		jobs.push({
			name: `${packageJson.name ?? packageFile} check:types`,
			command: ["bun", "run", "check:types"],
			cwd: packageRoot,
			...(hasGenPrompts ? { after: genPromptsJobName } : {}),
		});
	}

	return jobs;
}

function validateDependencies(jobs: readonly CheckJob[]): Map<string, number> {
	const indexByName = new Map<string, number>();
	for (const [index, job] of jobs.entries()) {
		indexByName.set(job.name, index);
	}
	for (const [index, job] of jobs.entries()) {
		if (job.after == null) continue;
		const seen = new Set<number>([index]);
		let cursor: string | undefined = job.after;
		while (cursor != null) {
			const parentIndex = indexByName.get(cursor);
			if (parentIndex == null) {
				throw new Error(`Unknown prerequisite check for ${job.name}: ${cursor}`);
			}
			if (seen.has(parentIndex)) {
				throw new Error(`Cyclic prerequisite check involving ${job.name}`);
			}
			seen.add(parentIndex);
			cursor = jobs[parentIndex]!.after;
		}
	}
	return indexByName;
}

export async function runCheckJobs(
	jobs: CheckJob[],
	options: {
		concurrency?: number;
		emit?: (line: string) => void;
		spawn?: CheckSpawn;
	} = {},
): Promise<number> {
	const width = options.concurrency ?? concurrency;
	if (!Number.isInteger(width) || width < 1) throw new Error(`Invalid check concurrency: ${width}`);
	const emit = options.emit ?? (line => process.stdout.write(`${line}\n`));
	const spawn = options.spawn ?? Bun.spawn;
	const indexByName = validateDependencies(jobs);
	const statuses: JobStatus[] = Array.from({ length: jobs.length }, () => "pending");
	const results: (CheckResult | undefined)[] = Array.from({ length: jobs.length });
	let waiters: (() => void)[] = [];

	function notify(): void {
		const pendingWaiters = waiters;
		waiters = [];
		for (const wake of pendingWaiters) wake();
	}

	function skipBlockedJobs(): void {
		let changed = true;
		while (changed) {
			changed = false;
			for (let i = 0; i < jobs.length; i++) {
				if (statuses[i] !== "pending") continue;
				const after = jobs[i]!.after;
				if (after == null) continue;
				const parentIndex = indexByName.get(after)!;
				const parentStatus = statuses[parentIndex];
				if (parentStatus === "skipped" || (parentStatus === "done" && results[parentIndex]!.exitCode !== 0)) {
					statuses[i] = "skipped";
					changed = true;
				}
			}
		}
	}

	async function takeNextJob(): Promise<number | null> {
		while (true) {
			skipBlockedJobs();
			let hasRunning = false;
			for (let i = 0; i < jobs.length; i++) {
				if (statuses[i] === "running") {
					hasRunning = true;
					continue;
				}
				if (statuses[i] !== "pending") continue;
				const after = jobs[i]!.after;
				if (after == null) {
					statuses[i] = "running";
					return i;
				}
				const parentIndex = indexByName.get(after)!;
				if (statuses[parentIndex] === "done" && results[parentIndex]!.exitCode === 0) {
					statuses[i] = "running";
					return i;
				}
			}
			if (!hasRunning) return null;
			await new Promise<void>(resolve => {
				waiters.push(resolve);
			});
		}
	}

	async function worker(): Promise<void> {
		while (true) {
			const index = await takeNextJob();
			if (index == null) return;
			const job = jobs[index]!;
			const startedAt = performance.now();
			try {
				const child = spawn(job.command, { cwd: job.cwd, stdout: "pipe", stderr: "pipe" });
				const [exitCode, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				results[index] = {
					...job,
					exitCode,
					output: [stdout, stderr].filter(Boolean).join("\n").trimEnd(),
					seconds: (performance.now() - startedAt) / 1000,
				};
			} catch (error) {
				// Process creation itself failed: record it like any other
				// failure so the remaining workers finish and the summary
				// still prints instead of Promise.all rejecting outright.
				results[index] = {
					...job,
					exitCode: -1,
					output: `failed to start: ${error instanceof Error ? error.message : String(error)}`,
					seconds: (performance.now() - startedAt) / 1000,
				};
			} finally {
				statuses[index] = "done";
				notify();
			}
		}
	}

	await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, () => worker()));

	const completed = results.filter((result): result is CheckResult => result != null);
	const failures = completed.filter(result => result.exitCode !== 0);
	const skipped = jobs.filter((_, index) => statuses[index] === "skipped");
	for (const result of completed) {
		if (result.exitCode === 0) {
			emit(`✓ ${result.name} (${result.seconds.toFixed(1)}s)`);
			// Passing checks can still print warnings; keep them in the log.
			if (result.output) emit(result.output);
		}
	}
	for (const failure of failures) {
		emit(`\n✗ ${failure.name} (exit ${failure.exitCode})`);
		emit(`$ (cd ${shellQuote(failure.cwd)} && ${failure.command.map(shellQuote).join(" ")})`);
		if (failure.output) emit(failure.output);
	}
	if (skipped.length > 0) {
		emit(`\n⊘ Skipped ${skipped.length} dependent checks after prerequisite failure:`);
		for (const job of skipped) emit(`  - ${job.name} (after ${job.after})`);
	}
	const skippedSummary = skipped.length > 0 ? `; ${skipped.length} skipped` : "";
	emit(
		`\n${completed.length - failures.length}/${completed.length} checks passed; ${failures.length} failed${skippedSummary}; concurrency limit ${width}.`,
	);
	return failures.length === 0 && skipped.length === 0 ? 0 : 1;
}

if (import.meta.main) {
	process.exitCode = await runCheckJobs(await collectCheckJobs());
}
