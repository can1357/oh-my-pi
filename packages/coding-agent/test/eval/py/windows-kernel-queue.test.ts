import { describe, expect, it, vi } from "bun:test";
import type { Socket } from "bun";
import { createAbortError } from "@oh-my-pi/pi-coding-agent/eval/kernel-base";
import { executePythonWithKernel } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";

function openGate() {
	const connected = Promise.withResolvers<Socket<undefined>>();
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				connected.resolve(socket);
			},
			data() {},
			close() {},
			error() {},
		},
	});
	return {
		port: listener.port,
		connected: connected.promise,
		code: [
			"import socket",
			`with socket.create_connection(('127.0.0.1', ${listener.port}), timeout=10) as sock:`,
			"    sock.settimeout(10)",
			"    sock.recv(1)",
		].join("\n"),
		stop: () => listener.stop(true),
	};
}

describe("PythonKernel Windows host-side cell queue", () => {
	it("serializes cells on Windows and settles cancelled or timed-out queued cells without interrupting the active cell or killing the kernel", async () => {
		const gate = openGate();
		const kernel = await PythonKernel.start({
			cwd: process.cwd(),
			...(Bun.env.PYTHON ? { interpreter: Bun.env.PYTHON } : {}),
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platform) throw new Error("process.platform descriptor is unavailable");
		let peer: Socket<undefined> | undefined;
		try {
			expect((await kernel.execute("kept = 41")).status).toBe("ok");
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });

			const interruptSpy = vi.spyOn(kernel, "interrupt");
			const blocker = kernel.execute(gate.code);
			peer = await gate.connected;

			const preAborted = kernel.execute("kept = 0", { signal: AbortSignal.abort() });
			const preTimedOut = kernel.execute("kept = 0", {
				signal: AbortSignal.abort(createAbortError("TimeoutError", "idle timeout")),
			});

			const abortController = new AbortController();
			const abortedQueued = kernel.execute("kept = 0", { signal: abortController.signal });
			abortController.abort();

			const idleController = new AbortController();
			const idleTimedOutQueued = kernel.execute("kept = 0", { signal: idleController.signal });
			idleController.abort(createAbortError("TimeoutError", "idle timeout"));

			const timedOutQueued = kernel.execute("kept = 0", { timeoutMs: 20 });

			let firstTrailingSettled = false;
			const firstTrailing = kernel.execute("kept = kept * 2").then(result => {
				firstTrailingSettled = true;
				return result;
			});
			const secondTrailing = kernel.execute("kept += 1");

			expect(await preAborted).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: false,
				kernelKilled: false,
				requestWritten: false,
			});
			expect(await preTimedOut).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: true,
				kernelKilled: false,
				requestWritten: false,
			});
			expect(await abortedQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: false,
				kernelKilled: false,
				requestWritten: false,
			});
			expect(await idleTimedOutQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: true,
				kernelKilled: false,
				requestWritten: false,
			});
			expect(await timedOutQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: true,
				kernelKilled: false,
				requestWritten: false,
			});
			expect(firstTrailingSettled).toBe(false);
			expect(interruptSpy).not.toHaveBeenCalled();
			expect(kernel.isAlive()).toBe(true);

			peer.end("1");
			peer = undefined;
			expect(await blocker).toMatchObject({ status: "ok", cancelled: false, requestWritten: true });
			expect(await firstTrailing).toMatchObject({ status: "ok", cancelled: false, requestWritten: true });
			expect(await secondTrailing).toMatchObject({ status: "ok", cancelled: false, requestWritten: true });
			expect(await kernel.execute("assert kept == 83")).toMatchObject({
				status: "ok",
				cancelled: false,
				requestWritten: true,
			});
		} finally {
			peer?.end();
			gate.stop();
			Object.defineProperty(process, "platform", platform);
			await kernel.shutdown();
		}
	}, 15_000);

	it("settles queued Windows cells with kernelKilled, emits the kernel stop reason, and avoids completion-uncertain notice", async () => {
		const gate = openGate();
		const kernel = await PythonKernel.start({
			cwd: process.cwd(),
			...(Bun.env.PYTHON ? { interpreter: Bun.env.PYTHON } : {}),
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platform) throw new Error("process.platform descriptor is unavailable");
		let peer: Socket<undefined> | undefined;
		try {
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			const blocker = executePythonWithKernel(kernel, gate.code);
			peer = await gate.connected;

			const queuedChunks: string[] = [];
			const queued = kernel.execute("kept = 1", {
				onChunk: chunk => {
					queuedChunks.push(chunk);
				},
			});
			const targetUses = kernel.uses + 1;
			const queuedViaExecutor = executePythonWithKernel(kernel, "kept = 2");
			const deadline = Date.now() + 2_000;
			while (kernel.uses < targetUses) {
				if (Date.now() > deadline) throw new Error("queued executor cell never reached kernel.execute");
				await Bun.sleep(5);
			}

			Object.defineProperty(process, "platform", platform);
			await kernel.shutdown();

			const blockerResult = await blocker;
			expect(blockerResult.cancelled).toBe(true);
			expect(blockerResult.output).toContain("[kernel died mid-cell; completion uncertain, not replayed]");
			expect(blockerResult.output).toContain("[kernel] Python kernel shutdown");

			expect(await queued).toMatchObject({
				status: "error",
				cancelled: true,
				kernelKilled: true,
				requestWritten: false,
			});
			expect(queuedChunks.join("")).toContain("[kernel] Python kernel shutdown");

			const queuedExecutorResult = await queuedViaExecutor;
			expect(queuedExecutorResult.cancelled).toBe(true);
			expect(queuedExecutorResult.output).toContain("[kernel died before cell ran; state gone]");
			expect(queuedExecutorResult.output).toContain("[kernel] Python kernel shutdown");
			expect(queuedExecutorResult.output).not.toContain("completion uncertain");
		} finally {
			peer?.end();
			gate.stop();
			Object.defineProperty(process, "platform", platform);
			await kernel.shutdown();
		}
	}, 15_000);
});
