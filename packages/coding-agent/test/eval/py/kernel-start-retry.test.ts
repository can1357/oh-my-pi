import { afterEach, describe, expect, it, vi } from "bun:test";
import { createAbortError } from "@oh-my-pi/pi-coding-agent/eval/kernel-base";
import { PythonKernel, type PythonKernelStartOptions } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";

function startOptions(extra: Partial<PythonKernelStartOptions> = {}): PythonKernelStartOptions {
	return { cwd: process.cwd(), ...(Bun.env.PYTHON ? { interpreter: Bun.env.PYTHON } : {}), ...extra };
}

const initTimeout = () => createAbortError("TimeoutError", "Python kernel init timed out");

describe("PythonKernel.start after a timed-out start", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("shuts the slow kernel down and returns a working one from a second process", async () => {
		const shutdown = vi.spyOn(PythonKernel.prototype, "shutdown");
		vi.spyOn(PythonKernel.prototype, "executeWithBudget").mockRejectedValueOnce(initTimeout());
		const kernel = await PythonKernel.start(startOptions());
		try {
			expect(shutdown).toHaveBeenCalledTimes(1);
			expect(shutdown.mock.contexts[0]).not.toBe(kernel);
			expect(await kernel.execute("assert callable(read)")).toMatchObject({ status: "ok", cancelled: false });
		} finally {
			await kernel.shutdown();
		}
	});

	it("gives up after the second timeout", async () => {
		const init = vi.spyOn(PythonKernel.prototype, "executeWithBudget").mockRejectedValue(initTimeout());
		await expect(PythonKernel.start(startOptions())).rejects.toThrow("Python kernel init timed out");
		expect(init).toHaveBeenCalledTimes(2);
	});

	it("does not retry a failed start, a cancelled call, or a passed deadline", async () => {
		const init = vi.spyOn(PythonKernel.prototype, "executeWithBudget");

		init.mockRejectedValue(new Error("Python kernel init failed: exited with code 3"));
		await expect(PythonKernel.start(startOptions())).rejects.toThrow("exited with code 3");
		expect(init).toHaveBeenCalledTimes(1);

		init.mockClear();
		init.mockRejectedValue(initTimeout());
		const signal = AbortSignal.abort(createAbortError("TimeoutError", "cell timed out"));
		await expect(PythonKernel.start(startOptions({ signal }))).rejects.toThrow();
		expect(init).toHaveBeenCalledTimes(1);

		init.mockClear();
		await expect(PythonKernel.start(startOptions({ deadlineMs: Date.now() - 1 }))).rejects.toThrow();
		expect(init).toHaveBeenCalledTimes(1);
	});
});
