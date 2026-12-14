import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { shellStep, traceCommands } from "@oh-my-pi/pi-coding-agent/tools/shell-commands";
import { persistedShellTrace } from "@oh-my-pi/pi-coding-agent/tools/shell-viz";
import type { ShellTrace } from "@oh-my-pi/pi-wire";

describe("traceCommands", () => {
	let dir: string;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shell-commands-"));
		fs.writeFileSync(path.join(dir, "a.txt"), "one foo\ntwo foo\nthree foo\n");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: dir });
	});

	afterEach(() => {
		resetSettingsForTest();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("leaves a quick loop with cd and ls as a plain Bash span", async () => {
		const result = await executeBash("for ((i=0; i<100; i++)); do cd . && ls >/dev/null; done", {
			cwd: dir,
			timeout: 10_000,
			onTrace: () => {},
		});
		expect(result.exitCode).toBe(0);
		expect(traceCommands(persistedShellTrace(result.trace!)!, 0)).toEqual([]);
	});

	it("follows the executing step past a long Unicode command and retains the final step", () => {
		const prefix = `echo '${"λ".repeat(150)}'; `;
		const step = "just tern-shots";
		const trace: ShellTrace = {
			v: 1,
			seq: 3,
			t_ns: 10,
			script: prefix + step,
			units: [
				{
					at: 0,
					line: 1,
					nodes: [{ k: "simple", state: "ok", lo: 0, hi: Buffer.byteLength(prefix) - 2, end_seq: 2 }],
				},
				{
					at: Buffer.byteLength(prefix),
					line: 1,
					nodes: [{ k: "simple", state: "running", lo: 0, hi: step.length, live: 1, at: 10 }],
				},
			],
		};
		expect(shellStep(trace)).toBe(step);
		trace.units[1]!.nodes[0]!.live = 0;
		expect(shellStep(trace)).toBeUndefined();
		trace.units[1]!.nodes[0]!.end_seq = 4;
		trace.status = 0;
		expect(shellStep(trace)).toBe(step);
	});

	it("highlights one slow iteration, never the loop's cumulative runtime", () => {
		const second = 1e9;
		const trace: ShellTrace = {
			v: 1,
			seq: 500,
			status: 0,
			t_ns: 20 * second,
			script: "ls",
			units: [
				{
					at: 0,
					line: 1,
					nodes: [
						{
							k: "simple",
							lo: 0,
							hi: 2,
							state: "ok",
							res: "native",
							at: 19 * second,
							ns: 10 * second,
							runs: 100,
						},
					],
				},
			],
			history: [{ seq: 500, kind: "CmdEnd", u: 0, n: 0, t_ns: 20 * second, dur_ns: second, status: 0 }],
		};
		expect(traceCommands(trace, 0)).toEqual([]);
		trace.history!.unshift({ seq: 250, kind: "CmdEnd", u: 0, n: 0, t_ns: 9 * second, dur_ns: 5 * second, status: 0 });
		expect(traceCommands(trace, 0)).toEqual([{ t0: 4000, t1: 9000, state: "ok", label: "ls" }]);
	});
});
