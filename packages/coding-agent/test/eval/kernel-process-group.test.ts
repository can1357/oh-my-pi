import { describe, expect, test } from "bun:test";
import { BaseKernel, isSignalableProcessGroup, killProcessGroup } from "../../src/eval/kernel-base";

class TestKernel extends BaseKernel {
	constructor() {
		super("process-group-test", {
			languageName: "Test",
			traceIpc: false,
			exitPayload: "exit",
			interruptEscalationMs: 10,
			shutdownGraceMs: 25,
			buildPayload: code => code,
		});
	}
}

const POSIX = process.platform !== "win32";

/** Ground truth for "does a process group with this leader exist right now?" via the null signal. */
function processGroupExists(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("only signals a real child pid's group, never the degenerate kill(2) targets", () => {
	// `-0` would signal omp's own process group and `-1` every process the user can reach.
	for (const pid of [0, 1, -42, undefined, Number.NaN, 12.5]) {
		expect(isSignalableProcessGroup(pid)).toBe(false);
		expect(killProcessGroup(pid, "SIGKILL")).toBe(false);
	}
	expect(isSignalableProcessGroup(2)).toBe(true);
	expect(isSignalableProcessGroup(57944)).toBe(true);
	// PID 0x7fffffff is above every platform's pid_max: kill(2) fails with ESRCH and reports false.
	expect(killProcessGroup(0x7fffffff, "SIGKILL")).toBe(false);
});

/** A kernel process stand-in whose stdin write is `write` and whose kill resolves `exited`. */
function fakeProcess(write: () => Promise<number>) {
	const exited = Promise.withResolvers<number>();
	const proc = {
		pid: undefined,
		stdin: { write, flush: () => undefined, end: () => {} },
		stdout: new ReadableStream<Uint8Array>(),
		stderr: new ReadableStream<Uint8Array>(),
		exited: exited.promise,
		kill: () => exited.resolve(0),
	};
	const kernel = new TestKernel();
	kernel.setProcess(proc as unknown as Parameters<TestKernel["setProcess"]>[0]);
	return { kernel, exited: exited.promise };
}

/** Polls real subprocess state; fake timers cannot advance fork, signal delivery, or filesystem visibility. */
async function waitUntil(predicate: () => boolean | Promise<boolean>, failure: string): Promise<void> {
	const deadline = Date.now() + 1_000;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(failure);
		await Bun.sleep(10);
	}
}

describe("BaseKernel stdin failures", () => {
	test("settles an execution with a TransportError and retires the kernel when the stdin write rejects", async () => {
		// A pending pipe write rejects with EPIPE once the runner's stdin is gone, while the process may still live.
		const { kernel, exited } = fakeProcess(() => Promise.reject(new Error("EPIPE: broken pipe, write")));
		try {
			// No timeoutMs: before the fix this execution never settled.
			const result = await kernel.execute("print(1)");
			// Same mapping as a kernel exit; callers warn that completion is uncertain only for kernel-killed results.
			expect(result).toMatchObject({ status: "error", cancelled: true, kernelKilled: true });
			expect(result.error).toMatchObject({ name: "TransportError", value: "EPIPE: broken pipe, write" });
			// The broken pipe is terminal: the kernel stops reporting alive and is killed.
			expect(kernel.isAlive()).toBe(false);
			expect(await exited).toBe(0);
		} finally {
			await kernel.shutdown({ timeoutMs: 50 });
		}
	});

	test("retires the kernel when a write fails after its request was already aborted", async () => {
		const write = Promise.withResolvers<number>();
		const { kernel, exited } = fakeProcess(() => write.promise);
		try {
			const controller = new AbortController();
			const request = kernel.submitRequest("tool-call", "payload", { signal: controller.signal });
			controller.abort();
			expect((await request).cancelled).toBe(true);
			expect(kernel.isAlive()).toBe(true);

			write.reject(new Error("EPIPE: broken pipe, write"));
			expect(await exited).toBe(0);
			expect(kernel.isAlive()).toBe(false);
		} finally {
			await kernel.shutdown({ timeoutMs: 50 });
		}
	});
});

test.skipIf(!POSIX)("killProcessGroup kills a live detached process group", async () => {
	const proc = Bun.spawn(["sleep", "30"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	try {
		expect(processGroupExists(proc.pid)).toBe(true);
		expect(killProcessGroup(proc.pid, "SIGKILL")).toBe(true);
		await proc.exited;
		expect(processGroupExists(proc.pid)).toBe(false);
	} finally {
		proc.kill("SIGKILL");
	}
});

describe("BaseKernel shutdown", () => {
	test.skipIf(!POSIX)("confirms a graceful zero-code exit on shutdown and repeated cleanup", async () => {
		const proc = Bun.spawn(["sh", "-c", 'read request; [ "$request" = exit ]'], {
			detached: true,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const kernel = new TestKernel();
		kernel.setProcess(proc);
		try {
			expect(await kernel.shutdown({ timeoutMs: 1_000 })).toEqual({ confirmed: true });
			expect(await proc.exited).toBe(0);
			expect(kernel.isAlive()).toBe(false);
			expect(await kernel.shutdown()).toEqual({ confirmed: true });
		} finally {
			killProcessGroup(proc.pid, "SIGKILL");
			proc.kill("SIGKILL");
			await proc.exited;
		}
	});

	test.skipIf(!POSIX).each(["graceful", "timeout"] as const)(
		"kills TERM-resistant descendants after a %s leader exit",
		async exitMode => {
			const pidFile = `/tmp/omp-kernel-process-group-${process.pid}-${Date.now()}`;
			const child = `sh -c 'trap "" TERM; echo ready > "$1"; exec sleep 30' sh '${pidFile}' &`;
			const command =
				exitMode === "graceful"
					? `${child} read request; [ "$request" = exit ]`
					: `trap 'exit 0' TERM; ${child} wait`;
			const proc = Bun.spawn(["sh", "-c", command], {
				detached: true,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			try {
				await waitUntil(() => Bun.file(pidFile).exists(), "timed out waiting for the kernel descendant");
				const kernel = new TestKernel();
				kernel.setProcess(proc);
				expect(await kernel.shutdown({ timeoutMs: 1_000 })).toEqual({ confirmed: true });
				expect(await proc.exited).toBe(0);
				await waitUntil(() => !processGroupExists(proc.pid), "kernel process group survived shutdown");
			} finally {
				killProcessGroup(proc.pid, "SIGKILL");
				proc.kill("SIGKILL");
				await proc.exited;
				await Bun.file(pidFile).delete();
			}
		},
	);
});
