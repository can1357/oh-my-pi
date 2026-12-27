import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { pythonPath } from "../../helpers/codingagen-18";

const runnerPath = path.resolve(import.meta.dir, "../../../src/eval/py/runner.py");

// The runner executes user cells in-process, so a cell can replace `time.sleep` with a no-op.
// The parent watchdog must keep its 10 s poll interval anyway; otherwise it busy-polls and
// pins a CPU core for as long as the kernel lives.
const probe = `
import importlib.util, os, threading, time

spec = importlib.util.spec_from_file_location("omp_runner", ${JSON.stringify(runnerPath)})
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

calls = 0
real_getppid = os.getppid

def counting_getppid():
    global calls
    calls += 1
    return real_getppid()

os.getppid = counting_getppid
time.sleep = lambda seconds: None  # what a user cell can do to the shared module

runner._start_parent_watchdog()
threading.Event().wait(0.5)
# Importing the runner repoints fd 1 at its capture pipe; its frame channel is the real stdout.
runner._RAW_STDOUT.write(f"{calls}\\n")
runner._RAW_STDOUT.flush()
`;

describe.skipIf(process.platform === "win32")("Python runner parent watchdog", () => {
	it("keeps its poll interval when a cell turns time.sleep into a no-op", async () => {
		const proc = Bun.spawn([pythonPath, "-c", probe], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
		expect(stdout.trim()).toMatch(/^\d+$/);
		// One startup read plus at most the first poll; a busy loop makes this hundreds of thousands.
		expect(Number(stdout.trim())).toBeLessThanOrEqual(3);
	}, 15_000);
});
