import { describe, expect, it, vi } from "bun:test";
import type { Socket } from "bun";
import { createAbortError } from "@oh-my-pi/pi-coding-agent/eval/kernel-base";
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
			});
			expect(await preTimedOut).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: true,
				kernelKilled: false,
			});
			expect(await abortedQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: false,
				kernelKilled: false,
			});
			expect(await idleTimedOutQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: true,
				kernelKilled: false,
			});
			expect(await timedOutQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: true,
				kernelKilled: false,
			});
			expect(firstTrailingSettled).toBe(false);
			expect(interruptSpy).not.toHaveBeenCalled();
			expect(kernel.isAlive()).toBe(true);

			peer.end("1");
			peer = undefined;
			expect(await blocker).toMatchObject({ status: "ok", cancelled: false });
			expect(await firstTrailing).toMatchObject({ status: "ok", cancelled: false });
			expect(await secondTrailing).toMatchObject({ status: "ok", cancelled: false });
			expect(await kernel.execute("assert kept == 83")).toMatchObject({ status: "ok", cancelled: false });
		} finally {
			peer?.end();
			gate.stop();
			Object.defineProperty(process, "platform", platform);
			await kernel.shutdown();
		}
	}, 15_000);

	it("settles queued Windows cells with kernelKilled when the kernel shuts down mid-cell", async () => {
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
			const blocker = kernel.execute(gate.code);
			peer = await gate.connected;
			const queued = kernel.execute("kept = 1");

			Object.defineProperty(process, "platform", platform);
			await kernel.shutdown();

			expect(await blocker).toMatchObject({ status: "error", cancelled: true, kernelKilled: true });
			expect(await queued).toMatchObject({ status: "error", cancelled: true, kernelKilled: true });
		} finally {
			peer?.end();
			gate.stop();
			Object.defineProperty(process, "platform", platform);
			await kernel.shutdown();
		}
	}, 15_000);
});
