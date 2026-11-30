import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	disposeAllKernelSessions,
	disposeKernelSessionsByOwner,
	executePython,
	type PythonExecutorOptions,
} from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import {
	type KernelExecuteOptions,
	type KernelExecuteResult,
	type KernelShutdownResult,
	PythonKernel,
	type PythonKernelStartOptions,
} from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { TempDir } from "@oh-my-pi/pi-utils";

const OK: KernelExecuteResult = { status: "ok", cancelled: false, timedOut: false, stdinRequested: false };

class FakeKernel {
	alive = true;
	readonly codes: string[] = [];
	execute = vi.fn(async (code: string, _options?: KernelExecuteOptions): Promise<KernelExecuteResult> => {
		this.codes.push(code);
		return OK;
	});
	shutdown = vi.fn(async (_options?: { timeoutMs?: number }): Promise<KernelShutdownResult> => {
		this.alive = false;
		return { confirmed: true };
	});
	ping = vi.fn(async () => this.alive);

	isAlive(): boolean {
		return this.alive;
	}
}

const asKernel = (kernel: FakeKernel) => kernel as unknown as PythonKernel;

/** Stubs `PythonKernel.start` to hand out `kernels` in order. */
function stubStarts(...kernels: FakeKernel[]) {
	const spy = vi.spyOn(PythonKernel, "start");
	for (const kernel of kernels) spy.mockResolvedValueOnce(asKernel(kernel));
	return spy;
}

/** First start returns `initial`; each later start waits for `release` before taking the next replacement. */
function gatedRestart(initial: FakeKernel, ...replacements: FakeKernel[]) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const spy = stubStarts(initial).mockImplementation(async () => {
		started.resolve();
		await release.promise;
		return asKernel(replacements.shift()!);
	});
	return { spy, started: started.promise, release: () => release.resolve() };
}

const run = (code: string, options?: PythonExecutorOptions) => executePython(code, { sessionId: "s", ...options });

const named = (name: "AbortError" | "TimeoutError", message: string): Error =>
	Object.assign(new Error(message), { name });

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeAllKernelSessions();
});

describe("executePython session lifecycle", () => {
	it("reuses a session kernel across calls", async () => {
		const kernel = new FakeKernel();
		const start = stubStarts(kernel);
		await run("print('one')");
		await run("print('two')");
		expect(start).toHaveBeenCalledTimes(1);
		expect(kernel.codes).toEqual(["print('one')", "print('two')"]);
	});

	it("replaces a dead kernel even when its shutdown is unconfirmed, then reuses the replacement", async () => {
		const dead = new FakeKernel();
		const next = new FakeKernel();
		dead.alive = false;
		dead.shutdown.mockResolvedValueOnce({ confirmed: false });
		const start = stubStarts(dead, next);
		await run("1 + 1");
		await run("2 + 2");
		expect(start).toHaveBeenCalledTimes(2);
		expect(dead.shutdown).toHaveBeenCalledTimes(1);
		expect(dead.codes).toEqual([]);
		expect(next.codes).toEqual(["1 + 1", "2 + 2"]);
	});

	it("reports uncertain completion after a kernel crash and restarts for the next cell", async () => {
		const crashed = new FakeKernel();
		crashed.execute.mockImplementation(async () => {
			crashed.alive = false;
			throw new Error("kernel crashed");
		});
		const next = new FakeKernel();
		const start = stubStarts(crashed, next);
		await expect(run("1 + 1")).rejects.toThrow("completion is uncertain");
		expect(start).toHaveBeenCalledTimes(1);
		expect((await run("2 + 2")).exitCode).toBe(0);
		expect(start).toHaveBeenCalledTimes(2);
		expect(crashed.execute).toHaveBeenCalledTimes(1);
		expect(next.codes).toEqual(["2 + 2"]);
	});

	it("resets the session kernel when requested", async () => {
		const first = new FakeKernel();
		const second = new FakeKernel();
		stubStarts(first, second);
		await run("print('one')");
		await run("print('two')", { reset: true });
		expect(first.shutdown).toHaveBeenCalledTimes(1);
		expect(second.codes).toEqual(["print('two')"]);
	});

	it("coalesces concurrent reset requests instead of throwing 'reset already in progress'", async () => {
		stubStarts(new FakeKernel(), new FakeKernel());
		await run("1 + 1");
		const results = await Promise.all([run("2 + 2", { reset: true }), run("3 + 3", { reset: true })]);
		expect(results.map(result => result.exitCode)).toEqual([0, 0]);
	});

	it("coalesces concurrent replacement of one dead session generation", async () => {
		const dead = new FakeKernel();
		const replacement = new FakeKernel();
		const unused = new FakeKernel();
		const restart = gatedRestart(dead, replacement, unused);
		await run("print('setup')");
		dead.alive = false;

		const first = run("print('first')");
		await restart.started;
		const second = run("print('second')");
		await flushMicrotasks();
		expect(restart.spy).toHaveBeenCalledTimes(2);

		restart.release();
		await Promise.all([first, second]);
		expect(replacement.codes).toEqual(["print('first')", "print('second')"]);
		expect(unused.codes).toEqual([]);
		await disposeAllKernelSessions();
		expect(replacement.shutdown).toHaveBeenCalledTimes(1);
		expect(unused.shutdown).not.toHaveBeenCalled();
	});

	it("keeps a shared replacement alive when one caller cancels", async () => {
		const dead = new FakeKernel();
		const replacement = new FakeKernel();
		const restart = gatedRestart(dead, replacement);
		await run("print('setup')");
		dead.alive = false;

		const controller = new AbortController();
		const cancelled = run("print('cancelled')", { signal: controller.signal });
		await restart.started;
		const retained = run("print('retained')");
		await flushMicrotasks();
		controller.abort(named("AbortError", "replacement wait cancelled"));
		expect((await cancelled).cancelled).toBe(true);
		expect(restart.spy).toHaveBeenCalledTimes(2);

		restart.release();
		expect((await retained).cancelled).toBe(false);
		expect(replacement.codes).toEqual(["print('retained')"]);
	});

	it("invalidates an in-flight replacement before resetting to a fresh generation", async () => {
		const dead = new FakeKernel();
		const stale = new FakeKernel();
		const fresh = new FakeKernel();
		const restart = gatedRestart(dead, stale, fresh);
		await run("print('setup')");
		dead.alive = false;

		const obsolete = run("print('obsolete')");
		await restart.started;
		const reset = run("print('reset')", { reset: true });
		await flushMicrotasks();
		restart.release();

		expect((await obsolete).cancelled).toBe(true);
		expect((await reset).cancelled).toBe(false);
		expect(stale.codes).toEqual([]);
		expect(stale.shutdown).toHaveBeenCalledTimes(1);
		await run("print('later')");
		expect(restart.spy).toHaveBeenCalledTimes(3);
		expect(fresh.codes).toEqual(["print('reset')", "print('later')"]);
	});

	it("drains replacements invalidated by owner and global disposal", async () => {
		const ownerKernel = new FakeKernel();
		const globalKernel = new FakeKernel();
		const replacements = [new FakeKernel(), new FakeKernel()];
		const pending = [...replacements];
		const bothStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let replacementStarts = 0;
		stubStarts(ownerKernel, globalKernel).mockImplementation(async () => {
			if (++replacementStarts === 2) bothStarted.resolve();
			await release.promise;
			return asKernel(pending.shift()!);
		});
		const owned = { sessionId: "owned", kernelOwnerId: "owner" };
		await run("print('owner setup')", owned);
		await run("print('global setup')", { sessionId: "global" });
		ownerKernel.alive = false;
		globalKernel.alive = false;

		const ownerExecution = run("print('owner obsolete')", owned);
		const globalExecution = run("print('global obsolete')", { sessionId: "global" });
		await bothStarted.promise;
		const ownerDisposal = disposeKernelSessionsByOwner("owner");
		await flushMicrotasks();
		const globalDisposal = disposeAllKernelSessions();
		await flushMicrotasks();
		release.resolve();

		expect((await ownerExecution).cancelled).toBe(true);
		expect((await globalExecution).cancelled).toBe(true);
		await Promise.all([ownerDisposal, globalDisposal]);
		for (const kernel of replacements) {
			expect(kernel.codes).toEqual([]);
			expect(kernel.shutdown).toHaveBeenCalledTimes(1);
		}
	});

	it("keeps replacement coordination independent across normalized cwd keys", async () => {
		const [deadOne, deadTwo, one, two] = [new FakeKernel(), new FakeKernel(), new FakeKernel(), new FakeKernel()];
		const start = stubStarts(deadOne, deadTwo, one, two);
		await run("print('setup one')", { cwd: "/tmp/replacement-key-one" });
		await run("print('setup two')", { cwd: "/tmp/replacement-key-two" });
		deadOne.alive = false;
		deadTwo.alive = false;
		await Promise.all([
			run("print('one')", { cwd: "/tmp/replacement-key-one" }),
			run("print('two')", { cwd: "/tmp/replacement-key-two" }),
		]);
		expect(start).toHaveBeenCalledTimes(4);
		expect(one.codes).toEqual(["print('one')"]);
		expect(two.codes).toEqual(["print('two')"]);
	});

	it("cancels queued session execution before it reaches the kernel", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const kernel = new FakeKernel();
		kernel.execute.mockImplementation(async (code, options) => {
			kernel.codes.push(code);
			options?.onChunk?.("first\n");
			firstStarted.resolve();
			await releaseFirst.promise;
			return OK;
		});
		const start = stubStarts(kernel);

		const firstPromise = run("print('one')");
		await firstStarted.promise;
		const controller = new AbortController();
		const secondPromise = run("print('two')", { signal: controller.signal });
		controller.abort(named("AbortError", "queue wait cancelled"));
		expect(await secondPromise).toMatchObject({ cancelled: true, exitCode: undefined, output: "" });

		releaseFirst.resolve();
		const first = await firstPromise;
		expect(first.cancelled).toBe(false);
		expect(first.output).toContain("first");
		expect(start).toHaveBeenCalledTimes(1);
		expect(kernel.codes).toEqual(["print('one')"]);
	});

	it("returns a cancelled result when a dead session restart shutdown times out", async () => {
		const kernel = new FakeKernel();
		kernel.alive = false;
		kernel.shutdown.mockImplementationOnce(async options => {
			const { promise, reject } = Promise.withResolvers<KernelShutdownResult>();
			setTimeout(
				() => reject(new DOMException("Python kernel shutdown timed out", "TimeoutError")),
				options?.timeoutMs ?? 0,
			).unref();
			return await promise;
		});
		const start = stubStarts(kernel);
		const result = await run("1 + 1", { timeoutMs: 100 });
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
		expect(kernel.shutdown).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: expect.any(Number) }));
		expect(start).toHaveBeenCalledTimes(1);
	});
});

/**
 * An error named "AbortError" or "TimeoutError" is not a cancellation unless the caller's signal or
 * deadline asked for one: from inside the kernel path it must reach the caller with its text.
 */
describe("executePython reports a failure nobody cancelled as a failure", () => {
	it.each([
		[
			"with stderr",
			"echo 'shim: python 3.12.4 is not installed' >&2\nexit 3",
			3,
			"shim: python 3.12.4 is not installed",
		],
		["silently", "exit 23", 23, undefined],
	])("a kernel whose process exits during startup %s reports its exit code", async (_, script, code, stderr) => {
		using tempDir = TempDir.createSync("@python-kernel-dies-at-start-");
		const interpreter = path.join(tempDir.path(), "python");
		await Bun.write(interpreter, `#!/bin/sh\n${script}\n`);
		await fs.chmod(interpreter, 0o755);
		const result = executePython("1 + 1", { kernelMode: "per-call", interpreter, cwd: tempDir.path() });
		await expect(result).rejects.toThrow(`Python kernel exited with code ${code}`);
		if (stderr) await expect(result).rejects.toThrow(stderr);
	});

	for (const name of ["AbortError", "TimeoutError"] as const) {
		it(`a kernel start that fails with an unrequested ${name} rejects with its text`, async () => {
			stubStarts().mockRejectedValue(named(name, "Python kernel init timed out"));
			await expect(run("1 + 1")).rejects.toThrow("Python kernel init timed out");
		});

		it(`a cell that fails with an unrequested ${name} rejects with its text`, async () => {
			const kernel = new FakeKernel();
			kernel.execute.mockRejectedValue(named(name, "kernel transport request aborted"));
			stubStarts(kernel);
			await expect(run("1 + 1")).rejects.toThrow("kernel transport request aborted");
		});
	}

	it("a cell the caller cancels still reports as cancelled", async () => {
		const controller = new AbortController();
		const kernel = new FakeKernel();
		kernel.execute.mockImplementation(async () => {
			controller.abort();
			throw named("AbortError", "the caller cancelled");
		});
		stubStarts(kernel);
		const result = await run("1 + 1", { signal: controller.signal });
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
	});
});

describe("python executor owner cleanup", () => {
	it("keeps shared retained kernels alive until the last owner is disposed", async () => {
		const kernel = new FakeKernel();
		const start = stubStarts(kernel);
		await run("1 + 1", { kernelOwnerId: "owner-a" });
		await run("2 + 2", { kernelOwnerId: "owner-b" });
		await disposeKernelSessionsByOwner("owner-a");
		expect(kernel.shutdown).not.toHaveBeenCalled();
		await run("3 + 3", { kernelOwnerId: "owner-b" });
		expect(start).toHaveBeenCalledTimes(1);
		expect(kernel.execute).toHaveBeenCalledTimes(3);
		await disposeKernelSessionsByOwner("owner-b");
		expect(kernel.shutdown).toHaveBeenCalledTimes(1);
	});

	it("disposes every retained kernel of one owner across session ids and cwds, falling back to the session id", async () => {
		const [one, two, other, unowned] = [new FakeKernel(), new FakeKernel(), new FakeKernel(), new FakeKernel()];
		const start = stubStarts(one, two, other, unowned);
		await run("print('one')", { cwd: "/tmp/owner-a-one", sessionId: "one", kernelOwnerId: "owner-a" });
		await executePython("print('two')", { cwd: "/tmp/owner-a-two", kernelOwnerId: "owner-a" });
		await run("print('other')", { sessionId: "other", kernelOwnerId: "owner-b" });
		await run("print('unowned')", { sessionId: "fallback" });

		await disposeKernelSessionsByOwner("owner-a");
		expect(one.shutdown).toHaveBeenCalledTimes(1);
		expect(two.shutdown).toHaveBeenCalledTimes(1);
		expect(other.shutdown).not.toHaveBeenCalled();
		await run("print('still alive')", { sessionId: "other", kernelOwnerId: "owner-b" });
		expect(start).toHaveBeenCalledTimes(4);
		expect(other.execute).toHaveBeenCalledTimes(2);

		await disposeKernelSessionsByOwner("fallback");
		expect(unowned.shutdown).toHaveBeenCalledTimes(1);
	});

	it("does not reattach a kernel after owner disposal has already claimed it", async () => {
		const disposing = new FakeKernel();
		const replacement = new FakeKernel();
		const shutdown = Promise.withResolvers<KernelShutdownResult>();
		disposing.shutdown.mockImplementation(() => shutdown.promise);
		const start = stubStarts(disposing, replacement);
		await run("1 + 1", { kernelOwnerId: "owner-a" });
		const disposal = disposeKernelSessionsByOwner("owner-a");
		await run("2 + 2", { kernelOwnerId: "owner-b" });
		expect(start).toHaveBeenCalledTimes(2);
		expect(disposing.execute).toHaveBeenCalledTimes(1);
		expect(replacement.execute).toHaveBeenCalledTimes(1);
		expect(replacement.shutdown).not.toHaveBeenCalled();
		shutdown.resolve({ confirmed: true });
		await disposal;
		await disposeKernelSessionsByOwner("owner-b");
		expect(replacement.shutdown).toHaveBeenCalledTimes(1);
	});

	it("does not let stuck retained executions block owner or global cleanup", async () => {
		const kernels = [new FakeKernel(), new FakeKernel()];
		const hang = Promise.withResolvers<KernelExecuteResult>();
		const started = kernels.map(kernel => {
			const entered = Promise.withResolvers<void>();
			kernel.execute.mockImplementation(async () => {
				entered.resolve();
				return await hang.promise;
			});
			return entered.promise;
		});
		const [ownerKernel, globalKernel] = kernels;
		stubStarts(ownerKernel, globalKernel);
		void run("print('owner hangs')", { sessionId: "owned", kernelOwnerId: "owner-a" });
		await started[0];
		void run("print('global hangs')", { sessionId: "global" });
		await started[1];

		const ownerCleanup = disposeKernelSessionsByOwner("owner-a");
		await flushMicrotasks();
		expect(ownerKernel.shutdown).toHaveBeenCalledTimes(1);
		expect(globalKernel.shutdown).not.toHaveBeenCalled();
		await ownerCleanup;
		const globalCleanup = disposeAllKernelSessions();
		await flushMicrotasks();
		expect(globalKernel.shutdown).toHaveBeenCalledTimes(1);
		await globalCleanup;
		hang.resolve(OK);
	});

	it("leaves per-call kernels out of owner-scoped retained cleanup and keeps global cleanup intact", async () => {
		const [perCall, retained, unowned] = [new FakeKernel(), new FakeKernel(), new FakeKernel()];
		stubStarts(perCall, retained, unowned);
		await run("print('per-call')", { kernelMode: "per-call", kernelOwnerId: "owner-a" });
		await run("print('retained')", { sessionId: "retained", kernelOwnerId: "owner-a" });
		await run("print('unowned')", { sessionId: "unowned" });
		expect(perCall.shutdown).toHaveBeenCalledTimes(1);
		await disposeKernelSessionsByOwner("owner-a");
		expect(perCall.shutdown).toHaveBeenCalledTimes(1);
		expect(retained.shutdown).toHaveBeenCalledTimes(1);
		expect(unowned.shutdown).not.toHaveBeenCalled();
		await disposeAllKernelSessions();
		expect(unowned.shutdown).toHaveBeenCalledTimes(1);
	});

	it("retains sessions and owner mappings whose kernel shutdown is not confirmed so a later dispose retries", async () => {
		const kernel = new FakeKernel();
		kernel.shutdown.mockResolvedValue({ confirmed: false });
		const start = stubStarts(kernel);
		await run("1", { kernelOwnerId: "owner-a" });
		await disposeKernelSessionsByOwner("owner-a");
		await disposeAllKernelSessions();
		expect(kernel.shutdown).toHaveBeenCalledTimes(2);
		// The retained kernel is reused (no new start).
		await run("2", { kernelOwnerId: "owner-a" });
		expect(start).toHaveBeenCalledTimes(1);
		expect(kernel.execute).toHaveBeenCalledTimes(2);
		kernel.shutdown.mockResolvedValue({ confirmed: true });
		await disposeKernelSessionsByOwner("owner-a");
		expect(kernel.shutdown).toHaveBeenCalledTimes(3);
		await disposeAllKernelSessions();
		expect(kernel.shutdown).toHaveBeenCalledTimes(3);
	});
});

/** Rejects once the caller's signal aborts or the startup deadline passes. */
function startUntilCancelled(options: PythonKernelStartOptions): Promise<never> {
	const { promise, reject } = Promise.withResolvers<never>();
	options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
	if (options.deadlineMs !== undefined) {
		const remaining = Math.max(0, options.deadlineMs - Date.now());
		setTimeout(() => reject(named("TimeoutError", "Python kernel startup timed out")), remaining).unref();
	}
	return promise;
}

describe("executePython (per-call)", () => {
	const perCall = (options?: PythonExecutorOptions) =>
		executePython("sleep(10)", { kernelMode: "per-call", cwd: "/tmp", ...options });

	it("creates and disposes a kernel for every call", async () => {
		const kernels = [new FakeKernel(), new FakeKernel()];
		stubStarts(...kernels);
		await perCall();
		await perCall();
		for (const kernel of kernels) expect(kernel.shutdown).toHaveBeenCalledTimes(1);
	});

	it("returns a cancelled timeout result when kernel startup exceeds the deadline", async () => {
		stubStarts().mockImplementation(startUntilCancelled);
		const result = await perCall({ timeoutMs: 25 });
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
		expect(result.output).toContain("[timed out");
	});

	it("returns a cancelled timeout result when the startup budget expires before kernel creation", async () => {
		let nowCalls = 0;
		vi.spyOn(Date, "now").mockImplementation(() => (++nowCalls <= 2 ? 1_000 : 2_000));
		const result = await perCall({ timeoutMs: 10 });
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
		expect(result.output).toContain("[timed out");
	});

	it("returns a cancelled result when caller aborts during kernel startup", async () => {
		const startupStarted = Promise.withResolvers<void>();
		stubStarts().mockImplementation(options => {
			startupStarted.resolve();
			return startUntilCancelled(options);
		});
		const controller = new AbortController();
		const pending = perCall({ signal: controller.signal });
		await startupStarted.promise;
		controller.abort(named("AbortError", "caller aborted"));
		expect(await pending).toMatchObject({ cancelled: true, exitCode: undefined, output: "" });
	});

	it("shuts down kernel on timed-out cancellation", async () => {
		const kernel = new FakeKernel();
		const executionStarted = Promise.withResolvers<void>();
		kernel.execute.mockImplementation(async (_code, options) => {
			executionStarted.resolve();
			const aborted = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			return { ...OK, cancelled: true, timedOut: true };
		});
		stubStarts(kernel);
		const controller = new AbortController();
		const pending = perCall({ timeoutMs: 2000, signal: controller.signal });
		await executionStarted.promise;
		controller.abort(named("TimeoutError", "execution deadline elapsed"));
		const result = await pending;
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
		expect(result.output).toContain("timed out after 2s");
		expect(kernel.shutdown).toHaveBeenCalledTimes(1);
	});
});
