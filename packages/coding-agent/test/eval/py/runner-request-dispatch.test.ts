import { describe, expect, it } from "bun:test";
import { type PyRunner, pythonPath, type RunnerFrame, spawnRunner, stdoutOf } from "../../helpers/codingagen-18";

// The Windows native-import regression below needs a real native extension to trigger the
// loader-lock deadlock (#7985, numpy#24290); probe once so it skips on machines without numpy.
const numpyAvailable = (() => {
	try {
		return (
			Bun.spawnSync([pythonPath, "-c", "import numpy"], { stdio: ["ignore", "ignore", "ignore"] }).exitCode === 0
		);
	} catch {
		return false;
	}
})();
const posix = process.platform !== "win32";

/** Done frames of `ids`, in the order the runner settles them. */
async function doneOrder(runner: PyRunner, ids: string[]): Promise<RunnerFrame[]> {
	const dones = new Map<string, RunnerFrame>();
	while (dones.size < ids.length) {
		const frame = await runner.nextFrame();
		if (frame.type === "done" && frame.id && ids.includes(frame.id) && !dones.has(frame.id))
			dones.set(frame.id, frame);
	}
	return [...dones.values()];
}

// Auto-backgrounded cells, user Python shortcuts, and kernel-defined tool calls from subagents can all
// be in flight on one kernel at once. On POSIX the runner keeps dispatching siblings while a cell is
// parked on a top-level await; Windows (_serve_windows) settles them serially so no thread sits in a
// blocking stdin read while a cell runs (the numpy#24290 deadlock).
describe("Python runner request dispatch", () => {
	it("interleaves a fast request past a slow one on POSIX, and settles them serially on Windows", async () => {
		await using runner = spawnRunner();
		runner.send({ id: "slow", code: "import asyncio\nawait asyncio.sleep(0.5)\nprint('slow-done')" });
		runner.send({ id: "fast", code: "print('fast-done')" });
		const dones = await doneOrder(runner, ["slow", "fast"]);
		expect(dones.map(frame => frame.id)).toEqual(posix ? ["fast", "slow"] : ["slow", "fast"]);
		expect(dones.every(frame => frame.status === "ok")).toBe(true);
	}, 15_000);

	it("drops a stray await on a sync prelude helper only while its name binds the helper", async () => {
		await using runner = spawnRunner();
		const status = async (id: string, code: string) => (await runner.cell(id, code)).at(-1)?.status;
		expect(
			await status("setup", "def sh(command):\n    return command.upper()\n__omp_register_sync_helpers(sh)"),
		).toBe("ok");
		// JS-style `await sh(...)` used to raise "'str' object can't be awaited".
		expect(await status("awaited", 'assert await sh("ok") == "OK"')).toBe("ok");
		// Rebinding in the same cell keeps the `await`: the run-time binding is async, and stays so in later cells.
		expect(
			await status("same-cell", 'async def sh(command):\n    return command\nassert await sh("ok") == "ok"'),
		).toBe("ok");
		expect(await status("later-cell", 'assert await sh("ok") == "ok"')).toBe("ok");
	});

	it.skipIf(posix || !numpyAvailable)(
		"completes a native-extension import instead of deadlocking",
		async () => {
			// Regression for #7985: a pure-`print` cell settles under the broken reader too, so this imports a
			// native extension. A hung subprocess cannot be driven by fake timers; the real deadline turns the
			// deadlock into a failure.
			await using runner = spawnRunner();
			runner.send({ id: "np", code: "import numpy as np\nprint(np.__version__)" });
			const [done] = await Promise.race([
				doneOrder(runner, ["np"]),
				Bun.sleep(25_000).then(() => {
					throw new Error("native import hung: runner blocked on a concurrent stdin read");
				}),
			]);
			expect(done.type).toBe("done");
		},
		30_000,
	);

	it.skipIf(!posix)("interrupts a cell whose interrupt request arrives before its task starts", async () => {
		await using runner = spawnRunner();
		const setupCode = [
			"import threading",
			"from types import SimpleNamespace",
			"seed = 41",
			"gate = threading.Event()",
			"__omp_tools__ = {'release': SimpleNamespace(fn=lambda: gate.set())}",
		].join("\n");
		expect((await runner.cell("setup", setupCode)).at(-1)?.status).toBe("ok");

		runner.send({ id: "hold", code: "print('holding', flush=True)\ngate.wait()" });
		while (true) {
			const frame = await runner.nextFrame();
			if (frame.type === "stdout" && frame.id === "hold" && frame.data?.includes("holding")) break;
		}
		// A late interrupt for an already-settled cell must be ignored, not stick in `_STATE.interrupt_ids`.
		runner.send({ id: "setup", type: "interrupt" });
		// While `hold` occupies the main thread, `aborted` and `setup-err` stay queued without a running task;
		// the reader thread's interrupts settle them there, before the loop can dispatch either one. The setup
		// they would have done (a NUL byte makes `os.chdir` raise ValueError) must not run.
		runner.send({ id: "aborted", code: "seed = 0" });
		runner.send({ id: "aborted", type: "interrupt" });
		runner.send({ id: "setup-err", code: "seed = 0", cwd: "/tmp/omp\u0000setup-err" });
		runner.send({ id: "setup-err", type: "interrupt" });
		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });

		const ids = ["hold", "aborted", "setup-err", "release"];
		const errors: RunnerFrame[] = [];
		const dones = new Map<string, RunnerFrame>();
		while (dones.size < ids.length) {
			const frame = await runner.nextFrame();
			if (frame.type === "error" && frame.id === "aborted") errors.push(frame);
			if (frame.type === "done" && frame.id && ids.includes(frame.id)) dones.set(frame.id, frame);
		}
		expect(dones.get("hold")).toMatchObject({ status: "ok", cancelled: false });
		expect(errors).toEqual([
			expect.objectContaining({
				type: "error",
				id: "aborted",
				ename: "KeyboardInterrupt",
				evalue: "Execution interrupted",
			}),
		]);
		expect(dones.get("aborted")).toMatchObject({ status: "error", cancelled: true });
		expect(dones.get("setup-err")).toMatchObject({ status: "error", cancelled: true });

		// Neither id may linger in `_STATE.interrupt_ids`: reusing them runs normally.
		expect((await runner.cell("setup", "seed += 1")).at(-1)).toMatchObject({ status: "ok", cancelled: false });
		expect((await runner.cell("setup-err", "seed += 2")).at(-1)).toMatchObject({ status: "ok", cancelled: false });
		expect((await runner.cell("verify", "assert seed == 44")).at(-1)?.status).toBe("ok");
	});

	it.skipIf(!posix)("settles a queued cell on interrupt while a sibling holds the main thread", async () => {
		await using runner = spawnRunner();
		const setupCode = [
			"import threading",
			"from types import SimpleNamespace",
			"kept = 1",
			"gate = threading.Event()",
			"__omp_tools__ = {'release': SimpleNamespace(fn=lambda: gate.set())}",
		].join("\n");
		expect((await runner.cell("setup", setupCode)).at(-1)?.status).toBe("ok");

		// `block` holds the main thread in synchronous code, so the runner's event loop cannot dispatch.
		runner.send({ id: "block", code: "print('blocking', flush=True)\ngate.wait()\nkept = 2" });
		while (true) {
			const frame = await runner.nextFrame();
			if (frame.type === "stdout" && frame.id === "block" && frame.data?.includes("blocking")) break;
		}
		runner.send({ id: "queued", code: "kept = 99\nprint('ran-queued')" });
		runner.send({ id: "queued", type: "interrupt" });
		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });

		// The release settles `block`; a queued cell must settle before that, not when the freed loop finally
		// dispatches it. Hosts escalate an unanswered interrupt to a shutdown that loses the kernel's state.
		const settled: string[] = [];
		const dones = new Map<string, RunnerFrame>();
		while (!(dones.has("block") && dones.has("release"))) {
			const frame = await runner.nextFrame();
			if (frame.type === "done" && frame.id) {
				dones.set(frame.id, frame);
				settled.push(frame.id);
			}
		}
		expect(dones.has("queued")).toBe(true);
		expect(settled.indexOf("queued")).toBeLessThan(settled.indexOf("release"));
		expect(dones.get("queued")).toMatchObject({ status: "error", cancelled: true });
		expect(dones.get("block")).toMatchObject({ status: "ok", cancelled: false });

		// The kernel survived, kept the sibling's state, and never ran the cancelled cell.
		expect((await runner.cell("verify", "assert kept == 2")).at(-1)?.status).toBe("ok");
	});

	it.skipIf(!posix)("does not run a cancelled retry that reuses the queued cell's id", async () => {
		await using runner = spawnRunner();
		const setupCode = [
			"import threading",
			"from types import SimpleNamespace",
			"kept = 1",
			"gate = threading.Event()",
			"__omp_tools__ = {'release': SimpleNamespace(fn=lambda: gate.set())}",
		].join("\n");
		expect((await runner.cell("setup", setupCode)).at(-1)?.status).toBe("ok");

		// `block` holds the main thread, so both attempts stay queued until it returns.
		runner.send({ id: "block", code: "print('blocking', flush=True)\ngate.wait()\nkept = 2" });
		while (true) {
			const frame = await runner.nextFrame();
			if (frame.type === "stdout" && frame.id === "block" && frame.data?.includes("blocking")) break;
		}
		// Cancel id "b", then cancel a retry that reuses "b", both while `block` is stuck. One shared mark
		// would be used up by the first skip, and the retry would assign `kept = 99` once the loop runs.
		runner.send({ id: "b", code: "kept = 0" });
		runner.send({ id: "b", type: "interrupt" });
		runner.send({ id: "b", code: "kept = 99" });
		runner.send({ id: "b", type: "interrupt" });
		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });

		const cancelled: RunnerFrame[] = [];
		let blockDone: RunnerFrame | undefined;
		while (!blockDone) {
			const frame = await runner.nextFrame();
			if (frame.type === "done" && frame.id === "b") cancelled.push(frame);
			if (frame.type === "done" && frame.id === "block") blockDone = frame;
		}
		expect(cancelled).toHaveLength(2);
		expect(cancelled.every(frame => frame.status === "error" && frame.cancelled === true)).toBe(true);
		expect(blockDone).toMatchObject({ status: "ok", cancelled: false });
		// Neither cancelled attempt ran, so the blocked cell's assignment is what remains.
		expect((await runner.cell("verify", "assert kept == 2")).at(-1)?.status).toBe("ok");
	});

	it("runs a cell whose session cwd no longer exists, with a warning", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell("gone", "print('ran')", { cwd: "/nonexistent/omp-missing-cwd" });
		expect(frames.find(frame => frame.type === "stderr")?.data).toContain(
			"session cwd /nonexistent/omp-missing-cwd is unavailable",
		);
		expect(stdoutOf(frames)).toContain("ran");
		expect(frames.at(-1)).toMatchObject({ type: "done", status: "ok" });
	});

	it("preserves source code in linecache for inspect.getsource across consecutive cells", async () => {
		await using runner = spawnRunner();
		const def = await runner.cell("def-cell", "def sample_worker(val):\n    # Return scaled\n    return val * 42\n");
		expect(def.at(-1)?.status).toBe("ok");
		const frames = await runner.cell(
			"inspect-cell",
			"import inspect\nsource = inspect.getsource(sample_worker)\nprint('INSPECT_OUTPUT:', repr(source))",
		);
		expect(frames.at(-1)?.status).toBe("ok");
		const stdout = stdoutOf(frames);
		for (const part of ["INSPECT_OUTPUT:", "def sample_worker(val):", "return val * 42"])
			expect(stdout).toContain(part);
	});
});
