import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "bun:test";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type {
	KernelExecuteResult,
	KernelShutdownResult,
	PythonKernel as PythonKernelInstance,
} from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import * as pythonKernel from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { formatEvalStateContext, getEvalState } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const OK_RESULT: KernelExecuteResult = {
	status: "ok",
	cancelled: false,
	timedOut: false,
	stdinRequested: false,
};

class FakeKernel {
	readonly pythonPath = "/managed/bin/python";
	readonly #death = Promise.withResolvers<void>();
	alive = true;
	execute = vi.fn(async () => OK_RESULT);
	shutdown = vi.fn(async (): Promise<KernelShutdownResult> => {
		this.die();
		return { confirmed: true };
	});

	constructor(readonly id: string) {}

	isAlive(): boolean {
		return this.alive;
	}

	whenDead(): Promise<void> {
		return this.#death.promise;
	}

	die(): void {
		this.alive = false;
		this.#death.resolve();
	}
}

/** A session whose kernel starts return `kernels` in order, plus executor options for it. */
function setup(name: string, ...kernels: FakeKernel[]) {
	const cwd = path.resolve(`/tmp/${name}`);
	const session = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getEvalSessionId: () => name,
		getEvalKernelOwnerId: () => null,
	} as ToolSession;
	vi.spyOn(pythonKernel, "checkPythonKernelAvailability").mockResolvedValue({ ok: true });
	const start = vi.spyOn(PythonKernel, "start");
	for (const kernel of kernels) start.mockResolvedValueOnce(kernel as unknown as PythonKernelInstance);
	const options = {
		cwd,
		sessionId: `python:${name}`,
		kernelMode: "session" as const,
		toolSession: session,
		bridge: { url: "http://127.0.0.1:1", token: "test" },
	};
	return { cwd, session, options };
}

afterEach(async () => {
	await disposeAllKernelSessions();
	vi.restoreAllMocks();
});

describe("python eval state reporting", () => {
	it("lists a retained Python kernel in the host registry across load, death, and replacement", async () => {
		const first = new FakeKernel("py-first");
		const second = new FakeKernel("py-second");
		const { cwd, session, options } = setup("python-eval-state", first, second);
		const script = path.join(cwd, "setup.py");

		await executePython("receipt = 42", { ...options, filename: script });

		expect(getEvalState(session)?.runtimes).toEqual([
			expect.objectContaining({
				language: "python",
				kernelId: "py-first",
				generation: 1,
				alive: true,
				interpreter: "/managed/bin/python",
				loadedPaths: [script],
			}),
		]);
		expect(formatEvalStateContext(session)).toContain("- Python: alive; generation=1; kernel=py-first");

		first.die();
		await first.whenDead();
		expect(formatEvalStateContext(session)).toContain("- Python: dead; state is unavailable; generation=1");

		await executePython("print(1)", options);
		expect(getEvalState(session)?.runtimes).toEqual([
			expect.objectContaining({ kernelId: "py-second", generation: 2, alive: true, loadedPaths: [] }),
		]);

		await disposeAllKernelSessions();
		expect(getEvalState(session)?.runtimes).toEqual([
			expect.objectContaining({ kernelId: "py-second", alive: false }),
		]);
	});

	it("does not record a file-backed cell that failed as a loaded script", async () => {
		const kernel = new FakeKernel("py-failed-load");
		kernel.execute.mockResolvedValue({ ...OK_RESULT, status: "error" });
		const { cwd, session, options } = setup("python-eval-state-failed-load", kernel);

		await executePython("raise SystemError", { ...options, filename: path.join(cwd, "broken.py") });

		expect(getEvalState(session)?.runtimes).toEqual([
			expect.objectContaining({ kernelId: "py-failed-load", alive: true, loadedPaths: [] }),
		]);
	});
});
