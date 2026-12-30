#!/usr/bin/env bun

import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";

const repoRoot = path.join(import.meta.dir, "..");
const defaultConcurrency = Math.max(1, Math.min(os.availableParallelism(), 4));

interface PackageManifest {
	name?: string;
	scripts?: Record<string, string>;
}

export interface CheckJob {
	name: string;
	command: string[];
	cwd: string;
}

export interface CheckPlan {
	toolChecks: CheckJob[];
	genPrompts?: CheckJob;
	typeChecks: CheckJob[];
}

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

async function readOptionalManifest(filePath: string): Promise<PackageManifest | undefined> {
	try {
		const manifest: PackageManifest = await Bun.file(filePath).json();
		return manifest;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

export async function collectCheckJobs(root = repoRoot): Promise<CheckPlan> {
	const toolChecks: CheckJob[] = [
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
	const rootPackageJson = await readOptionalManifest(path.join(root, "package.json"));
	const genPrompts: CheckJob | undefined =
		rootPackageJson?.scripts?.["gen:prompts"] != null
			? {
					name: "prompt declarations (gen:prompts)",
					command: ["bun", "run", "gen:prompts"],
					cwd: root,
				}
			: undefined;

	const packageFiles = await Array.fromAsync(new Bun.Glob("packages/*/package.json").scan({ cwd: root }));
	packageFiles.sort();

	const typeChecks: CheckJob[] = [];
	for (const packageFile of packageFiles) {
		const packageRoot = path.dirname(path.join(root, packageFile));
		const packageJson: PackageManifest = await Bun.file(path.join(root, packageFile)).json();
		if (packageJson.scripts?.["check:types"] == null) continue;
		typeChecks.push({
			name: `${packageJson.name ?? packageFile} check:types`,
			command: ["bun", "run", "check:types"],
			cwd: packageRoot,
		});
	}

	return { toolChecks, ...(genPrompts ? { genPrompts } : {}), typeChecks };
}

export async function runCheckJobs(
	plan: CheckPlan,
	options: {
		concurrency?: number;
		emit?: (line: string) => void;
		spawn?: CheckSpawn;
	} = {},
): Promise<number> {
	const width = options.concurrency ?? defaultConcurrency;
	if (!Number.isInteger(width) || width < 1) throw new Error(`Invalid check concurrency: ${width}`);
	const emit = options.emit ?? (line => process.stdout.write(`${line}\n`));
	const spawn = options.spawn ?? Bun.spawn;

	const genPromptsJob = plan.genPrompts;
	const queue: CheckJob[] = genPromptsJob
		? [genPromptsJob, ...plan.toolChecks]
		: [...plan.toolChecks, ...plan.typeChecks];
	let genPromptsPending = genPromptsJob != null;
	const genPromptsGate = Promise.withResolvers<void>();
	const results: CheckResult[] = [];
	let skipped: CheckJob[] = [];

	async function worker(): Promise<void> {
		while (true) {
			const job = queue.shift();
			if (job == null) {
				if (!genPromptsPending) return;
				await genPromptsGate.promise;
				continue;
			}
			const startedAt = performance.now();
			let result: CheckResult;
			try {
				const child = spawn(job.command, { cwd: job.cwd, stdout: "pipe", stderr: "pipe" });
				const [exitCode, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				result = {
					...job,
					exitCode,
					output: [stdout, stderr].filter(Boolean).join("\n").trimEnd(),
					seconds: (performance.now() - startedAt) / 1000,
				};
			} catch (error) {
				// Process creation itself failed: record it like any other
				// failure so the remaining workers finish and the summary
				// still prints instead of Promise.all rejecting outright.
				result = {
					...job,
					exitCode: -1,
					output: `failed to start: ${error instanceof Error ? error.message : String(error)}`,
					seconds: (performance.now() - startedAt) / 1000,
				};
			}
			results.push(result);
			if (result.exitCode === 0) {
				emit(`✓ ${result.name} (${result.seconds.toFixed(1)}s)`);
				// Passing checks can still print warnings; keep them in the log.
				if (result.output) emit(result.output);
			} else {
				emit(`✗ ${result.name} (${result.seconds.toFixed(1)}s, exit ${result.exitCode})`);
			}
			if (job === genPromptsJob) {
				if (result.exitCode === 0) {
					queue.push(...plan.typeChecks);
				} else {
					skipped = [...plan.typeChecks];
				}
				genPromptsPending = false;
				genPromptsGate.resolve();
			}
		}
	}

	const totalJobs = plan.toolChecks.length + (genPromptsJob ? 1 : 0) + plan.typeChecks.length;
	if (totalJobs === 0) {
		emit(`\n0/0 checks passed; 0 failed; concurrency limit ${width}.`);
		return 0;
	}
	await Promise.all(Array.from({ length: Math.min(width, totalJobs) }, () => worker()));

	const failures = results.filter(result => result.exitCode !== 0);
	for (const failure of failures) {
		emit(`\n✗ ${failure.name} (exit ${failure.exitCode})`);
		emit(`$ (cd ${shellQuote(failure.cwd)} && ${failure.command.map(shellQuote).join(" ")})`);
		if (failure.output) emit(failure.output);
	}
	if (skipped.length > 0) {
		emit(`\n⊘ Skipped ${skipped.length} dependent checks after ${genPromptsJob!.name} failed:`);
		for (const job of skipped) emit(`  - ${job.name}`);
	}
	const skippedSummary = skipped.length > 0 ? `; ${skipped.length} skipped` : "";
	emit(
		`\n${results.length - failures.length}/${results.length} checks passed; ${failures.length} failed${skippedSummary}; concurrency limit ${width}.`,
	);
	return failures.length === 0 && skipped.length === 0 ? 0 : 1;
}

if (import.meta.main) {
	process.exitCode = await runCheckJobs(await collectCheckJobs());
}
