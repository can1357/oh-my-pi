import { describe, expect, it } from "bun:test";
import { type RunnerFrame, spawnRunner, stdoutOf } from "../../helpers/codingagen-18";

type ErrorFrame = RunnerFrame & { traceback?: string[] };

const lines = (...source: string[]) => source.join("\n");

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
		const error = frames.find(frame => frame.type === "error") as ErrorFrame | undefined;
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

	it.skipIf(process.platform === "win32")(
		"interrupts a cell blocked in asyncio.run and cancels its coroutine",
		async () => {
			await using runner = spawnRunner();
			runner.send({
				id: "parked",
				code: lines(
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
			});
			while (true) {
				const frame = await runner.nextFrame();
				if (frame.type === "stdout" && frame.id === "parked" && frame.data?.includes("parked")) break;
			}
			runner.send({ id: "parked", type: "interrupt" });
			const frames = await runner.framesOf("parked");
			expect(frames.find(frame => frame.type === "error")).toMatchObject({
				ename: "KeyboardInterrupt",
				evalue: "Execution interrupted",
			});
			expect(frames.at(-1)).toMatchObject({ type: "done", status: "error", cancelled: true });

			const verify = await runner.cell("verify", "print(cancelled.wait(5))");
			expect(stdoutOf(verify)).toBe("True\n");
		},
		15_000,
	);
});
