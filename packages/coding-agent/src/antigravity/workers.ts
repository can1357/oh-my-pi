import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createServer, type Server, type Socket } from "node:net";

const workerRegistry = Symbol.for("omp.antigravity.worker.agents");
const workerHost = globalThis as typeof globalThis & { [workerRegistry]?: Set<string> };
const workerAgents = (workerHost[workerRegistry] ??= new Set<string>());
const MAX_LINE_BYTES = 8192;
type LineWaiter = {
	resolve(value: string): void;
	reject(error: Error): void;
	timer?: ReturnType<typeof setTimeout>;
};

export function isWorkerAgentId(id: string) {
	return workerAgents.has(id);
}

class SocketLines {
	#socket: Socket;
	#decoder = new TextDecoder();
	#buffer = "";
	#lines: string[] = [];
	#error: Error | undefined;
	#closed = false;
	#waiter: LineWaiter | undefined;

	constructor(socket: Socket) {
		this.#socket = socket;
		socket.on("data", this.#onData);
		socket.on("error", this.#onError);
		socket.on("close", this.#onClose);
	}

	#onData = (chunk: Uint8Array) => {
		if (this.#closed) return;
		this.#buffer += this.#decoder.decode(chunk, { stream: true });
		while (true) {
			const newline = this.#buffer.indexOf("\n");
			if (newline < 0) break;
			this.#lines.push(this.#buffer.slice(0, newline).replace(/\r$/, ""));
			this.#buffer = this.#buffer.slice(newline + 1);
			this.#settle();
		}
		if (Buffer.byteLength(this.#buffer, "utf8") > MAX_LINE_BYTES) {
			this.#fail(new Error("agy-worker sent an oversized line."));
		}
	};

	#onError = (error: Error) => this.#fail(error);
	#onClose = () => this.#fail(new Error("agy-worker disconnected."));

	#settle() {
		if (!this.#lines.length || !this.#waiter) return;
		const waiter = this.#waiter;
		this.#waiter = undefined;
		clearTimeout(waiter.timer as ReturnType<typeof setTimeout> | undefined);
		waiter.resolve(this.#lines.shift()!);
	}

	#fail(error: Error) {
		if (this.#closed) return;
		this.#error ??= error;
		this.#settle();
		const waiter = this.#waiter;
		this.#waiter = undefined;
		if (waiter) {
			clearTimeout(waiter.timer as ReturnType<typeof setTimeout> | undefined);
			waiter.reject(this.#error);
		}
		if (!this.#lines.length) this.close();
	}

	next(timeoutMs: number): Promise<string> {
		if (this.#lines.length) return Promise.resolve(this.#lines.shift()!);
		if (this.#error) return Promise.reject(this.#error);
		if (this.#closed) return Promise.reject(new Error("agy-worker disconnected."));
		const result = Promise.withResolvers<string>();
		const waiter: LineWaiter = result;
		if (timeoutMs > 0) {
			waiter.timer = setTimeout(() => {
				if (this.#waiter === waiter) {
					this.#waiter = undefined;
					this.#fail(new Error("agy-worker timed out."));
				}
			}, timeoutMs);
		}
		this.#waiter = waiter;
		return result.promise;
	}

	close() {
		if (this.#closed) return;
		this.#closed = true;
		this.#socket.off("data", this.#onData);
		this.#socket.off("error", this.#onError);
		this.#socket.off("close", this.#onClose);
		const waiter = this.#waiter;
		this.#waiter = undefined;
		if (waiter) {
			clearTimeout(waiter.timer as ReturnType<typeof setTimeout> | undefined);
			waiter.reject(this.#error ?? new Error("agy-worker disconnected."));
		}
	}
}

// One private connection per run. No process scanning, old metadata replay or model call.
async function attach(ctx: ExtensionContext, socket: Socket, capturedSession: string) {
	const lines = new SocketLines(socket);
	const receive = async (timeoutMs: number) => {
		const value = await lines.next(timeoutMs);
		if (value.length > MAX_LINE_BYTES) throw new Error("agy-worker sent an invalid message.");
		try {
			const parsed: unknown = JSON.parse(value);
			return parsed;
		} catch {
			throw new Error("agy-worker sent an invalid message.");
		}
	};
	const handshake = await receive(10_000);
	const record = isRecord(handshake) ? handshake : {};
	const { name, model } = record;
	if (!ctx.startAgent || typeof name !== "string" || !/^[\w.-]+$/.test(name) || typeof model !== "string") {
		throw new Error("Invalid agy-worker identity.");
	}
	if (ctx.sessionManager.getSessionId() !== capturedSession) {
		throw new Error("agy-worker connection no longer belongs to this session.");
	}
	const started = await ctx.startAgent(
		{ name, agent: "agy-worker", model, task: `agy-worker.sh ${name}`, description: name },
		async agent => {
			const abort = () => socket.end(agent.isShutdown() ? "" : "X");
			agent.signal.addEventListener("abort", abort, { once: true });
			try {
				socket.write(`agent://${agent.id}\n`);
				agent.setActivity(`agy · ${model}`);
				const report = await receive(0);
				if (ctx.sessionManager.getSessionId() !== capturedSession) {
					throw new Error("agy-worker connection no longer belongs to this session.");
				}
				const reportRecord = isRecord(report) ? report : {};
				const statusValue = typeof reportRecord.status === "string" ? reportRecord.status : "failed";
				const rc = typeof reportRecord.rc === "number" ? reportRecord.rc : 1;
				const bytes = typeof reportRecord.bytes === "number" ? reportRecord.bytes : 0;
				const result = typeof reportRecord.result === "string" ? reportRecord.result : "";
				const meta = typeof reportRecord.meta === "string" ? reportRecord.meta : "";
				const log = typeof reportRecord.log === "string" ? reportRecord.log : "";
				const ok = statusValue === "ok" && rc === 0 && bytes > 0 && Boolean(result);
				const status = statusValue === "ok" && !ok ? "empty-result" : statusValue;
				const text = [`${name}: ${status} (rc=${rc})`, result, meta, log].filter(Boolean).join("\n");
				agent.setActivity(`${status} · rc=${rc}`);
				agent.append({
					role: "toolResult",
					toolName: `agy-worker.sh · ${status} (rc=${rc})`,
					toolCallId: agent.id,
					timestamp: Date.now(),
					isError: !ok,
					content: [{ type: "text", text }],
				});
				if (!ok) throw new Error(text);
				return text;
			} catch (error) {
				if (!agent.signal.aborted)
					agent.setActivity((error instanceof Error ? error.message : String(error)).split("\n")[0]);
				throw error;
			} finally {
				agent.signal.removeEventListener("abort", abort);
				lines.close();
				if (!socket.writableEnded) socket.end();
			}
		},
	);
	workerAgents.add(started.id);
	workerAgents.add(started.jobId);
}

export function installWorkerHub(pi: ExtensionAPI) {
	let server: Server | undefined;
	let sockets = new Set<Socket>();
	let owner: string | undefined;
	function stop() {
		server?.close();
		server = undefined;
		for (const socket of sockets) socket.destroy();
		sockets = new Set();
		owner = undefined;
	}
	function listen(ctx: ExtensionContext) {
		if (process.platform !== "linux" || !ctx.startAgent || ctx.agent.kind !== "main" || ctx.mode !== "tui") return;
		const session = ctx.sessionManager.getSessionId();
		if (owner === session) return;
		stop();
		owner = session;
		const path = `/run/user/${process.getuid!()}/omp-agy-${process.pid}.${session}.sock`;
		server = createServer(socket => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			void attach(ctx, socket, session).catch(error => {
				if (socket.writable) socket.end(`Agent Hub: ${String(error).split("\n")[0]}\n`);
				ctx.ui.notify(`agy-worker: ${String(error)}`, "error");
			});
		});
		server.on("error", error => {
			sockets.clear();
			ctx.ui.notify(`Agent Hub: ${error.message}`, "error");
		});
		server.listen(path).unref();
	}
	pi.on("session_start", (_, ctx) => listen(ctx));
	pi.on("session_switch", (_, ctx) => listen(ctx));
	pi.on("session_shutdown", stop);
}
