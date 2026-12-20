import { describe, expect, it } from "bun:test";
import * as path from "node:path";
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

function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return Promise.race([
		promise,
		Bun.sleep(ms).then(() => {
			throw new Error(message);
		}),
	]);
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
		const cancelledCwd = import.meta.dir;
		const setupCode = [
			"import os, sys, threading",
			"from types import SimpleNamespace",
			"orig_cwd = os.getcwd()",
			"os.environ['PI_SESSION_FILE'] = '/tmp/omp-orig-session.jsonl'",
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
		runner.send({
			id: "queued",
			code: "kept = 99\nprint('ran-queued')",
			cwd: cancelledCwd,
			env: { PI_SESSION_FILE: "/tmp/omp-cancelled-queued.jsonl" },
		});
		runner.send({ id: "queued", type: "interrupt" });

		// Observe `queued`'s done frame before opening `gate`: the cell must settle while the main thread
		// is still blocked, without starting or applying its cwd/env to the retained kernel.
		const queuedFrames = await withDeadline(
			runner.framesOf("queued"),
			2_000,
			"queued cell did not settle while sibling held the main thread",
		);
		expect(queuedFrames.some(frame => frame.type === "started")).toBe(false);
		expect(queuedFrames.find(frame => frame.type === "error")).toMatchObject({
			ename: "KeyboardInterrupt",
			evalue: "Execution interrupted",
		});
		expect(queuedFrames.at(-1)).toMatchObject({ status: "error", cancelled: true });

		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });
		const dones = await doneOrder(runner, ["block", "release"]);
		expect(dones.find(frame => frame.id === "block")).toMatchObject({ status: "ok", cancelled: false });

		// The kernel survived, kept the sibling's state and runtime environment, and never ran `queued`.
		const verifyCode = [
			"assert kept == 2",
			"assert os.getcwd() == orig_cwd",
			`assert ${JSON.stringify(cancelledCwd)} not in sys.path`,
			"assert os.environ.get('PI_SESSION_FILE') == '/tmp/omp-orig-session.jsonl'",
		].join("\n");
		expect((await runner.cell("verify", verifyCode)).at(-1)?.status).toBe("ok");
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
		// Cancel id "b", then cancel a retry that reuses "b", observing each done frame while `block` is
		// still stuck. One shared mark would be consumed by the first skip and let the retry run.
		runner.send({ id: "b", code: "kept = 0" });
		runner.send({ id: "b", type: "interrupt" });
		const firstAttempt = await withDeadline(
			runner.framesOf("b"),
			2_000,
			"first queued attempt did not settle while sibling held the main thread",
		);
		runner.send({ id: "b", code: "kept = 99" });
		runner.send({ id: "b", type: "interrupt" });
		const secondAttempt = await withDeadline(
			runner.framesOf("b"),
			2_000,
			"retried queued attempt did not settle while sibling held the main thread",
		);
		expect(firstAttempt.at(-1)).toMatchObject({ status: "error", cancelled: true });
		expect(secondAttempt.at(-1)).toMatchObject({ status: "error", cancelled: true });

		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });
		const dones = await doneOrder(runner, ["block", "release"]);
		expect(dones.find(frame => frame.id === "block")).toMatchObject({ status: "ok", cancelled: false });
		// Neither cancelled attempt ran, so the blocked cell's assignment is what remains.
		expect((await runner.cell("verify", "assert kept == 2")).at(-1)?.status).toBe("ok");
	});

	it.skipIf(!posix)(
		"interrupts a cell blocked in runtime setup without settling early or leaking runtime changes",
		async () => {
			await using runner = spawnRunner();
			const blockedCwd = path.join(import.meta.dir, "omp-blocked-setup");
			const setupCode = [
				"import os, sys, threading",
				"orig_cwd = os.getcwd()",
				"os.environ['PI_SESSION_FILE'] = '/tmp/omp-orig-session.jsonl'",
				"hook_gate = threading.Event()",
				"hook_state = {'fired': False, 'interrupted': False, 'unwound': False}",
				"def hook(event, args):",
				"    if event == 'os.chdir' and not hook_state['fired'] and args and str(args[0]).endswith('omp-blocked-setup'):",
				"        hook_state['fired'] = True",
				"        print('in-setup', flush=True)",
				"        try:",
				"            hook_gate.wait(3)",
				"        except KeyboardInterrupt:",
				"            hook_state['interrupted'] = True",
				"            raise",
				"        finally:",
				"            hook_state['unwound'] = True",
				"sys.addaudithook(hook)",
			].join("\n");
			expect((await runner.cell("setup", setupCode)).at(-1)?.status).toBe("ok");

			runner.send({
				id: "blocked-setup",
				code: "ran = True",
				cwd: blockedCwd,
				env: { PI_SESSION_FILE: "/tmp/omp-cancelled-setup.jsonl" },
			});
			while (true) {
				const frame = await runner.nextFrame();
				if (frame.type === "stdout" && frame.id === "blocked-setup" && frame.data?.includes("in-setup")) break;
			}
			// Once setup has started on the main thread, cancelling must interrupt it via SIGINT rather than
			// reporting done from the reader thread while setup stays wedged and applies cwd/env afterwards.
			runner.interrupt("blocked-setup");
			const frames = await withDeadline(
				runner.framesOf("blocked-setup"),
				1_500,
				"dispatched setup did not unwind on interrupt",
			);
			expect(frames.at(-1)).toMatchObject({ status: "error", cancelled: true });

			const verifyCode = [
				"assert hook_state == {'fired': True, 'interrupted': True, 'unwound': True}",
				"assert 'ran' not in globals()",
				"assert os.getcwd() == orig_cwd",
				`assert ${JSON.stringify(blockedCwd)} not in sys.path`,
				"assert os.environ.get('PI_SESSION_FILE') == '/tmp/omp-orig-session.jsonl'",
			].join("\n");
			const verify = await withDeadline(
				runner.cell("verify", verifyCode),
				1_500,
				"kernel stayed wedged after interrupting runtime setup",
			);
			expect(verify.at(-1)?.status).toBe("ok");
		},
	);

	it.skipIf(!posix)("emits a single terminal response when cancellation overlaps a setup failure", async () => {
		await using runner = spawnRunner();
		const failingCwd = path.join(import.meta.dir, "omp-failing-setup");
		const setupCode = [
			"import sys, threading",
			"from types import SimpleNamespace",
			"gate = threading.Event()",
			"fired = False",
			"class SlowSetupError(RuntimeError):",
			"    def __str__(self):",
			"        if not gate.is_set():",
			"            print('formatting-setup-error', flush=True)",
			"            gate.wait(3)",
			"        return 'setup boom'",
			"def hook(event, args):",
			"    global fired",
			"    if event == 'os.chdir' and not fired and args and str(args[0]).endswith('omp-failing-setup'):",
			"        fired = True",
			"        raise SlowSetupError()",
			"sys.addaudithook(hook)",
			"__omp_tools__ = {'release': SimpleNamespace(fn=lambda: gate.set())}",
		].join("\n");
		expect((await runner.cell("setup", setupCode)).at(-1)?.status).toBe("ok");

		runner.send({ id: "setup-race", code: "ran = True", cwd: failingCwd });
		while (true) {
			const frame = await runner.nextFrame();
			if (frame.type === "stdout" && frame.id === "setup-race" && frame.data?.includes("formatting-setup-error"))
				break;
		}
		// The reader thread processes `interrupt` before `release`, while the setup-error handler is mid-emit.
		runner.interrupt("setup-race");
		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });
		runner.send({ id: "after", code: "ok = True" });

		const setupErrors: RunnerFrame[] = [];
		const setupDones: RunnerFrame[] = [];
		const settled = new Set<string>();
		while (!(settled.has("release") && settled.has("after"))) {
			const frame = await withDeadline(runner.nextFrame(), 2_000, "setup failure settlement stalled");
			if (frame.id === "setup-race" && frame.type === "error") setupErrors.push(frame);
			if (frame.id === "setup-race" && frame.type === "done") setupDones.push(frame);
			if (frame.type === "done" && frame.id) settled.add(frame.id);
		}
		expect(setupErrors).toEqual([
			expect.objectContaining({ type: "error", id: "setup-race", ename: "SlowSetupError", evalue: "setup boom" }),
		]);
		expect(setupDones).toEqual([
			expect.objectContaining({ type: "done", id: "setup-race", status: "error", cancelled: false }),
		]);
		// No stale interrupt mark may remain for the id after the overlapping cancel.
		expect((await runner.cell("setup-race", "assert ok is True and 'ran' not in globals()")).at(-1)).toMatchObject({
			status: "ok",
			cancelled: false,
		});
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
