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

function readBridgeName(raw: unknown): string | undefined {
	return typeof raw === "object" && raw !== null && "name" in raw && typeof raw.name === "string"
		? raw.name
		: undefined;
}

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
		// While `hold` occupies the main thread, `aborted` and `setup-err` stay queued without a running task
		// when the reader thread processes their interrupts and then `release`.
		runner.send({ id: "aborted", code: "seed = 0" });
		runner.send({ id: "aborted", type: "interrupt" });
		// A NUL byte makes `os.chdir` raise ValueError: a setup error (a missing cwd only warns).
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
		expect(dones.get("setup-err")).toMatchObject({ status: "error", cancelled: false });

		// Neither id may linger in `_STATE.interrupt_ids`: reusing them runs normally.
		expect((await runner.cell("setup", "seed += 1")).at(-1)).toMatchObject({ status: "ok", cancelled: false });
		expect((await runner.cell("setup-err", "seed += 2")).at(-1)).toMatchObject({ status: "ok", cancelled: false });
		expect((await runner.cell("verify", "assert seed == 44")).at(-1)?.status).toBe("ok");
	});

	it.skipIf(!posix)(
		"runs a sibling cell while wait() is parked on the bridge",
		async () => {
			// The fetch handler reads these at call time, so each scenario can install a fresh pair.
			const gate = {
				entered: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: async request => {
					const name = readBridgeName(await request.json());
					if (name === "__completion__") return Response.json({ ok: true, value: { id: "c1" } });
					if (name === "__wait__") {
						gate.entered.resolve();
						await gate.release.promise;
						return Response.json({ ok: true, value: { items: [{ status: "completed", text: "done" }] } });
					}
					return Response.json({ ok: false, error: `unexpected ${name ?? "call"}` });
				},
			});
			try {
				await using runner = spawnRunner();
				const env = {
					PI_TOOL_BRIDGE_URL: server.url.toString(),
					PI_TOOL_BRIDGE_TOKEN: "test-token",
					PI_TOOL_BRIDGE_SESSION: "test-session",
				};
				const prelude = await Bun.file(new URL("../../../src/eval/py/prelude.py", import.meta.url)).text();
				expect((await runner.cell("prelude", prelude, { env })).at(-1)).toMatchObject({ status: "ok" });
				expect(
					(
						await runner.cell(
							"probe-setup",
							[
								"import threading",
								"from types import SimpleNamespace",
								"state = 1",
								"sibling_ran = threading.Event()",
								"def _probe():",
								"    # Bound only: a yielding wait sets the event at once; a blocking one never does.",
								"    return sibling_ran.wait(2)",
								"__omp_tools__ = {'probe': SimpleNamespace(fn=_probe)}",
							].join("\n"),
						)
					).at(-1),
				).toMatchObject({ status: "ok" });

				// Both forms must leave the loop. `await wait(...)` used to be rewritten into the blocking call.
				for (const call of ["await wait(handle)", "wait(handle)"]) {
					gate.entered = Promise.withResolvers<void>();
					gate.release = Promise.withResolvers<void>();
					const id = call.startsWith("await") ? "awaited" : "bare";
					runner.send({
						id,
						code: ["sibling_ran.clear()", 'handle = completion("x")', `print(${call}, flush=True)`].join("\n"),
					});
					await gate.entered.promise;
					runner.send({ id: `${id}-sibling`, code: "sibling_ran.set()\nprint('sibling', state, flush=True)" });
					runner.send({ id: `${id}-probe`, type: "tool", op: "call", name: "probe", args: {} });

					const wanted = new Set([id, `${id}-sibling`, `${id}-probe`]);
					const dones = new Map<string, RunnerFrame>();
					const errors: RunnerFrame[] = [];
					let probeValue: unknown;
					let siblingOut = "";
					let waitOut = "";
					while (dones.size < wanted.size) {
						const frame = await runner.nextFrame();
						if (frame.type === "error" && frame.id && wanted.has(frame.id)) errors.push(frame);
						if (frame.type === "reply" && frame.id === `${id}-probe`) probeValue = frame.value;
						if (frame.type === "stdout" && frame.id === `${id}-sibling`) siblingOut += frame.data ?? "";
						if (frame.type === "stdout" && frame.id === id) waitOut += frame.data ?? "";
						if (frame.type === "done" && frame.id && wanted.has(frame.id) && !dones.has(frame.id))
							dones.set(frame.id, frame);
						if (frame.type === "done" && frame.id === `${id}-probe`) gate.release.resolve();
					}
					expect(errors).toEqual([]);
					// True only if the sibling ran while the bridge call was still in flight.
					expect(probeValue).toEqual({ ok: true, value: true });
					expect(siblingOut).toContain("sibling 1");
					expect(waitOut).toContain("['done']");
					expect(dones.get(id)).toMatchObject({ status: "ok", cancelled: false });
				}
			} finally {
				gate.release.resolve();
				server.stop(true);
			}
		},
		20_000,
	);

	it("preserves nested genuine awaits when the prelude is loaded", async () => {
		await using runner = spawnRunner();
		const prelude = await Bun.file(new URL("../../../src/eval/py/prelude.py", import.meta.url)).text();
		expect((await runner.cell("prelude", prelude)).at(-1)).toMatchObject({ status: "ok" });
		const frames = await runner.cell(
			"nested-await",
			[
				"async def inner():",
				"    return 42",
				"async def outer():",
				"    return inner()",
				"result = await (await outer())",
				"assert result == 42, f'got {result!r}'",
			].join("\n"),
		);
		expect(frames.filter(frame => frame.type === "error")).toEqual([]);
		expect(frames.at(-1)?.status).toBe("ok");
	});

	it("keeps a rebound wait() on the caller thread with normal call semantics", async () => {
		await using runner = spawnRunner();
		const prelude = await Bun.file(new URL("../../../src/eval/py/prelude.py", import.meta.url)).text();
		expect((await runner.cell("prelude", prelude)).at(-1)).toMatchObject({ status: "ok" });
		const defined = await runner.cell(
			"define-saved",
			[
				"import asyncio",
				"import inspect",
				"loop = asyncio.get_running_loop()",
				"async def saved():",
				"    return wait([])",
				"async def saved_await():",
				"    return await wait([])",
			].join("\n"),
		);
		expect(defined.filter(frame => frame.type === "error")).toEqual([]);
		expect(defined.at(-1)?.status).toBe("ok");
		const reboundSync = await runner.cell(
			"rebind-sync",
			[
				"def wait(handles):",
				"    assert asyncio.get_running_loop() is loop",
				"    return ('sync', list(handles))",
				"assert await saved() == ('sync', [])",
				"try:",
				"    await saved_await()",
				"except TypeError:",
				"    pass",
				"else:",
				"    raise AssertionError('expected TypeError awaiting sync wait')",
			].join("\n"),
		);
		expect(reboundSync.filter(frame => frame.type === "error")).toEqual([]);
		expect(reboundSync.at(-1)?.status).toBe("ok");
		const reboundAsync = await runner.cell(
			"rebind-async",
			[
				"async def wait(handles):",
				"    return ('async', list(handles))",
				"coro = await saved()",
				"assert inspect.iscoroutine(coro), f'got {coro!r}'",
				"assert await coro == ('async', [])",
				"assert await saved_await() == ('async', [])",
			].join("\n"),
		);
		expect(reboundAsync.filter(frame => frame.type === "error")).toEqual([]);
		expect(reboundAsync.at(-1)?.status).toBe("ok");
	});

	it("evaluates wait() handle generators on the caller thread", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const name = readBridgeName(await request.json());
				if (name === "__completion__") return Response.json({ ok: true, value: { id: "c1" } });
				if (name === "__wait__")
					return Response.json({ ok: true, value: { items: [{ status: "completed", text: "from-gen" }] } });
				return Response.json({ ok: false, error: `unexpected ${name ?? "call"}` });
			},
		});
		try {
			await using runner = spawnRunner();
			const env = {
				PI_TOOL_BRIDGE_URL: server.url.toString(),
				PI_TOOL_BRIDGE_TOKEN: "test-token",
				PI_TOOL_BRIDGE_SESSION: "test-session",
			};
			const prelude = await Bun.file(new URL("../../../src/eval/py/prelude.py", import.meta.url)).text();
			expect((await runner.cell("prelude", prelude, { env })).at(-1)).toMatchObject({ status: "ok" });
			const frames = await runner.cell(
				"gen-wait",
				[
					"import asyncio",
					"loop = asyncio.get_running_loop()",
					"def handles():",
					"    assert asyncio.get_running_loop() is loop",
					'    yield completion("x")',
					"assert wait(handles()) == ['from-gen']",
					"assert await wait(handles()) == ['from-gen']",
				].join("\n"),
			);
			expect(frames.filter(frame => frame.type === "error")).toEqual([]);
			expect(frames.at(-1)?.status).toBe("ok");
		} finally {
			server.stop(true);
		}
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
