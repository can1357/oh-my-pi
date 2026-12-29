import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { WorkerNameReport } from "./fixtures/process-name-worker-probe";

/**
 * Contract (issue #6815): `setProcessName` must make the kernel-visible process
 * name (`/proc/self/comm`) match the requested name on Linux — not leave it as
 * `bun` the way a bare `process.title` assignment does under Bun.
 *
 * Runs in a subprocess so the test suite's own `comm` is never mutated.
 */

const MODULE = path.resolve(import.meta.dir, "../src/process-name.ts");
const WORKER_PROBE = path.resolve(import.meta.dir, "fixtures/process-name-worker-probe.ts");

interface ProcessNames {
	comm: string;
	title: string;
}

async function runProbe<T extends ProcessNames>(args: string[], timeoutMs = 3_000): Promise<T> {
	const child = Bun.spawn([process.execPath, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: timeoutMs,
		killSignal: "SIGKILL",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (child.signalCode === "SIGKILL") throw new Error(`The process-name probe timed out after ${timeoutMs} ms`);
	if (exitCode !== 0) throw new Error(stderr);
	return JSON.parse(stdout) as T;
}

async function procfsSkipReason(): Promise<string | undefined> {
	if (process.platform !== "linux") return "requires Linux";
	for (const file of ["/proc/self/comm", "/proc/thread-self/comm"]) {
		try {
			await Bun.file(file).text();
		} catch {
			return `cannot read ${file}`;
		}
	}
}

const skipReason = await procfsSkipReason();
const suiteSuffix = skipReason ? ` (${skipReason})` : "";

describe.skipIf(Boolean(skipReason))(`setProcessName${suiteSuffix}`, () => {
	it("sets /proc/self/comm on Linux", async () => {
		const probe = [
			`import { setProcessName } from ${JSON.stringify(MODULE)};`,
			`import * as fs from "node:fs";`,
			`setProcessName("omp-probe");`,
			`const comm = fs.readFileSync("/proc/self/comm", "utf8").trim();`,
			`process.stdout.write(JSON.stringify({ comm, title: process.title }));`,
		].join("\n");

		const report = await runProbe(["-e", probe]);
		// TASK_COMM_LEN caps comm at 15 chars; "omp-probe" fits whole.
		expect(report.comm).toBe("omp-probe");
		expect(report.title).toBe("omp-probe");
	});
});

describe.skipIf(Boolean(skipReason))(`setDefaultProcessName${suiteSuffix}`, () => {
	function namesAfter(calls: string): Promise<ProcessNames> {
		const probe = [
			`import { setDefaultProcessName, setProcessName } from ${JSON.stringify(MODULE)};`,
			`import * as fs from "node:fs";`,
			calls,
			`const comm = fs.readFileSync("/proc/self/comm", "utf8").trimEnd();`,
			`process.stdout.write(JSON.stringify({ comm, title: process.title }));`,
		].join("\n");
		return runProbe(["-e", probe]);
	}

	it("names a process that has not named itself", async () => {
		expect(await namesAfter(`setDefaultProcessName("omp-default");`)).toEqual({
			comm: "omp-default",
			title: "omp-default",
		});
	});

	it("keeps an explicit name when the default comes later", async () => {
		expect(await namesAfter(`setProcessName("omp daemon"); setDefaultProcessName("omp");`)).toEqual({
			comm: "omp daemon",
			title: "omp daemon",
		});
	});

	it("gives way to an explicit name that comes later", async () => {
		expect(await namesAfter(`setDefaultProcessName("omp"); setProcessName("omp daemon");`)).toEqual({
			comm: "omp daemon",
			title: "omp daemon",
		});
	});

	it("names the worker thread and preserves the host's name", async () => {
		expect(await runProbe<WorkerNameReport>([WORKER_PROBE], 12_000)).toEqual({
			comm: "omp daemon",
			title: "omp daemon",
			thread: "omp worker",
		});
	}, 15_000);
});
