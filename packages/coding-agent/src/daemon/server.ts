/**
 * The single per-user omp daemon process (`__omp_worker_daemon`): one
 * control listener with hello/token auth, dispatch into the {@link UnitTable},
 * raw tunnels after `attach`, board/completion fan-out, a local touch broker,
 * idle exit, and in-place re-exec into a newer client's build on `upgrade`.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs/promises";
import { execReplace, FileLock, type IpcConnection, IpcServer, TouchBroker } from "@oh-my-pi/pi-natives";
import {
	errorMessage,
	isEnoent,
	isRecord,
	logger,
	MAX_TIMER_DELAY_MS,
	postmortem,
	setProcessName,
	withTimeout,
} from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "./build";
import { processStartTime } from "./children";
import { liveHandover } from "./launch";
import type { ModuleClient, ModuleTunnel } from "./module";
import { DAEMON_MODULES } from "./modules";
import {
	daemonDbPath,
	daemonDir,
	daemonEndpoint,
	daemonHandoverPath,
	daemonLaunchClaimPath,
	daemonLockPath,
	daemonStartFailurePath,
	daemonTcpAddress,
	daemonTokenPath,
	daemonTouchEndpoint,
} from "./paths";
import {
	compareDaemonBuilds,
	DAEMON_IDLE_EXIT_GRACE_ENV,
	DAEMON_IDLE_EXIT_GRACE_MS,
	DAEMON_PROTOCOL_VERSION,
	DAEMON_RESUME_ENV,
	DAEMON_RESUME_LEASE_GRACE_ENV,
	DAEMON_RESUME_LEASE_GRACE_MS,
	DAEMON_WORKER_ARG,
	type DaemonEvent,
	type DaemonHello,
	type DaemonOp,
	type DaemonRequest,
	type DaemonResults,
	type DaemonWelcome,
	graceMsFromEnv,
} from "./protocol";
import { DaemonStartError, recordStartFailure } from "./start-failure";
import { DaemonStore } from "./store";
import { type UnitConnection, UnitTable } from "./units";

/** Control lines carry whole launch environments; tunnels are unframed. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const LISTEN_OPTIONS = { framing: "lines", maxFrameBytes: MAX_FRAME_BYTES } as const;
/** How long a re-exec'd image (or one whose exec failed) retries for the lock a stepping-aside daemon briefly holds. */
const LOCK_HANDOVER_TIMEOUT_MS = 10_000;
/** Minimum idle wait for a fresh daemon before its first client connects, so the spawner still dialling can land. */
const STARTUP_IDLE_GRACE_MS = 3_000;
/** How long a replacement lets queued replies (the `upgrade` answer among them) reach their clients. */
const REPLACE_DRAIN_MS = 1_000;
/**
 * Longest an accepted upgrade may take to reach its exec; past it the daemon exits. A step that never
 * settles (a module that does not dispose, a child that does not pause) would otherwise leave it refusing
 * every request as restarting while it keeps the lock and endpoint from any successor.
 */
const REPLACE_TIMEOUT_MS = 30_000;

/** Daemon side of one tunnelled connection. */
class ConnectionTunnel implements ModuleTunnel {
	readonly client: ModuleClient;
	readonly #connection: IpcConnection;
	#pending: Uint8Array[] = [];
	#onData: ((chunk: Uint8Array) => void) | undefined;
	#onClose: (() => void) | undefined;
	#closed = false;

	constructor(client: ModuleClient, connection: IpcConnection) {
		this.client = client;
		this.#connection = connection;
	}

	push(chunk: Uint8Array): void {
		if (this.#onData) this.#onData(chunk);
		else this.#pending.push(chunk);
	}

	ended(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#onClose?.();
	}

	send(data: string | Uint8Array): boolean {
		return this.#connection.send(data);
	}

	drained(): Promise<void> {
		return this.#connection.drained();
	}

	start(onData: (chunk: Uint8Array) => void, onClose: () => void): void {
		if (this.#onData) throw new Error("Tunnel already started");
		this.#onData = onData;
		this.#onClose = onClose;
		const pending = this.#pending;
		this.#pending = [];
		for (const chunk of pending) onData(chunk);
		if (this.#closed) onClose();
	}

	close(): void {
		this.#connection.end();
		// The peer may keep its write half open; the unit's close handler must not wait for it.
		queueMicrotask(() => this.ended());
	}
}

/** One accepted connection. */
class DaemonConnection implements UnitConnection {
	readonly connection: IpcConnection;
	client: ModuleClient;
	hello: DaemonHello | undefined;
	/** Set once the connection became a tunnel; control lines are no longer read or written. */
	tunnel: ConnectionTunnel | undefined;
	readonly inFlight = new Map<string, AbortController>();

	constructor(connection: IpcConnection) {
		this.connection = connection;
		this.client = { connectionId: crypto.randomUUID(), pid: 0, build: "" };
	}

	get closed(): boolean {
		return this.connection.closed;
	}

	send(event: DaemonEvent): void {
		if (this.tunnel || this.connection.closed) return;
		this.connection.send(JSON.stringify(event));
	}
}

/** Whether a thrown lookup error means the uid has no user record (libuv `uv_os_get_passwd` surfaces a missing uid as ENOENT). Bun/Node wrap it as `ERR_SYSTEM_ERROR` with `errno` -2 and `info.code` ENOENT, so any ENOENT signal wins; a present non-`ERR_SYSTEM_ERROR` code vetoes first, and the message is the fallback when no code decides. */
function isMissingUserError(error: unknown): boolean {
	const record =
		typeof error === "object" && error !== null
			? (error as { code?: unknown; errno?: unknown; info?: { code?: unknown } })
			: undefined;
	if (record?.code === "ENOENT" || record?.info?.code === "ENOENT" || record?.errno === -2) return true;
	if (typeof record?.code === "string" && record.code !== "" && record.code !== "ERR_SYSTEM_ERROR") return false;
	return /ENOENT|no user exists/i.test(errorMessage(error));
}

/** The error proving the login session stale, or `undefined` when the session is live (or the failure is not a missing user). */
function macLoginSessionStaleError(
	platform: string = process.platform,
	userInfo: () => unknown = lookupCurrentUserPasswd,
): unknown {
	if (platform !== "darwin") return undefined;
	try {
		userInfo();
		return undefined;
	} catch (error) {
		return isMissingUserError(error) ? error : undefined;
	}
}

/**
 * Whether the passwd database has an entry for `uid`, asked of `getpwuid_r(3)` directly.
 *
 * Bun's `os.userInfo()` cannot answer this for a stale daemon: it builds the result from the
 * startup snapshot of `USER`/`SHELL`/`HOME` (and `getuid()`/`getgid()`) and only consults the
 * passwd database when `homedir()` comes back empty \u2014 a logged-out daemon keeps the snapshot, so
 * the lookup succeeds with the dead session's values and never throws (verified on Bun 1.4.4:
 * `HOME=/tmp/h1 USER=u1 bun -e os.userInfo()` returned the fake user, and mutating `process.env`
 * after startup did not change the snapshot, so clearing the variables in-process is inert).
 * `getpwuid_r` has no env shortcut. Any failure to even ask \u2014 no FFI, no libSystem \u2014 answers
 * `true` (assume an entry): a broken probe must never read as a dead login session.
 */
/** ERANGE from `getpwuid_r`: the string buffer was too small; retry larger. */
const GETPWUID_R_ERANGE = 34;

/**
 * Map `getpwuid_r` attempts to whether a passwd entry exists. Only rc 0 with a null result
 * counts as missing; ERANGE retries with the next buffer size, and any other rc (for example
 * a transient Directory Services error, which also leaves `*result` null), or ERANGE on every
 * attempt, fails open (`true`): a broken probe must never read as a dead login session.
 */
export function passwdEntryExistsFromGetpwuidR(
	lookup: (bufSize: number) => { rc: number; resultNonNull: boolean },
): boolean {
	for (const bufSize of [1024, 4096]) {
		const { rc, resultNonNull } = lookup(bufSize);
		if (rc === GETPWUID_R_ERANGE) continue;
		return rc === 0 ? resultNonNull : true;
	}
	return true;
}

export function darwinPasswdEntryExists(uid: number): boolean {
	try {
		const lib = dlopen("libSystem.B.dylib", {
			getpwuid_r: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
		});
		// `passwd` is 72 bytes on darwin; 128 leaves slack. `result` receives the populated struct's
		// address, or null when the uid has no entry.
		try {
			return passwdEntryExistsFromGetpwuidR(bufSize => {
				const pwd = new ArrayBuffer(128);
				const buf = new ArrayBuffer(bufSize);
				const result = new ArrayBuffer(8);
				const rc = lib.symbols.getpwuid_r(uid, ptr(pwd), ptr(buf), bufSize, ptr(result));
				return { rc, resultNonNull: new BigInt64Array(result)[0] !== 0n };
			});
		} finally {
			lib.close();
		}
	} catch {
		return true;
	}
}

/** Throw when this process's uid has no passwd entry, mirroring Node's `os.userInfo()` failure. */
function lookupCurrentUserPasswd(): void {
	const uid = process.getuid?.();
	if (uid !== undefined && !darwinPasswdEntryExists(uid)) throw new Error(`No user exists for uid ${uid}`);
}

/**
 * Whether a macOS broker's login session has ended: after GUI logout the daemon outlives its audit
 * session and the passwd lookup for its uid fails (`No user exists for uid 501`), so jobs it spawns
 * run in a dead session. Only darwin, and only a not-found lookup, counts; every other platform, a
 * live session, and any other lookup failure keep serving. The lookup is a parameter so the failing
 * case is provable without a real logout. The default lookup goes straight to `getpwuid_r` (see
 * {@link darwinPasswdEntryExists}) and throws only on rc 0 with a null result (no passwd entry):
 * under Bun, `os.userInfo()` may never throw for a stale daemon because it answers from the env
 * snapshot the daemon started with, and any other `getpwuid_r` rc fails open.
 */
export function macLoginSessionStale(
	platform: string = process.platform,
	userInfo: () => unknown = lookupCurrentUserPasswd,
): boolean {
	return macLoginSessionStaleError(platform, userInfo) !== undefined;
}

function parseHello(line: string): DaemonHello {
	const value: unknown = JSON.parse(line);
	if (!isRecord(value) || typeof value.v !== "number" || typeof value.token !== "string" || !isRecord(value.client)) {
		throw new Error("Malformed daemon hello");
	}
	const client = value.client;
	if (
		typeof client.pid !== "number" ||
		typeof client.build !== "string" ||
		!Array.isArray(client.exe) ||
		!client.exe.every(part => typeof part === "string")
	) {
		throw new Error("Malformed daemon hello client");
	}
	return value as unknown as DaemonHello;
}

function parseRequest(value: unknown): DaemonRequest {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.op !== "string") {
		throw new Error("Malformed daemon request");
	}
	return value as unknown as DaemonRequest;
}

async function readOrCreateToken(): Promise<string> {
	const tokenPath = daemonTokenPath();
	try {
		const token = (await fs.readFile(tokenPath, "utf8")).trim();
		if (token) return token;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
	try {
		await fs.writeFile(tokenPath, token, { mode: 0o600, flag: "wx" });
		return token;
	} catch (error) {
		// A client wrote it concurrently: theirs wins.
		const existing = (await fs.readFile(tokenPath, "utf8")).trim();
		if (existing) return existing;
		throw error;
	}
}

class Daemon {
	readonly #token: string;
	#lock: FileLock;
	readonly #store: DaemonStore;
	readonly #units: UnitTable;
	readonly #idleExitGraceMs: number;
	readonly #startupIdleGraceMs: number;
	readonly #startedAt = Date.now();
	/** A client has connected since startup; until one does, the startup wait below applies. */
	#servedClient = false;
	readonly #connections = new Set<DaemonConnection>();
	readonly #finished = Promise.withResolvers<void>();
	#server: IpcServer | undefined;
	#touch: TouchBroker | undefined;
	#idleTimer: NodeJS.Timeout | undefined;
	/** `upgrade` or `shutdown` began: new requests are rejected. */
	#closing = false;
	#shutdown: Promise<void> | undefined;

	constructor(
		token: string,
		lock: FileLock,
		store: DaemonStore,
		resumed: boolean,
		leaseGraceMs: number,
		idleExitGraceMs: number,
	) {
		this.#token = token;
		this.#lock = lock;
		this.#store = store;
		this.#idleExitGraceMs = idleExitGraceMs;
		// A resumed daemon already served a client: its re-exec was triggered by one, so the
		// startup wait (for the spawner still dialling) must not come back here. A fresh daemon
		// starts with no client, so the startup wait covers the gap before the spawner connects.
		this.#startupIdleGraceMs = Math.max(idleExitGraceMs, STARTUP_IDLE_GRACE_MS);
		this.#servedClient = resumed;
		this.#units = new UnitTable({
			store,
			modules: DAEMON_MODULES,
			resumed,
			leaseGraceMs,
			onLivenessChange: () => this.#scheduleIdleExit(),
		});
	}

	/** Start the units and listen; rejects when the daemon cannot serve. */
	async start(): Promise<void> {
		await this.#units.start();
		await this.#listen();
		this.#scheduleIdleExit();
	}

	/** Settles once the daemon has shut down or replaced itself. */
	get finished(): Promise<void> {
		return this.#finished.promise;
	}

	async #listen(): Promise<void> {
		const tcp = daemonTcpAddress();
		// A successful control handshake also signals that the local touch endpoint is ready.
		this.#touch = await TouchBroker.listen(daemonTouchEndpoint(), this.#token, () => this.#scheduleIdleExit());
		const accept = (connection: IpcConnection): void => this.#accept(connection);
		this.#server = tcp
			? await IpcServer.listenTcp(tcp.host, tcp.port, LISTEN_OPTIONS, accept)
			: await IpcServer.listen(daemonEndpoint(), LISTEN_OPTIONS, accept);
		logger.debug("omp daemon listening", { pid: process.pid, build: daemonBuildId(), tcp });
	}

	/** Stop every non-detached unit, close everything, and let the process exit. */
	shutdown(): Promise<void> {
		this.#shutdown ??= (async () => {
			this.#closing = true;
			this.#touch?.stopAccepting();
			clearTimeout(this.#idleTimer);
			this.#idleTimer = undefined;
			try {
				await this.#units.shutdown();
			} catch (error) {
				logger.error("Daemon unit shutdown failed", { error: errorMessage(error) });
			}
			await this.#closeTransport();
			this.#store.close();
			this.#lock.release();
			this.#finished.resolve();
		})();
		return this.#shutdown;
	}

	async #closeTransport(): Promise<void> {
		await this.#server?.close();
		this.#server = undefined;
		await this.#touch?.close();
		this.#touch = undefined;
		for (const connection of this.#connections) connection.connection.destroy();
		this.#connections.clear();
	}

	/**
	 * Exit instead of serving when the macOS login session ended (#19668). `shutdown()` is memoized
	 * (`#shutdown ??=`), so firing from both `#accept` and `#onLine` still shuts down once. Returns
	 * whether the broker is stale. Deliberately not tied to spawner/parent death: surviving spawner
	 * teardown is an invariant (see client.ts breakaway spawn), only a dead login session ends it.
	 */
	#exitIfSessionStale(): boolean {
		const error = macLoginSessionStaleError();
		if (error === undefined) return false;
		const code =
			typeof error === "object" && error !== null && "code" in error
				? (error as NodeJS.ErrnoException).code
				: undefined;
		logger.warn("Daemon exiting: macOS login session has ended", {
			pid: process.pid,
			error: errorMessage(error),
			...(code !== undefined ? { code } : {}),
		});
		void this.shutdown();
		return true;
	}

	#accept(connection: IpcConnection): void {
		if (this.#exitIfSessionStale()) {
			connection.destroy();
			return;
		}
		const state = new DaemonConnection(connection);
		this.#connections.add(state);
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		connection.start(
			line => void this.#onLine(state, line),
			() => this.#onClose(state),
		);
	}

	#onClose(state: DaemonConnection): void {
		this.#connections.delete(state);
		for (const controller of state.inFlight.values()) controller.abort();
		state.inFlight.clear();
		state.tunnel?.ended();
		if (state.hello) this.#units.disconnected(state);
		this.#scheduleIdleExit();
	}

	async #onLine(state: DaemonConnection, line: string): Promise<void> {
		if (state.tunnel) return;
		// No return on stale: shutdown() sets #closing synchronously, so the line falls through to
		// the correlated shutting-down/restarting replies instead of being dropped unanswered.
		this.#exitIfSessionStale();
		if (!state.hello) {
			try {
				const hello = parseHello(line);
				if (hello.v !== DAEMON_PROTOCOL_VERSION) {
					throw new Error(`Daemon protocol ${DAEMON_PROTOCOL_VERSION} does not match client protocol ${hello.v}`);
				}
				if (hello.token !== this.#token) throw new Error("Daemon authentication failed");
				if (this.#closing) throw new Error("Daemon is shutting down");
				state.hello = hello;
				this.#servedClient = true;
				state.client = {
					connectionId: state.client.connectionId,
					pid: hello.client.pid,
					build: hello.client.build,
					session: hello.client.session,
					project: hello.client.project,
				};
				const welcome: DaemonWelcome = {
					v: DAEMON_PROTOCOL_VERSION,
					daemon: { pid: process.pid, build: daemonBuildId(), startedAt: this.#startedAt },
					caps: this.#units.caps(),
				};
				state.connection.send(JSON.stringify(welcome));
			} catch (error) {
				state.connection.send(JSON.stringify({ error: errorMessage(error) }));
				state.connection.end();
			}
			return;
		}
		let id = "unknown";
		try {
			const decoded: unknown = JSON.parse(line);
			// Correlate before validating so a request this build cannot parse still fails its caller.
			if (isRecord(decoded) && typeof decoded.id === "string") id = decoded.id;
			const request = parseRequest(decoded);
			if (this.#closing) throw new Error("Daemon is restarting");
			if (request.op === "attach") {
				await this.#attach(state, request);
				return;
			}
			const abortable = request.op === "wait" || request.op === "logs";
			const controller = abortable ? new AbortController() : undefined;
			if (controller) state.inFlight.set(id, controller);
			let result: unknown;
			try {
				result = await this.#dispatch(state, request, controller?.signal);
			} finally {
				if (controller && state.inFlight.get(id) === controller) state.inFlight.delete(id);
			}
			state.connection.send(JSON.stringify({ id, ok: true, result }));
			if (request.op === "shutdown") setTimeout(() => void this.shutdown(), 10);
			if (request.op === "upgrade" && (result as DaemonResults["upgrade"]).reexec) {
				void withTimeout(
					this.#replace(state.hello),
					REPLACE_TIMEOUT_MS,
					`Daemon replacement did not reach its exec within ${REPLACE_TIMEOUT_MS / 1000}s`,
				).catch(error => {
					logger.error("Daemon replacement failed", { error: errorMessage(error) });
					process.exit(1);
				});
			}
		} catch (error) {
			if (!state.connection.closed)
				state.connection.send(JSON.stringify({ id, ok: false, error: errorMessage(error) }));
		}
	}

	async #attach(state: DaemonConnection, request: Extract<DaemonRequest, { op: "attach" }>): Promise<void> {
		const unit = await this.#units.attachable(request.unit);
		const tunnel = new ConnectionTunnel(state.client, state.connection);
		const result: DaemonResults["attach"] = { unit };
		state.connection.send(JSON.stringify({ id: request.id, ok: true, result }));
		// Leave control mode synchronously after the reply: every later byte belongs to the unit.
		state.tunnel = tunnel;
		state.connection.upgradeRaw(chunk => tunnel.push(chunk));
		try {
			await this.#units.attach(request.unit, request.channel, tunnel);
		} catch (error) {
			logger.warn("Daemon unit rejected a tunnel", { error: errorMessage(error) });
			tunnel.close();
		}
	}

	async #dispatch(state: DaemonConnection, request: DaemonOp, signal: AbortSignal | undefined): Promise<unknown> {
		const units = this.#units;
		switch (request.op) {
			case "ping":
				return { pid: process.pid, build: daemonBuildId() } satisfies DaemonResults["ping"];
			case "list":
				return units.list(request);
			case "describe":
				return units.describe(request);
			case "watch":
				return units.watch(state);
			case "open": {
				const { op: _op, ...open } = request;
				return units.open(state, open);
			}
			case "release":
				return units.release(state, request.lease);
			case "stop":
				return units.stop(request);
			case "detach":
				return units.detach(request);
			case "restart":
				return units.restart(request);
			case "mode":
				return units.mode(request);
			case "logs":
				return units.logs(request, signal);
			case "wait":
				return units.wait(request, signal);
			case "send":
				return units.send(request);
			case "cancel": {
				const controller = state.inFlight.get(request.requestId);
				if (!controller) return { cancelled: false } satisfies DaemonResults["cancel"];
				state.inFlight.delete(request.requestId);
				controller.abort();
				return { cancelled: true } satisfies DaemonResults["cancel"];
			}
			case "call":
				return units.call(state, request);
			case "attach":
				throw new Error("attach is handled before dispatch");
			case "register":
				return units.register(state, request);
			case "unregister":
				return units.unregister(state, request);
			case "subscribe":
				return units.subscribe(state, request);
			case "upgrade":
				return this.#upgrade(state);
			case "shutdown":
				this.#closing = true;
				this.#touch?.stopAccepting();
				return {} satisfies DaemonResults["shutdown"];
			default: {
				const unknown: { op: string } = request;
				throw new Error(`Unknown daemon operation ${unknown.op}`);
			}
		}
	}

	#upgrade(state: DaemonConnection): DaemonResults["upgrade"] {
		const hello = state.hello;
		if (!hello || hello.client.exe.length === 0) return { reexec: false, reason: "no-exe" };
		if (compareDaemonBuilds(hello.client.build, daemonBuildId()) <= 0) return { reexec: false, reason: "not-newer" };
		const blocker = this.#units.upgradeBlocker();
		if (blocker) {
			logger.warn("Daemon upgrade deferred: a module cannot hand its state to the next image", {
				...blocker,
				build: daemonBuildId(),
				client: hello.client.build,
				clientPid: hello.client.pid,
			});
			return { reexec: false, reason: "busy" };
		}
		if (this.#touch && !this.#touch.stopIfIdle()) {
			// Open routes belong to running tool steps; the client asks again once they may have closed.
			logger.warn("Daemon upgrade deferred: touch routes are open", {
				build: daemonBuildId(),
				client: hello.client.build,
				clientPid: hello.client.pid,
			});
			return { reexec: false, reason: "busy" };
		}
		this.#closing = true;
		return { reexec: true };
	}

	/** Become the client's newer build in place (Unix) or step aside for a respawn (Windows). */
	async #replace(hello: DaemonHello | undefined): Promise<void> {
		// Let the `upgrade` reply reach the client first. A client that stopped reading never drains;
		// it loses what it did not read when the transport closes, like any client of an exiting daemon.
		await Promise.race([
			Promise.all(Array.from(this.#connections, connection => connection.connection.drained())),
			Bun.sleep(REPLACE_DRAIN_MS),
		]);
		if (process.platform === "win32" || !hello) {
			await this.shutdown();
			process.exit(0);
		}
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		// The lock cannot cross the exec; a daemon that wins it in the gap sees this record and steps aside.
		// Written before any connection closes: clients that see this record wait for this pid instead of
		// launching replacements.
		await Bun.write(
			daemonHandoverPath(),
			JSON.stringify({ pid: process.pid, startedAt: processStartTime(process.pid), at: Date.now() }),
		);
		await this.#units.prepareReexec();
		await this.#closeTransport();
		const [command, ...rest] = hello.client.exe;
		const application = Bun.which(command) ?? command;
		const env: Record<string, string> = {};
		for (const name in process.env) {
			const value = process.env[name];
			if (value !== undefined) env[name] = value;
		}
		env[DAEMON_RESUME_ENV] = "1";
		// Output read from here on would have no log to land in: leave it in the pipes for the successor.
		await this.#units.pauseOutput();
		// Last await.
		await this.#units.releaseLogs();
		// From here to the exec nothing awaits: no callback of this image can run in between.
		const keepFds = this.#units.reexecFds();
		logger.debug("omp daemon re-exec", { from: daemonBuildId(), to: hello.client.build, keepFds });
		try {
			// Closed explicitly so no store fd crosses the exec, whatever its close-on-exec flag.
			this.#store.close();
			this.#lock.release();
			execReplace(application, [command, ...rest, DAEMON_WORKER_ARG], env, keepFds);
		} catch (error) {
			logger.error("Daemon re-exec failed; resuming service", { application, error: errorMessage(error) });
			// Idempotent; still held when the store failed to close.
			this.#lock.release();
			await this.#resumeAfterFailedExec();
		}
	}

	/** `execReplace` threw: take the lock and store back, restore the units, and listen again. */
	async #resumeAfterFailedExec(): Promise<void> {
		const lock = await acquireDaemonLock(LOCK_HANDOVER_TIMEOUT_MS);
		if (!lock) throw new Error("Could not retake the daemon lock after a failed re-exec");
		this.#lock = lock;
		this.#store.reopen();
		await this.#units.abortReexec();
		this.#closing = false;
		await this.#listen();
		this.#scheduleIdleExit();
	}

	/** Arm (or re-arm) the idle timer for the time left on the current wait. */
	#armIdleTimer(remainingMs: number): void {
		if (this.#closing || this.#keepsDaemonAlive() || !Number.isFinite(remainingMs)) return;
		if (remainingMs <= 0) {
			if (!this.#touch || this.#touch.stopIfIdle()) void this.shutdown();
			return;
		}
		const delay = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			this.#armIdleTimer(remainingMs - delay);
		}, delay);
	}

	#keepsDaemonAlive(): boolean {
		return this.#connections.size > 0 || this.#touch?.active === true || this.#units.keepsDaemonAlive();
	}

	/** Exit once no control connection, touch route, or managed unit needs the daemon. */
	#scheduleIdleExit(): void {
		if (this.#closing || this.#keepsDaemonAlive()) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = undefined;
			return;
		}
		if (this.#idleTimer) return;
		// setTimeout overflows delays above MAX_TIMER_DELAY_MS to ~1 ms; wait in chunks so a
		// longer grace still waits out its full duration.
		this.#armIdleTimer(this.#servedClient ? this.#idleExitGraceMs : this.#startupIdleGraceMs);
	}
}

/**
 * Take the single-instance lock, retrying for `retryMs`. Returns undefined when
 * another daemon holds it, or when a live daemon released it only to re-exec
 * (its handover record names another pid): its successor takes it back.
 */
async function acquireDaemonLock(retryMs: number): Promise<FileLock | undefined> {
	const deadline = Date.now() + retryMs;
	for (;;) {
		const lock = FileLock.tryAcquire(daemonLockPath());
		if (lock.acquired) {
			const handover = await liveHandover();
			if (handover === undefined || handover.pid === process.pid) {
				await fs.rm(daemonHandoverPath(), { force: true });
				return lock;
			}
			lock.release();
			logger.debug("Another omp daemon is re-executing; stepping aside", { pid: handover.pid });
			return undefined;
		}
		if (Date.now() >= deadline) return undefined;
		await Bun.sleep(25);
	}
}

/** Run the daemon until it goes idle, is shut down, or replaces itself. Returns at once when another daemon holds the lock. */
export async function startDaemonFromEnvironment(): Promise<void> {
	const resumed = process.env[DAEMON_RESUME_ENV] !== undefined;
	delete process.env[DAEMON_RESUME_ENV];
	await fs.mkdir(daemonDir(), { recursive: true, mode: 0o700 });
	// Native lock: the OS releases it however this process ends. A re-exec'd image waits out a daemon stepping aside.
	const lock = await acquireDaemonLock(resumed ? LOCK_HANDOVER_TIMEOUT_MS : 0);
	if (!lock) {
		logger.debug("Another omp daemon holds the lock");
		return;
	}
	setProcessName("omp daemon");
	let store: DaemonStore | undefined;
	let daemon: Daemon | undefined;
	let started = false;
	try {
		const token = await readOrCreateToken();
		store = DaemonStore.open(daemonDbPath());
		daemon = new Daemon(
			token,
			lock,
			store,
			resumed,
			graceMsFromEnv(DAEMON_RESUME_LEASE_GRACE_ENV, DAEMON_RESUME_LEASE_GRACE_MS),
			graceMsFromEnv(DAEMON_IDLE_EXIT_GRACE_ENV, DAEMON_IDLE_EXIT_GRACE_MS, { allowInfinite: true }),
		);
		const cancelCleanup = postmortem.register("omp-daemon", () => daemon?.shutdown());
		try {
			await daemon.start();
			started = true;
			// Best-effort: a launch record that cannot be removed must not tear down a daemon that is serving.
			for (const record of [daemonStartFailurePath(), daemonLaunchClaimPath()]) {
				await fs.rm(record, { force: true }).catch(error => {
					logger.warn("Could not remove a daemon launch record", { record, error: errorMessage(error) });
				});
			}
			await daemon.finished;
		} finally {
			cancelCleanup();
		}
	} catch (error) {
		// Record a failed start (still under the lock) so clients back off instead of respawning per dial.
		const failure = started ? undefined : await recordStartFailure(error).catch(() => undefined);
		if (daemon) await daemon.shutdown();
		else {
			store?.close();
			lock.release();
		}
		if (!failure) throw error;
		// The first failure of a kind reaches the fatal log; repeats only count up in the record.
		if (failure.attempts > 1) {
			process.exitCode = 1;
			return;
		}
		throw new DaemonStartError(failure, error);
	}
}
