import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createServer, type Server, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { ompLoginMarker, setLinkedAccountIds } from "./accounts";
import { provider } from "./cli";

const workerRegistry = Symbol.for("omp.antigravity.worker.agents");
const workerHost = globalThis as typeof globalThis & { [workerRegistry]?: Set<string> };
const workerAgents = (workerHost[workerRegistry] ??= new Set<string>());

export function isWorkerAgentId(id: string) {
	return workerAgents.has(id);
}

function syncLinked(ctx: ExtensionContext, sessionId: string) {
	try {
		const storage = ctx.modelRegistry.authStorage;
		const rows = storage.credentials.list(provider).filter(entry => entry.credential.type === "oauth");
		const linked = rows
			.map(entry => (entry.credential.type === "oauth" ? entry.credential.accountId : undefined))
			.filter((id): id is string => typeof id === "string" && id.length > 0);
		let resolved = linked.length ? linked : existsSync(ompLoginMarker) ? [] : undefined;
		if (storage.sessions) {
			const permitted = rows
				.filter(entry => storage.sessions.permits(provider, sessionId, entry.id))
				.map(entry => (entry.credential.type === "oauth" ? entry.credential.accountId : undefined))
				.filter((id): id is string => typeof id === "string" && id.length > 0);
			if (permitted.length) resolved = permitted;
			else if (linked.length) resolved = existsSync(ompLoginMarker) ? [] : resolved;
		}
		setLinkedAccountIds(resolved);
	} catch {}
}

// One private connection per run. No process scanning, old metadata replay or model call.
async function attach(ctx: ExtensionContext, socket: Socket) {
	const lines = createInterface({ input: socket, crlfDelay: Infinity });
	const input = lines[Symbol.asyncIterator]();
	const receive = async () => {
		const { value, done } = await input.next();
		if (done || !value || value.length > 8192) throw new Error("agy-worker disconnected or sent an invalid message.");
		return JSON.parse(value);
	};
	socket.on("error", () => lines.close());
	socket.setTimeout(10000, () => socket.destroy());
	const { name, model } = await receive();
	if (!ctx.startAgent || typeof name !== "string" || !/^[\w.-]+$/.test(name) || typeof model !== "string") {
		throw new Error("Invalid agy-worker identity.");
	}
	syncLinked(ctx, ctx.sessionManager.getSessionId());
	const started = await ctx.startAgent(
		{ name, agent: "agy-worker", model, task: `agy-worker.sh ${name}`, description: name },
		async agent => {
			socket.setTimeout(0);
			const abort = () => socket.end(agent.isShutdown() ? "" : "X");
			agent.signal.addEventListener("abort", abort, { once: true });
			try {
				socket.write(`agent://${agent.id}\n`);
				agent.setActivity(`agy · ${model}`);
				const report = await receive();
				const ok = report.status === "ok" && report.rc === 0 && report.bytes > 0 && Boolean(report.result);
				const status = report.status === "ok" && !ok ? "empty-result" : report.status;
				const text = [`${name}: ${status} (rc=${report.rc})`, report.result, report.meta, report.log]
					.filter(Boolean)
					.join("\n");
				agent.setActivity(`${status} · rc=${report.rc}`);
				agent.append({
					role: "toolResult",
					toolName: `agy-worker.sh · ${status} (rc=${report.rc})`,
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
	let owner: string | undefined;
	function stop() {
		server?.close();
		server = undefined;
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
			void attach(ctx, socket).catch(error => {
				if (socket.writable) socket.end(`Agent Hub: ${String(error).split("\n")[0]}\n`);
				ctx.ui.notify(`agy-worker: ${String(error)}`, "error");
			});
		});
		server.on("error", error => ctx.ui.notify(`Agent Hub: ${error.message}`, "error"));
		server.listen(path).unref();
	}
	pi.on("session_start", (_, ctx) => listen(ctx));
	pi.on("session_switch", (_, ctx) => listen(ctx));
	pi.on("session_shutdown", stop);
}
