import { describe, expect, it } from "bun:test";
import { type PyRunner, pythonPath, type RunnerFrame, spawnRunner, stdoutOf } from "../../helpers/codingagen-18";

const lines = (...source: string[]) => source.join("\n");

// From Python 3.14 the stdlib asyncio.run takes any awaitable, before only coroutines.
const runTakesAwaitables = (() => {
	try {
		return (
			Bun.spawnSync([pythonPath, "-c", "import sys; sys.exit(sys.version_info < (3, 14))"], {
				stdio: ["ignore", "ignore", "ignore"],
			}).exitCode === 0
		);
	} catch {
		return false;
	}
})();

/** Sends cell `id`, interrupts it once its stdout shows `marker`, and returns its frames from then on. */
async function interruptAt(runner: PyRunner, id: string, marker: string, code: string): Promise<RunnerFrame[]> {
	runner.send({ id, code });
	while (true) {
		const frame = await runner.nextFrame();
		if (frame.id !== id) continue;
		if (frame.type === "done") throw new Error(`cell ${id} settled before printing ${marker}`);
		if (frame.type === "stdout" && frame.data?.includes(marker)) break;
	}
	runner.interrupt(id);
	return await runner.framesOf(id);
}

function expectInterrupted(frames: RunnerFrame[]): void {
	expect(frames.find(frame => frame.type === "error")).toMatchObject({
		ename: "KeyboardInterrupt",
		evalue: "Execution interrupted",
	});
	expect(frames.at(-1)).toMatchObject({ type: "done", status: "error", cancelled: true });
}

// Cells run on the kernel's event loop; scripts written for plain Python call `asyncio.run(main())`.
describe("Python runner asyncio.run", () => {
	it("returns the coroutine's result, with its output attributed to the cell", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell(
			"run",
			lines(
				"import asyncio",
				"async def f():",
				"    print('inside', flush=True)",
				"    await asyncio.sleep(0)",
				"    return 42",
				"asyncio.run(f())",
			),
		);
		expect(frames.at(-1)).toMatchObject({ type: "done", status: "ok", cancelled: false });
		expect(stdoutOf(frames)).toBe("inside\n42\n");
	});

	it("surfaces an exception raised inside the coroutine as that exception, with its traceback", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell(
			"boom",
			lines(
				"import asyncio",
				"async def explode():",
				"    await asyncio.sleep(0)",
				"    raise ValueError('boom')",
				"asyncio.run(explode())",
			),
		);
		const error = frames.find(frame => frame.type === "error");
		expect(error).toMatchObject({ ename: "ValueError", evalue: "boom" });
		expect(error?.traceback?.join("\n")).toContain("in explode");
		expect(frames.at(-1)).toMatchObject({ type: "done", status: "error", cancelled: false });

		// The kernel stays usable, and a cell can catch the exception like any other.
		const caught = await runner.cell(
			"caught",
			lines("try:", "    asyncio.run(explode())", "except ValueError as exc:", "    print('caught', exc)"),
		);
		expect(stdoutOf(caught)).toBe("caught boom\n");
	});

	it("keeps top-level await working beside asyncio.run", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell(
			"mixed",
			lines(
				"import asyncio",
				"async def double(n):",
				"    await asyncio.sleep(0)",
				"    return n * 2",
				"before = await double(1)",
				"during = asyncio.run(double(2))",
				"after = await double(3)",
				"print(before, during, after)",
			),
		);
		expect(frames.at(-1)).toMatchObject({ type: "done", status: "ok" });
		expect(stdoutOf(frames)).toBe("2 4 6\n");
	});

	it("rejects asyncio.run nested inside a coroutine it runs, like the stdlib", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell(
			"nested",
			lines(
				"import asyncio",
				"async def inner():",
				"    return 1",
				"async def outer():",
				"    coro = inner()",
				"    try:",
				"        return asyncio.run(coro)",
				"    except RuntimeError as exc:",
				"        coro.close()",
				"        return str(exc)",
				"print(asyncio.run(outer()))",
			),
		);
		expect(frames.at(-1)).toMatchObject({ type: "done", status: "ok" });
		expect(stdoutOf(frames)).toContain("cannot be called from a running event loop");
	});

	it("accepts a non-coroutine awaitable only where the stdlib does (Python 3.14+)", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell(
			"ready",
			lines(
				"import asyncio",
				"class Ready:",
				"    def __await__(self):",
				"        return asyncio.sleep(0, 'ready').__await__()",
				"try:",
				"    print(asyncio.run(Ready()))",
				"except ValueError as exc:",
				"    print(exc)",
			),
		);
		expect(stdoutOf(frames)).toMatch(
			runTakesAwaitables ? /^ready\n$/ : /^a coroutine was expected, got <__main__\.Ready object at /,
		);
	});

	it("interrupts a cell blocked in asyncio.run, settling it once the coroutine is cancelled", async () => {
		await using runner = spawnRunner();
		const frames = await interruptAt(
			runner,
			"parked",
			"parked",
			lines(
				"import asyncio, threading",
				"cancelled = threading.Event()",
				"async def park():",
				"    print('parked', flush=True)",
				"    try:",
				"        await asyncio.sleep(30)",
				"    except asyncio.CancelledError:",
				"        cancelled.set()",
				"        raise",
				"asyncio.run(park())",
			),
		);
		expectInterrupted(frames);
		// Read without waiting: the cell settles only after the coroutine handled its cancellation.
		expect(stdoutOf(await runner.cell("verify", "print(cancelled.is_set())"))).toBe("True\n");
	}, 15_000);

	it.skipIf(!runTakesAwaitables)(
		"cancels an interrupted non-coroutine awaitable (Python 3.14+)",
		async () => {
			await using runner = spawnRunner();
			const frames = await interruptAt(
				runner,
				"parked",
				"parked",
				lines(
					"import asyncio, threading",
					"cancelled = threading.Event()",
					"class Park:",
					"    def __await__(self):",
					"        print('parked', flush=True)",
					"        try:",
					"            yield from asyncio.sleep(30).__await__()",
					"        except asyncio.CancelledError:",
					"            cancelled.set()",
					"            raise",
					"asyncio.run(Park())",
				),
			);
			expectInterrupted(frames);
			expect(stdoutOf(await runner.cell("verify", "print(cancelled.is_set())"))).toBe("True\n");
		},
		15_000,
	);

	it("cancels the coroutine when the interrupt lands while the worker thread starts", async () => {
		await using runner = spawnRunner();
		// Thread.start() waits on the new thread; a slow handshake holds the interrupt inside it,
		// after the worker already runs the coroutine.
		const frames = await interruptAt(
			runner,
			"launched",
			"started",
			lines(
				"import asyncio, threading, time",
				"running = threading.Event()",
				"cancelled = threading.Event()",
				"start = threading.Thread.start",
				"def slow_start(self):",
				"    start(self)",
				"    running.wait(5)",
				"    print('started', flush=True)",
				"    time.sleep(30)",
				"async def park():",
				"    running.set()",
				"    try:",
				"        await asyncio.sleep(30)",
				"    except asyncio.CancelledError:",
				"        cancelled.set()",
				"        raise",
				"threading.Thread.start = slow_start",
				"try:",
				"    asyncio.run(park())",
				"finally:",
				"    threading.Thread.start = start",
			),
		);
		expectInterrupted(frames);
		expect(stdoutOf(await runner.cell("verify", "print(cancelled.is_set())"))).toBe("True\n");
	}, 15_000);

	it("settles without running the coroutine when the interrupt lands before the worker thread starts", async () => {
		await using runner = spawnRunner();
		const frames = await interruptAt(
			runner,
			"unlaunched",
			"starting",
			lines(
				"import asyncio, threading, time",
				"start = threading.Thread.start",
				"def slow_start(self):",
				"    print('starting', flush=True)",
				"    time.sleep(30)",
				"    start(self)",
				"async def main():",
				"    pass",
				"threading.Thread.start = slow_start",
				"try:",
				"    asyncio.run(main())",
				"finally:",
				"    threading.Thread.start = start",
			),
		);
		expectInterrupted(frames);
		// The coroutine never ran: it is closed instead of warning that it was never awaited.
		const stderr = frames.filter(frame => frame.type === "stderr").map(frame => frame.data ?? "");
		expect(stderr.join("")).not.toContain("never awaited");
	}, 15_000);

	it("raises KeyboardInterrupt in a coroutine that never yields, settling the cell once it stops", async () => {
		await using runner = spawnRunner();
		// A cancellation reaches a coroutine only when it yields to its loop.
		const frames = await interruptAt(
			runner,
			"spin",
			"spinning",
			lines(
				"import asyncio",
				"stopped_by = None",
				"async def spin():",
				"    global stopped_by",
				"    print('spinning', flush=True)",
				"    try:",
				"        while True:",
				"            pass",
				"    except BaseException as exc:",
				"        stopped_by = type(exc).__name__",
				"        raise",
				"asyncio.run(spin())",
			),
		);
		expectInterrupted(frames);
		expect(stdoutOf(await runner.cell("verify", "print(stopped_by)"))).toBe("KeyboardInterrupt\n");
	}, 15_000);

	it("settles an interrupted cell only once the executor job its coroutine started has finished", async () => {
		await using runner = spawnRunner();
		// asyncio.run joins its default executor after the coroutine. The job outlasts the second
		// after which a call still running gets KeyboardInterrupt, which must not cut that join short.
		const frames = await interruptAt(
			runner,
			"job",
			"started",
			lines(
				"import asyncio, time",
				"finished = False",
				"def job():",
				"    global finished",
				"    time.sleep(3)",
				"    finished = True",
				"async def main():",
				"    job_done = asyncio.get_running_loop().run_in_executor(None, job)",
				"    print('started', flush=True)",
				"    await job_done",
				"asyncio.run(main())",
			),
		);
		expectInterrupted(frames);
		// Read without waiting: the cell settles only after the job finished.
		expect(stdoutOf(await runner.cell("verify", "print(finished)"))).toBe("True\n");
	}, 15_000);
});
