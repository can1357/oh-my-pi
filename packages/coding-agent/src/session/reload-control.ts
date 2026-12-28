import * as fs from "node:fs";
import * as path from "node:path";
import { IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getActiveProfile, getAgentDir, isEnoent, isFsError, logger, toError } from "@oh-my-pi/pi-utils";
import { sanitizeErrorLine } from "../modes/view-model/chrome/error-block";
import { cfgTaskCrossInstance } from "../task/settings";
import type { AgentSession } from "./agent-session";
import { cfgSessionAllowCrossInstanceReload } from "./settings";
import type { ExtensionReloadResult } from "../extensibility/extensions/runner";

// The native local transport checks peer credentials on both ends. No TCP,
// caller-supplied paths, session identities, commands or prompt text cross it.
const framing = { framing: "lines", maxFrameBytes: 256 } as const;
const handshakeMs = 10_000;
// A session_start hook alone may take 30 seconds. Bound the full swap separately.
const completionMs = 60_000;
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

// Publication keys are unique even across PID reuse. A crashed host leaves
// the same files behind as an exit without an explicit server close.
function removePublication(ready: string, endpoint: string): void {
	for (const file of process.platform === "win32" ? [ready] : [ready, endpoint, `${endpoint}.bind.lock`]) {
		try {
			fs.unlinkSync(file);
		} catch (error) {
			if (!isEnoent(error))
				logger.debug("Could not withdraw session reload endpoint", { error: toError(error).message });
		}
	}
}

/** Register only main hosts that can run their usual /reload without submitting editor input. */
export async function listenForSessionReload(
	session: AgentSession,
	reload: () => Promise<ExtensionReloadResult | null>,
	closing: () => boolean,
	hostBusy: () => boolean,
): Promise<void> {
	// A project may disable cross-instance work, but cannot authorize it.
	const permitted = () => {
		const operator = session.settings.grantAuthority();
		return (
			cfgSessionAllowCrossInstanceReload.get(operator) &&
			cfgTaskCrossInstance.get(operator) &&
			cfgTaskCrossInstance.get(session.settings)
		);
	};
	if (session.agentKind === "sub" || !permitted()) return;
	try {
		const dir = await registry();
		const key = `${process.pid}-${crypto.randomUUID()}`;
		const ready = path.join(dir, `${key}.ready`);
		const endpoint = ipcEndpoint(dir, key);
		const clients = new Set<IpcConnection>();
		let stopped = false;
		const unavailable = () => stopped || session.isDisposed || closing() || !permitted();
		// The publication belongs to the host, not the transcript that happened
		// to be open on receipt. A switch or a late dialog delays the same request.
		const blocked = () =>
			hostBusy() || session.isCompacting || session.isBackgroundCompacting || session.isSessionTransitioning;
		const apply = async (): Promise<Reply> => {
			try {
				const outcome = await session.reloadAll(reload, true, () => {
					if (unavailable()) return "cancel";
					return blocked() ? Bun.sleep(200) : undefined;
				});
				if (unavailable()) return "unsupported";
				if (!outcome.errors.length) return "applied";
				for (const { path, error } of outcome.errors) logger.warn("Session reload failed", { path, error });
				const first = outcome.errors[0];
				session.emitNotice(
					"warning",
					sanitizeErrorLine(`Reload failed for ${path.basename(first.path)}: ${first.error}`),
					"session-reload",
				);
			} catch (error) {
				const message = toError(error).message;
				logger.warn("Session reload failed", { error: message });
				if (!unavailable())
					session.emitNotice("warning", sanitizeErrorLine(`Session reload failed: ${message}`), "session-reload");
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
			let timer = setTimeout(() => conn.destroy(), handshakeMs);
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
					const queued = session.reloadWouldWait || blocked();
					const result = apply();
					if (queued) return respond("queued");
					clearTimeout(timer);
					timer = setTimeout(() => conn.destroy(), completionMs);
					timer.unref();
					conn.send("accepted");
					void result.then(respond);
				},
				() => {
					clearTimeout(timer);
					clients.delete(conn);
				},
			);
		});
		server.unref();
		const remove = () => removePublication(ready, endpoint);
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
	const endpoint = ipcEndpoint(dir, key);
	let conn: IpcConnection;
	try {
		conn = await IpcConnection.connect(endpoint, { ...framing, timeoutMs: handshakeMs });
	} catch (error) {
		if (isEnoent(error) || (isFsError(error) && error.code === "ECONNREFUSED")) {
			// A crashed process cannot reclaim this generation. Never retry a sent request.
			removePublication(path.join(dir, name), endpoint);
			return;
		}
		return { pid, status: "failed" };
	}
	const { promise, resolve } = Promise.withResolvers<Report>();
	let timer = setTimeout(() => conn.destroy(), handshakeMs);
	let accepted = false;
	conn.start(
		line => {
			if (!accepted && line === "accepted") {
				accepted = true;
				clearTimeout(timer);
				timer = setTimeout(() => conn.destroy(), completionMs);
				return;
			}
			resolve({ pid, status: replies.find(value => value === line) ?? "unsupported" });
		},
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
