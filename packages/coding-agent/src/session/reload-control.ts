import * as fs from "node:fs";
import * as path from "node:path";
import { IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getActiveProfile, getAgentDir, isEnoent, isFsError, logger, toError } from "@oh-my-pi/pi-utils";
import { cfgTaskCrossInstance } from "../task/settings";
import type { AgentSession } from "./agent-session";
import type { ExtensionReloadResult } from "../extensibility/extensions/runner";

// The native local transport checks peer credentials on both ends. No TCP,
// caller-supplied paths, session identities, commands or prompt text cross it.
const framing = { framing: "lines", maxFrameBytes: 256 } as const;
const timeoutMs = 10_000;
const marker = /^(\d+)-([0-9a-f-]{36})\.ready$/;
const replies = ["applied", "queued", "failed", "unsupported"] as const;
type Reply = (typeof replies)[number];
interface Report {
	pid: number;
	status: Reply | "unconfirmed";
}

async function registry(): Promise<string> {
	const dir = path.join(
		getAgentDir(),
		"run",
		"reload",
		getActiveProfile() ? `profile-${getActiveProfile()}` : "default",
	);
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	const stat = await fs.promises.lstat(dir);
	if (
		!stat.isDirectory() ||
		(process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o077))
	) {
		throw new Error("Session reload requires a private, user-owned registry directory");
	}
	return dir;
}

/** Register only main hosts that can run their usual /reload without submitting editor input. */
export async function listenForSessionReload(
	session: AgentSession,
	reload: () => Promise<ExtensionReloadResult | null>,
	closing: () => boolean,
	hasDialog: () => boolean,
): Promise<void> {
	if (session.agentKind === "sub" || !cfgTaskCrossInstance.get(session.settings)) return;
	try {
		const dir = await registry();
		const key = `${process.pid}-${crypto.randomUUID()}`;
		const ready = path.join(dir, `${key}.ready`);
		const endpoint = ipcEndpoint(dir, key);
		const clients = new Set<IpcConnection>();
		let stopped = false;
		const unavailable = () =>
			stopped || session.isDisposed || closing() || !cfgTaskCrossInstance.get(session.settings);
		// An extension can open a dialog outside a model turn. Wait outside the
		// submission gate so the user's answer can still make progress.
		const blocked = () => hasDialog() || session.isCompacting;
		let waiting = false;
		const apply = async (id: string): Promise<Reply> => {
			const stale = () => unavailable() || session.sessionManager.getSessionId() !== id;
			try {
				if (blocked()) {
					waiting = true;
					try {
						while (blocked() && !stale()) await Bun.sleep(200);
					} finally {
						waiting = false;
					}
				}
				if (stale()) return "failed";
				const outcome = await session.reloadAll(async () => {
					if (stale() || blocked()) throw new Error("Session changed or awaiting input");
					return reload();
				});
				if (!stale() && !outcome.errors.length) return "applied";
				logger.warn("Session reload did not fully apply", { errors: outcome.errors.length });
			} catch (error) {
				logger.warn("Session reload failed", { error: toError(error).message });
			}
			return "failed";
		};
		const server = await IpcServer.listen(endpoint, framing, conn => {
			if (stopped) {
				conn.destroy();
				return;
			}
			clients.add(conn);
			let handled = false;
			const timer = setTimeout(() => conn.destroy(), timeoutMs);
			timer.unref();
			const respond = (reply: Reply) => {
				if (!clients.has(conn)) return;
				conn.send(reply);
				conn.end();
			};
			conn.start(
				line => {
					if (handled) return;
					handled = true;
					if (line !== `reload-v1 ${key}` || unavailable()) return respond("unsupported");
					if (waiting) return respond("queued");
					const queued = session.reloadWouldWait || blocked();
					const result = apply(session.sessionManager.getSessionId());
					if (queued) respond("queued");
					else void result.then(respond);
				},
				() => {
					clearTimeout(timer);
					clients.delete(conn);
				},
			);
		});
		server.unref();
		// Each publication owns a unique endpoint, including after PID reuse.
		const remove = () => {
			for (const file of process.platform === "win32" ? [ready] : [ready, endpoint, `${endpoint}.bind.lock`]) {
				try {
					fs.unlinkSync(file);
				} catch (error) {
					if (!isEnoent(error))
						logger.debug("Could not withdraw session reload endpoint", { error: toError(error).message });
				}
			}
		};
		const stop = () => {
			stopped = true;
			for (const client of clients) client.destroy();
			void server
				.close()
				.catch(error => logger.warn("Session reload shutdown failed", { error: toError(error).message }))
				.finally(() => {
					process.off("exit", remove);
					remove();
				});
		};
		try {
			await fs.promises.writeFile(ready, "", { flag: "wx", mode: 0o600 });
		} catch (error) {
			stop();
			throw error;
		}
		if (unavailable()) return stop();
		process.once("exit", remove);
		session.addDisposer(stop);
	} catch (error) {
		logger.warn("Session reload unavailable", { error: toError(error).message });
	}
}

async function request(dir: string, name: string, pid: number): Promise<Report | undefined> {
	const key = name.slice(0, -".ready".length);
	let conn: IpcConnection;
	try {
		conn = await IpcConnection.connect(ipcEndpoint(dir, key), { ...framing, timeoutMs });
	} catch (error) {
		if (isEnoent(error) || (isFsError(error) && error.code === "ECONNREFUSED")) {
			// A crashed process cannot reclaim this generation. Never retry a sent request.
			await fs.promises.rm(path.join(dir, name), { force: true });
			return;
		}
		return { pid, status: "failed" };
	}
	const { promise, resolve } = Promise.withResolvers<Report>();
	const timer = setTimeout(() => conn.destroy(), timeoutMs);
	conn.start(
		line => resolve({ pid, status: replies.find(value => value === line) ?? "unsupported" }),
		() => resolve({ pid, status: "unconfirmed" }),
	);
	conn.send(`reload-v1 ${key}`);
	try {
		return await promise;
	} finally {
		clearTimeout(timer);
		conn.destroy();
	}
}

/** One snapshot, with no request left on disk for future sessions to act on. */
export async function reloadSessions(): Promise<Report[]> {
	const dir = await registry();
	const requests: Promise<Report | undefined>[] = [];
	for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
		const match = marker.exec(entry.name);
		if (match && entry.isFile()) requests.push(request(dir, entry.name, Number(match[1])));
	}
	const results = await Promise.all(requests);
	return results.filter(result => result !== undefined).sort((a, b) => a.pid - b.pid);
}
