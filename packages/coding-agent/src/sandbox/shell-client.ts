/**
 * Parent side of the sandbox host ({@link ./host}): {@link SandboxedShell} and
 * {@link SandboxedPtySession} stand in for the native `Shell` / `PtySession` and forward every
 * call to an `omp __omp_sandbox_host` process running inside the MXC container.
 *
 * Shell hosts are pooled per (agent session, policy fingerprint, extra readable and writable paths).
 * A host that fails to start, dies, or stops answering is an error for the calls on it; nothing
 * here ever falls back to an unsandboxed shell.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type GrepMatch,
	type HeldProcess,
	type PipeStreamInfo,
	type PipeStreamLines,
	Process,
	type PtyArgvStartOptions,
	type PtyRunResult,
	type ShellCommands,
	type ShellFilesystem,
	type ShellFsResponse,
	type ShellRunOptions,
	type ShellRunResult,
	type ShellJobEvent,
	type ShellJobExit,
	type ShellJobInfo,
	sandboxSupport,
} from "@oh-my-pi/pi-natives";
import { errorMessage, logger, settleWithin } from "@oh-my-pi/pi-utils";
import { SANDBOX_HOST_ARG } from "../cli/worker-selectors";
import { resolveCliEntryCmd, StderrTail, workerEnvFromParent } from "../subprocess/worker-client";
import type { JobStreamSource } from "../async/job-output";
import { quotePosixArgv } from "../utils/shell-quote";
import {
	decodeHostMessage,
	encodeHostMessage,
	type HostCommandOutcome,
	type HostEvent,
	type HostJobEvent,
	type HostJobInfo,
	type HostPtyStart,
	type HostRequest,
	type HostResults,
	type HostRunEgress,
	type HostRunFs,
	type HostShellOptions,
	MAX_HOST_LINE_BYTES,
	readHostLines,
	SANDBOX_HOST_PROTOCOL_VERSION,
} from "./host-protocol";
import { containedProcessEnv } from "./env";
import { isWithin } from "./platform";
import { killDescendants } from "./process";
import { SandboxRuntime } from "./runtime";
import type { SandboxChild, SandboxNetworkMode } from "./types";

/** How long a host may take to announce `ready`. */
const HOST_START_TIMEOUT_MS = 30_000;
/**
 * How long an aborted run may take to settle before its host is treated as wedged and killed.
 * Native cancellation itself takes up to ~2s.
 */
const ABORT_SETTLE_GRACE_MS = 5_000;
/** Host stderr kept for the error of a host that died. */
const STDERR_TAIL_BYTES = 4 * 1024;

/** argv that starts the sandbox host under the running distribution (source, npm bundle, binary). */
export function sandboxHostArgv(): string[] {
	return [...resolveCliEntryCmd(), SANDBOX_HOST_ARG];
}

/** Live trace of a sandboxed run: the latest `RunTrace` snapshot the host sent. */
export class SandboxRunTrace {
	#version = -1;
	#snapshot = "";

	version(): number {
		return this.#version;
	}

	snapshot(): string {
		return this.#snapshot;
	}

	/** @internal */
	update(snapshot: string): void {
		this.#snapshot = snapshot;
		this.#version++;
	}
}

/** Per-run callbacks the connection routes host events to. */
interface RunRoutes {
	onChunk?: (chunk: string) => void;
	trace?: SandboxRunTrace;
	filesystem?: ShellFilesystem;
	commands?: ShellCommands;
	onPids?: (pids: number[]) => void;
	onMatches?: (matches: GrepMatch[]) => void;
	/** Aborts the request in the host (`call.abort`); its reply then settles it. */
	signal?: AbortSignal;
}

/** Fields each host event must carry, with their `typeof`; a reply carries `id`. */
const HOST_EVENT_FIELDS: Record<
	Exclude<HostEvent, { ok: boolean }>["ev"],
	Readonly<Record<string, "number" | "string">>
> = {
	ready: { version: "number" },
	"shell.chunk": { id: "number" },
	// The mirror parses the snapshot on the poll timer.
	"shell.trace": { id: "number", snapshot: "string" },
	"shell.pids": { id: "number" },
	"fs.request": { id: "number", req: "number" },
	"fs.change": { shell: "number", id: "number" },
	"fs.access": { shell: "number", id: "number" },
	"cmd.request": { id: "number", req: "number" },
	"search.matches": { id: "number" },
	"pty.data": { pty: "number" },
	"pty.exit": { pty: "number" },
	"shell.job": { shell: "number" },
	"shell.held": { shell: "number" },
	log: {},
};

/** Shallow shape check: a malformed event must fail the connection, not throw deep in dispatch. */
function isHostEvent(value: unknown): value is HostEvent {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	if ("ok" in record) return typeof record.id === "number" && typeof record.ok === "boolean";
	const fields =
		typeof record.ev === "string" && Object.hasOwn(HOST_EVENT_FIELDS, record.ev)
			? HOST_EVENT_FIELDS[record.ev as keyof typeof HOST_EVENT_FIELDS]
			: undefined;
	return fields !== undefined && Object.entries(fields).every(([field, type]) => typeof record[field] === type);
}

interface PendingRequest {
	resolve(value: unknown): void;
	reject(error: Error): void;
	run?: RunRoutes;
}

interface PtyRoutes {
	onData(data: string): void;
	onExit(result: PtyRunResult, error?: string): void;
	onFail(error: Error): void;
}

/** The requests without a reply: they carry no `id`. */
type Notification = Exclude<HostRequest, { id: number }>;
/** A request awaiting a reply, before the connection numbers it. */
type HostCall =
	Exclude<HostRequest, Notification> extends infer R ? (R extends unknown ? Omit<R, "id"> : never) : never;

/** Pids of the host processes alive now. */
const liveHostPids = new Set<number>();
/** Ancestors {@link runsInSandboxHost} looks at, past which a pid counts as outside. */
const MAX_ANCESTRY = 64;

/** Whether `pid` is one of `hosts` (default: the live sandbox hosts) or descends from one: it runs inside the OS sandbox. */
export function runsInSandboxHost(pid: number, hosts: ReadonlySet<number> = liveHostPids): boolean {
	if (hosts.size === 0) return false;
	let current = Process.fromPid(pid);
	for (let steps = 0; current && steps < MAX_ANCESTRY; steps++) {
		if (hosts.has(current.pid)) return true;
		const { ppid } = current;
		if (!ppid || ppid <= 1 || ppid === current.pid) return false;
		const parent = Process.fromPid(ppid);
		// Windows keeps an exited parent's pid, which a newer process may reuse: a real parent is never younger.
		const born = current.startTime();
		const parentBorn = parent?.startTime() ?? null;
		if (born === null || parentBorn === null || parentBorn > born) return false;
		current = parent;
	}
	return false;
}

/** One JSONL connection to a running host process. */
export class SandboxHostConnection {
	readonly #child: SandboxChild;
	readonly #pending = new Map<number, PendingRequest>();
	readonly #ptys = new Map<number, PtyRoutes>();
	readonly #ready = Promise.withResolvers<void>();
	#nextId = 0;
	#failure: Error | undefined;
	readonly #stderrTail = new StderrTail(STDERR_TAIL_BYTES);
	#closeWhenIdle = false;
	readonly #exitListeners = new Set<() => void>();
	/**
	 * Per shell, its latest run's filesystem when that run listens for changes or access. Kept past
	 * the reply until the next run or the shell's disposal: programs a run left running report later.
	 */
	readonly #shellFilesystems = new Map<number, { run: number; filesystem: ShellFilesystem }>();
	/** Eval cells' touch routes opened and not yet closed: their changes live in the host. */
	#openRoutes = 0;
	/** Per host shell, the mirror of its tracked units and held externals. */
	readonly #mirrors = new Map<number, HostShellMirror>();

	private constructor(child: SandboxChild) {
		this.#child = child;
	}

	/** Attaches to `child` (a host process) and resolves once it announced a compatible `ready`. */
	static async connect(child: SandboxChild): Promise<SandboxHostConnection> {
		const connection = new SandboxHostConnection(child);
		connection.#start();
		const timer = setTimeout(
			() => connection.kill(`Sandbox host did not start within ${HOST_START_TIMEOUT_MS / 1000}s`),
			HOST_START_TIMEOUT_MS,
		);
		try {
			await connection.#ready.promise;
		} finally {
			clearTimeout(timer);
		}
		return connection;
	}

	get pid(): number {
		return this.#child.pid;
	}

	/** True once the host died or was shut down; every later request rejects. */
	get closed(): boolean {
		return this.#failure !== undefined;
	}

	/** Settles with the host's exit code once its process is gone. */
	get exited(): Promise<number> {
		return this.#child.exited;
	}

	/** Runs `listener` once the connection fails or closes. */
	onExit(listener: () => void): void {
		if (this.#failure) listener();
		else this.#exitListeners.add(listener);
	}

	request<M extends HostCall>(message: M, run?: RunRoutes): Promise<HostResults[M["op"]]> {
		if (this.#failure) return Promise.reject(this.#failure);
		const signal = run?.signal;
		if (signal?.aborted) return Promise.reject(signal.reason);
		const id = ++this.#nextId;
		const call: HostCall = message;
		const line = encodeHostMessage({ ...call, id });
		// The host drops (and exits on) a line over the cap; refuse it here so the host survives.
		if (Buffer.byteLength(line) > MAX_HOST_LINE_BYTES) {
			const error = new Error(`Sandbox host request too large (${message.op}, over ${MAX_HOST_LINE_BYTES} bytes)`);
			return Promise.reject(Object.assign(error, { code: "E2BIG" }));
		}
		const { promise, resolve, reject } = Promise.withResolvers<HostResults[M["op"]]>();
		this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, run });
		this.#write(line);
		if (message.op === "shell.run") {
			if (run?.filesystem?.onFileChange || run?.filesystem?.onAccess) {
				this.#shellFilesystems.set(message.shell, { run: id, filesystem: run.filesystem });
			} else {
				this.#shellFilesystems.delete(message.shell);
			}
		} else if (message.op === "shell.dispose") {
			this.#shellFilesystems.delete(message.shell);
			this.#mirrors.delete(message.shell);
		} else if (message.op === "touch.open" || message.op === "touch.close") {
			// Counted from the request on, so a retire racing the open's reply waits for the close.
			if (message.op === "touch.open") this.#openRoutes++;
			const release = (): void => {
				this.#openRoutes--;
				this.#closeIfIdle();
			};
			void promise.then(result => {
				if (message.op === "touch.close" || result === null) release();
			}, release);
		}
		if (signal) {
			const onAbort = (): void => this.notify({ op: "call.abort", target: id });
			signal.addEventListener("abort", onAbort, { once: true });
			void promise.then(
				() => signal.removeEventListener("abort", onAbort),
				() => signal.removeEventListener("abort", onAbort),
			);
		}
		return promise;
	}

	notify(message: Notification): void {
		if (!this.#failure) this.#write(encodeHostMessage(message));
	}

	/** Routes `shell.job`/`shell.held` of `mirror`'s host shell to it until the shell's disposal. */
	attachShell(mirror: HostShellMirror): void {
		mirror.attach(this);
		if (!this.#failure) this.#mirrors.set(mirror.shell, mirror);
	}

	/** Routes `pty.data`/`pty.exit` of `pty` until it exits. */
	attachPty(pty: number, routes: PtyRoutes): void {
		if (this.#failure) {
			routes.onFail(this.#failure);
			return;
		}
		this.#ptys.set(pty, routes);
	}

	/** Kills the host and everything it started now; in-flight calls reject with `reason`. */
	kill(reason: string): void {
		this.#fail(new Error(reason));
		this.#killDescendants();
		this.#child.kill();
	}

	/** Lets the host exit (stdin EOF) once no call is in flight; its background jobs end with it. */
	retire(): void {
		this.#closeWhenIdle = true;
		this.#closeIfIdle();
	}

	/**
	 * Ends the processes the host's shells started. They `setsid` into their own sessions, so neither
	 * the host's exit nor the backend's kill of the host reaches them; they are still its descendants.
	 */
	#killDescendants(): void {
		if (this.#child.exitCode !== null || this.#child.pid <= 0) return;
		killDescendants(this.#child.pid);
	}

	#start(): void {
		void this.#readStdout();
		const stderrDone = this.#readStderr();
		const { pid } = this.#child;
		if (pid > 0) liveHostPids.add(pid);
		void this.#child.exited.then(async code => {
			liveHostPids.delete(pid);
			// Let the last stderr lines (the reason it died) land first.
			await settleWithin(stderrDone, 200);
			this.#fail(new Error(`Sandbox host exited unexpectedly (exit code ${code})${this.#stderrTail.suffix()}`));
		});
	}

	/** Sends one encoded protocol line. */
	#write(line: string): void {
		try {
			this.#child.stdin.write(line);
			this.#child.stdin.flush();
		} catch (error) {
			this.kill(`Sandbox host stdin failed: ${errorMessage(error)}`);
		}
	}

	#fail(error: Error): void {
		if (this.#failure) return;
		this.#failure = error;
		this.#ready.reject(error);
		// Settle `connect()`'s await without an unhandled rejection when nobody awaits `ready` anymore.
		this.#ready.promise.catch(() => {});
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
		// The host took its units down with it: each mirror settles its live ones as lost.
		for (const mirror of this.#mirrors.values()) mirror.close();
		this.#mirrors.clear();
		this.#shellFilesystems.clear();
		for (const pty of this.#ptys.values()) pty.onFail(error);
		this.#ptys.clear();
		for (const listener of this.#exitListeners) listener();
		this.#exitListeners.clear();
	}

	#closeIfIdle(): void {
		if (
			!this.#closeWhenIdle ||
			this.#pending.size > 0 ||
			this.#ptys.size > 0 ||
			this.#openRoutes > 0 ||
			this.#failure
		)
			return;
		this.#fail(new Error("Sandbox host was shut down"));
		this.#killDescendants();
		try {
			this.#child.stdin.end();
		} catch {
			this.#child.kill();
		}
	}

	async #readStdout(): Promise<void> {
		try {
			for await (const line of readHostLines(this.#child.stdout)) {
				try {
					const event: unknown = decodeHostMessage<HostEvent>(line);
					if (!isHostEvent(event)) throw new Error("unexpected shape");
					this.#dispatch(event);
				} catch (error) {
					const reason = `Sandbox host sent an invalid message (${errorMessage(error)}): ${line.slice(0, 200)}`;
					// A host that died mid-line leaves a cut line; its exit (with the stderr tail) is the real cause.
					await settleWithin(this.#child.exited, 200);
					if (this.#child.exitCode === null) this.kill(reason);
					return;
				}
			}
		} catch (error) {
			this.kill(`Sandbox host output failed: ${errorMessage(error)}`);
		}
	}

	async #readStderr(): Promise<void> {
		const decoder = new TextDecoder();
		try {
			for await (const chunk of this.#child.stderr) {
				this.#stderrTail.append(chunk);
				logger.debug("sandbox host stderr", {
					pid: this.#child.pid,
					text: decoder.decode(chunk, { stream: true }),
				});
			}
		} catch {
			// The exit handler reports what was collected.
		}
	}

	#dispatch(event: HostEvent): void {
		if ("ok" in event) {
			const pending = this.#pending.get(event.id);
			if (!pending) return;
			this.#pending.delete(event.id);
			if (event.ok) pending.resolve(event.result);
			// Keep the errno name, so file tools classify a contained denial or missing path as natively.
			else
				pending.reject(Object.assign(new Error(event.error), event.code === undefined ? {} : { code: event.code }));
			this.#closeIfIdle();
			return;
		}
		switch (event.ev) {
			case "ready":
				if (event.version !== SANDBOX_HOST_PROTOCOL_VERSION) {
					this.kill(`Sandbox host speaks protocol ${event.version}, expected ${SANDBOX_HOST_PROTOCOL_VERSION}`);
					return;
				}
				this.#ready.resolve();
				return;
			case "shell.chunk":
				this.#pending.get(event.id)?.run?.onChunk?.(event.data);
				return;
			case "shell.trace":
				this.#pending.get(event.id)?.run?.trace?.update(event.snapshot);
				return;
			case "shell.pids":
				this.#pending.get(event.id)?.run?.onPids?.(event.pids);
				return;
			case "search.matches":
				this.#pending.get(event.id)?.run?.onMatches?.(event.matches);
				return;
			case "fs.change":
				// An earlier run's late change still reaches the session's journal, through the current run.
				this.#shellFilesystems.get(event.shell)?.filesystem.onFileChange?.(null, event.change);
				return;
			case "fs.access": {
				// An earlier run's card has settled: its late escalation is dropped.
				const current = this.#shellFilesystems.get(event.shell);
				if (current?.run === event.id) current.filesystem.onAccess?.(null, event.access);
				return;
			}
			case "fs.request": {
				const filesystem = this.#pending.get(event.id)?.run?.filesystem;
				const reply = (response: ShellFsResponse): void =>
					this.notify({ op: "fs.reply", req: event.req, response });
				if (!filesystem) {
					reply({ error: { code: "ENOTSUP", message: "No filesystem for this run" } });
					return;
				}
				filesystem
					.handler(null, event.request)
					.then(reply, (error: unknown) => reply({ error: { code: "EIO", message: errorMessage(error) } }));
				return;
			}
			case "cmd.request": {
				const commands = this.#pending.get(event.id)?.run?.commands;
				const reply = (outcome: HostCommandOutcome): void =>
					this.notify({ op: "cmd.reply", req: event.req, outcome });
				if (!commands) {
					reply({ ok: false, error: `${event.request.name}: no tool commands for this run` });
					return;
				}
				commands.handler(event.request).then(
					result => reply({ ok: true, result }),
					(error: unknown) => reply({ ok: false, error: errorMessage(error) }),
				);
				return;
			}
			case "pty.data":
				this.#ptys.get(event.pty)?.onData(event.data);
				return;
			case "pty.exit": {
				const routes = this.#ptys.get(event.pty);
				this.#ptys.delete(event.pty);
				routes?.onExit(event.result, event.error);
				this.#closeIfIdle();
				return;
			}
			case "log":
				logger.emitForeign({ ...event.record, timestamp: new Date(event.record.timestamp) });
				return;
			case "shell.job":
				this.#mirrors.get(event.shell)?.event(event.event);
				return;
			case "shell.held":
				this.#mirrors.get(event.shell)?.held(event.held);
				return;
		}
	}
}

// ── Host pool ────────────────────────────────────────────────────────────────

/** What a contained host is started for. */
export interface SandboxHostScope {
	/** Agent session owning the shells (`undefined`: the shared anonymous pool). */
	agentSessionKey: string | undefined;
	/** Working directory of the host process. */
	cwd: string;
	/** Host-side paths the contained shell must read (the rc snapshot). */
	extraRead?: readonly string[];
	/** omp-owned roots the contained shell may write in every sandbox mode (the session's `local://` root). */
	extraWrite?: readonly string[];
	/** Network mode overriding the configured one (the file-access host needs none). */
	network?: SandboxNetworkMode;
	/** The host's own egress proxy port, tagged with this id (`SandboxSpawnRequest.egressScope`). */
	egressScope?: string;
}

const hostPool = new Map<string, Promise<SandboxHostConnection>>();

/**
 * Key prefix of pooled hosts. Every key names its owner (an agent session, or the shared anonymous
 * pool without one) and the runtime's pinned workspace, so a policy change in one workspace never
 * retires another's hosts. Without a workspace the prefix names every host of a session; the
 * anonymous pool then names none (`undefined`). A key of `""` is a session like any other; the
 * owner tags keep it from matching the anonymous pool.
 */
function poolPrefix(agentSessionKey: string | undefined, workspace: string | undefined): string | undefined {
	const owner = agentSessionKey === undefined ? "a" : `s:${agentSessionKey}`;
	if (workspace !== undefined) return `${owner}\0${workspace}\n`;
	return agentSessionKey === undefined ? undefined : `${owner}\0`;
}

/** Starts a host contained by `runtime` and attaches to it. */
export async function startSandboxHost(
	runtime: SandboxRuntime,
	options: Omit<SandboxHostScope, "agentSessionKey">,
): Promise<SandboxHostConnection> {
	const child = await runtime.spawn({
		argv: sandboxHostArgv(),
		cwd: options.cwd,
		env: containedProcessEnv(runtime, workerEnvFromParent(), undefined, options.network),
		extraRead: options.extraRead,
		extraWrite: options.extraWrite,
		network: options.network,
		egressScope: options.egressScope,
	});
	try {
		return await SandboxHostConnection.connect(child);
	} catch (error) {
		child.kill();
		throw error;
	}
}

/**
 * The pooled host for `scope` under `runtime`'s current policy. Hosts of the same agent session (or
 * anonymous pool) in the same workspace under another policy are retired (they exit once their
 * in-flight calls settle).
 */
export function acquireSandboxHost(runtime: SandboxRuntime, scope: SandboxHostScope): Promise<SandboxHostConnection> {
	const prefix = poolPrefix(scope.agentSessionKey, runtime.workspace);
	const extra = [...(scope.extraRead ?? []), "\0", ...(scope.extraWrite ?? [])].join("\0");
	const key = `${prefix}${runtime.fingerprint()}\n${scope.network ?? ""}\n${scope.egressScope ?? ""}\n${extra}`;
	const existing = hostPool.get(key);
	if (existing) return existing;
	releaseSandboxHosts(scope.agentSessionKey, runtime.workspace);
	const started = startSandboxHost(runtime, scope);
	hostPool.set(key, started);
	started.then(
		connection => connection.onExit(() => hostPool.get(key) === started && hostPool.delete(key)),
		() => hostPool.get(key) === started && hostPool.delete(key),
	);
	return started;
}

/**
 * Retires pooled hosts: each exits once its in-flight calls settle, and its persistent shells and
 * background jobs end with it. With a session key and no `workspace`, every host of that session
 * in any workspace; with a `workspace` (a runtime's pinned one), only that workspace's. Without a
 * session key, the anonymous hosts of `workspace`; with neither, nothing (an unsandboxed caller
 * owns no host).
 */
export function releaseSandboxHosts(agentSessionKey: string | undefined, workspace?: string): void {
	const prefix = poolPrefix(agentSessionKey, workspace);
	if (prefix === undefined) return;
	for (const [key, host] of hostPool) {
		if (!key.startsWith(prefix)) continue;
		hostPool.delete(key);
		void host.then(
			connection => connection.retire(),
			() => {},
		);
	}
}

/** The pooled hosts {@link releaseSandboxHosts} would retire for the same arguments. */
function sessionHosts(
	agentSessionKey: string | undefined,
	workspace: string | undefined,
): Promise<SandboxHostConnection>[] {
	const prefix = poolPrefix(agentSessionKey, workspace);
	if (prefix === undefined) return [];
	return [...hostPool].filter(([key]) => key.startsWith(prefix)).map(([, host]) => host);
}

/** Number of live pooled hosts of an agent session (test seam). @internal */
export function sandboxHostPoolSize(agentSessionKey: string | undefined, workspace?: string): number {
	return sessionHosts(agentSessionKey, workspace).length;
}

/** Pids of an agent session's pooled hosts that started (test seam). @internal */
export async function sandboxHostPids(agentSessionKey: string | undefined, workspace?: string): Promise<number[]> {
	const settled = await Promise.allSettled(sessionHosts(agentSessionKey, workspace));
	return settled.flatMap(outcome => (outcome.status === "fulfilled" ? [outcome.value.pid] : []));
}

// ── Tracked units ────────────────────────────────────────────────────────────

/** Most live tracked units one host shell may report; also the most children its parked settles carry. */
const MAX_SHELL_UNITS = 256;
/** Settles of units not reported yet that a mirror parks; the oldest is evicted. */
const MAX_EARLY_SETTLES = 64;
/** Released tokens a mirror remembers to drop their late settles; the oldest is forgotten. */
const MAX_RELEASED = 4096;
const MAX_HELD = 4096;
const MAX_JOB_COMMAND = 16 * 1024;
const MAX_JOB_STREAMS = 64;
/** Characters of a stream's `producer`, `consumer` or `node` a mirror keeps: display text, cut. */
const MAX_STREAM_TEXT = 4 * 1024;
/** The per-line cut of a stream read that names none (native default). */
const DEFAULT_MAX_LINE_BYTES = 4096;
const MAX_SIGNAL = 32;
const EXIT_KINDS: ReadonlySet<unknown> = new Set(["exited", "signaled", "cancelled", "lost"]);
const STREAM_KINDS: ReadonlySet<unknown> = new Set(["output", "pipe", "file"]);

/** A check of a value the (untrusted) host reports about units. */
type Check = (value: unknown) => boolean;
const isInt: Check = Number.isSafeInteger;
const isNum: Check = value => typeof value === "number" && Number.isFinite(value);
const isBool: Check = value => typeof value === "boolean";
const isStr: Check = value => typeof value === "string";
const opt =
	(check: Check): Check =>
	value =>
		value === undefined || check(value);
const listOf =
	(check: Check, max: number): Check =>
	value =>
		Array.isArray(value) && value.length <= max && value.every(check);
/** Every field of `T` passes its check (`Record<keyof T, …>` keeps the spec complete). */
function shaped<T>(spec: Record<keyof T, Check>): Check {
	const entries = Object.entries<Check>(spec);
	return value =>
		typeof value === "object" &&
		value !== null &&
		entries.every(([key, check]) => check((value as Record<string, unknown>)[key]));
}
const isToken: Check = value => isInt(value) && (value as number) > 0;
const isStreams = listOf(
	shaped<PipeStreamInfo>({
		id: isInt,
		kind: kind => STREAM_KINDS.has(kind),
		producer: isStr,
		consumer: isStr,
		total: isNum,
		open: isBool,
		node: opt(isStr),
		modified: isNum,
		lines: isInt,
		partial: isBool,
		firstKeptLine: isInt,
		binary: isBool,
		replacedBy: opt(isInt),
	}),
	MAX_JOB_STREAMS,
);
const isJob = shaped<HostJobInfo>({
	token: isToken,
	parent: opt(isInt),
	command: isStr,
	pid: opt(isInt),
	number: opt(isInt),
	detached: isBool,
	startedAt: isNum,
	streams: isStreams,
});
const isExit = shaped<ShellJobExit>({
	kind: kind => EXIT_KINDS.has(kind),
	status: opt(isNum),
	signal: opt(signal => isStr(signal) && (signal as string).length <= MAX_SIGNAL),
	endedAt: isNum,
});
const isEventShape = shaped<HostJobEvent>({
	token: isToken,
	kind: kind => kind === "settled" || kind === "output",
	exit: opt(isExit),
	children: opt(listOf(isJob, MAX_SHELL_UNITS)),
	stream: opt(isInt),
	lines: opt(isInt),
	modified: opt(isNum),
});
const isEvent: Check = value =>
	isEventShape(value) && ((value as HostJobEvent).kind === "output" || isExit((value as HostJobEvent).exit));
/** Any number of entries: past {@link MAX_HELD} they are dropped, not refused (ancestry still names their pids). */
const isHeld = listOf(
	shaped<HeldProcess>({
		pid: pid => isInt(pid) && (pid as number) > 0 && (pid as number) < 2 ** 31,
		detached: isBool,
		job: opt(isInt),
	}),
	Number.POSITIVE_INFINITY,
);
/** A read of at most `max` lines, each cut at `maxLineBytes` (a UTF-8 cut leaves no more UTF-16 units). */
const isLines = (max: number, maxLineBytes: number): Check =>
	shaped<PipeStreamLines>({
		id: isInt,
		from: isInt,
		lines: listOf(line => isStr(line) && (line as string).length <= maxLineBytes, max),
		clipped: listOf(isInt, max),
		firstKeptLine: isInt,
		total: isInt,
		partial: isBool,
		open: isBool,
		binary: isBool,
	});

/** `value` once `check` passed; otherwise the host broke the protocol and the caller kills the connection. */
function checked<T>(value: unknown, check: Check, what: string): T {
	if (!check(value)) throw new Error(`invalid ${what}`);
	return value as T;
}

// A mirror keeps only copies of the checked fields: never the host's message, nor any key it added.

/** `text` cut to `max` characters; copied, since a slice would keep the whole reported string alive. */
function clip(text: string, max: number): string {
	return text.length > max ? Buffer.from(text.slice(0, max)).toString() : text;
}

function ownExit({ kind, status, signal, endedAt }: ShellJobExit): ShellJobExit {
	return { kind, status, signal, endedAt };
}

function ownStream({
	id,
	kind,
	producer,
	consumer,
	total,
	open,
	node,
	modified,
	lines,
	partial,
	firstKeptLine,
	binary,
	replacedBy,
}: PipeStreamInfo): PipeStreamInfo {
	return {
		id,
		kind,
		producer: clip(producer, MAX_STREAM_TEXT),
		consumer: clip(consumer, MAX_STREAM_TEXT),
		total,
		open,
		node: node === undefined ? undefined : clip(node, MAX_STREAM_TEXT),
		modified,
		lines,
		partial,
		firstKeptLine,
		binary,
		replacedBy,
	};
}

/** `job` with only its stream 0: what `list()` is read for (where a notify starts). */
function ownJob({ token, parent, command, pid, number, detached, startedAt, streams }: HostJobInfo): HostJobInfo {
	const output = streams.find(stream => stream.id === 0);
	return {
		token,
		parent,
		command: clip(command, MAX_JOB_COMMAND),
		pid,
		number,
		detached,
		startedAt,
		streams: output ? [ownStream(output)] : [],
	};
}

interface MirroredUnit {
	exit: ShellJobExit | null;
	streams: JobStreamSource;
}

/**
 * A host shell's tracked units and held externals as the host last reported them: the synchronous
 * `ShellJobHost` surface of a {@link SandboxedShell}. Holds no reference to its SandboxedShell (the
 * connection routes to it for the shell's whole life, and the finalizer must still fire).
 */
class HostShellMirror {
	#connection: SandboxHostConnection | undefined;
	#listener: ((error: Error | null, event: ShellJobEvent) => void) | undefined;
	readonly #units = new Map<number, MirroredUnit>();
	/** Settles of units not reported yet, by token (FIFO-evicted). */
	readonly #early = new Map<number, HostJobEvent>();
	/** Tokens grow per shell: a released one never comes back, so this filters stale settles exactly. */
	readonly #released = new Set<number>();
	#held: HeldProcess[] = [];
	#closed = false;

	constructor(readonly shell: number) {}

	attach(connection: SandboxHostConnection): void {
		this.#connection = connection;
	}

	onJobEvent(callback?: ((error: Error | null, event: ShellJobEvent) => void) | null): void {
		this.#listener = callback ?? undefined;
	}

	jobExit(token: number): ShellJobExit | null {
		return this.#units.get(token)?.exit ?? null;
	}

	cancelJob(token: number): boolean {
		// A unit that exited in the host while its settle is still on the wire answers true: a job
		// ending right at its deadline then reads as timed out.
		if (this.#closed || this.#units.get(token)?.exit !== null) return false;
		this.#connection?.notify({ op: "shell.jobCancel", shell: this.shell, token });
		return true;
	}

	releaseJob(token: number): void {
		if (this.#units.delete(token)) this.#release(token);
	}

	watchJobOutput(token: number, on: boolean): void {
		if (this.#units.get(token)?.exit === null)
			this.#connection?.notify({ op: "shell.jobWatch", shell: this.shell, token, on });
	}

	jobStreams(token: number): JobStreamSource | null {
		return this.#closed ? null : (this.#units.get(token)?.streams ?? null);
	}

	heldProcesses(): HeldProcess[] {
		return this.#held;
	}

	/** A run reply's units (at most `limit`), then the settles that arrived before it. */
	announce(value: unknown, limit = MAX_SHELL_UNITS): ShellJobInfo[] {
		const jobs = this.#add(checked<HostJobInfo[]>(value, listOf(isJob, limit), "job report").map(ownJob));
		this.#replay(jobs);
		// The host closed while this reply was on its way (a retire closes once the run settled): they are lost too.
		if (this.#closed) this.close();
		return jobs;
	}

	event(value: unknown): void {
		const event = checked<HostJobEvent>(value, isEvent, "job event");
		const { token } = event;
		const unit = this.#units.get(token);
		if (event.kind === "output") {
			if (unit?.exit === null)
				this.#emit({ kind: "output", token, stream: event.stream, lines: event.lines, modified: event.modified });
			return;
		}
		if (this.#released.has(token)) {
			// Released while its settle was on the wire: its children are released too, as natively.
			for (const child of event.children ?? []) {
				if (this.#units.has(child.token) || this.#released.has(child.token)) continue;
				this.#early.delete(child.token);
				this.#release(child.token);
			}
			return;
		}
		if (unit?.exit) return;
		const settled: HostJobEvent = {
			token,
			kind: "settled",
			exit: ownExit(event.exit!),
			children: event.children?.map(ownJob),
		};
		if (unit) this.#settle(unit, settled);
		else this.#park(settled);
	}

	held(value: unknown): void {
		this.#held = checked<HeldProcess[]>(value, isHeld, "held processes")
			.slice(0, MAX_HELD)
			.map(({ pid, detached, job }) => ({ pid, detached, job }));
	}

	/** The host is gone and took its units along: each live one settles as lost. */
	close(): void {
		this.#closed = true;
		this.#held = [];
		const endedAt = Date.now();
		for (const [token, unit] of this.#units) {
			if (unit.exit) continue;
			unit.exit = { kind: "lost", endedAt };
			this.#emit({ kind: "settled", token, exit: unit.exit });
		}
	}

	#add(jobs: HostJobInfo[]): ShellJobInfo[] {
		let live = 0;
		for (const unit of this.#units.values()) if (!unit.exit) live++;
		if (live + jobs.length > MAX_SHELL_UNITS) throw new Error("invalid job count");
		return jobs.map(({ streams, ...info }) => {
			if (this.#units.has(info.token) || this.#released.has(info.token)) throw new Error("duplicate job token");
			this.#units.set(info.token, { exit: null, streams: this.#streams(info.token, streams[0]) });
			return info;
		});
	}

	#release(token: number): void {
		this.#released.add(token);
		if (this.#released.size > MAX_RELEASED) this.#released.delete(this.#released.values().next().value!);
		this.#connection?.notify({ op: "shell.jobRelease", shell: this.shell, token });
	}

	/** The run reply (or the parent's settle) that reports this unit is still on its way. */
	#park(event: HostJobEvent): void {
		this.#early.delete(event.token);
		this.#early.set(event.token, event);
		let children = 0;
		for (const parked of this.#early.values()) children += parked.children?.length ?? 0;
		while (this.#early.size > MAX_EARLY_SETTLES || children > MAX_SHELL_UNITS) {
			const [token, oldest] = this.#early.entries().next().value!;
			this.#early.delete(token);
			children -= oldest.children?.length ?? 0;
		}
	}

	#replay(jobs: readonly ShellJobInfo[]): void {
		for (const { token } of jobs) {
			const parked = this.#early.get(token);
			const unit = this.#units.get(token);
			if (!parked || !unit) continue;
			this.#early.delete(token);
			this.#settle(unit, parked);
		}
	}

	#settle(unit: MirroredUnit, event: HostJobEvent): void {
		// Set first: the settling unit no longer counts toward the live cap its children are added under.
		unit.exit = event.exit ?? null;
		let children: ShellJobInfo[] | undefined;
		try {
			children = event.children && this.#add(event.children);
		} catch (error) {
			// Still live: the connection's kill settles it as lost.
			unit.exit = null;
			throw error;
		}
		this.#emit({ kind: "settled", token: event.token, exit: event.exit, children });
		if (children) this.#replay(children);
	}

	/** A throwing listener must not reach the connection's reader, which would kill the host. */
	#emit(event: ShellJobEvent): void {
		try {
			this.#listener?.(null, event);
		} catch (error) {
			logger.warn("Sandboxed shell job listener failed", { error: errorMessage(error) });
		}
	}

	/** Unit `token`'s streams: re-read and paged in the host over RPC; `list()` offers the reported stream 0 alone. */
	#streams(token: number, output: PipeStreamInfo | undefined): JobStreamSource {
		return {
			list: () => (output ? [output] : []),
			scan: async () =>
				(await this.#read<PipeStreamInfo[]>({ op: "shell.jobScan", shell: this.shell, token }, isStreams))?.map(
					ownStream,
				) ?? [],
			readLines: (stream, request) =>
				this.#read(
					{ op: "shell.jobLines", shell: this.shell, token, stream, request },
					isLines(request.max, request.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES),
				),
		};
	}

	async #read<T>(
		call: Extract<HostCall, { op: "shell.jobScan" | "shell.jobLines" }>,
		check: Check,
	): Promise<T | null> {
		const connection = this.#connection;
		if (!connection || this.#closed) return null;
		const value: unknown = await connection.request(call);
		if (value === null || check(value)) return value as T | null;
		connection.kill("Sandbox host sent an invalid job stream reply");
		throw new Error("invalid job stream reply");
	}
}

// ── Shell ────────────────────────────────────────────────────────────────────

/**
 * `ShellRunOptions` as `SandboxedShell.run` takes it; `streams` (pipe taps) is not relayed out of
 * the sandbox and ignored. `commands` run in this process: the host forwards each invocation.
 * `signal` is only checked before the run starts; abort a running command with `abort()`.
 * `egress`: the run's proxy credentials ({@link HostRunEgress}), put into its proxy URLs by the host.
 */
type SandboxedRunOptions = Omit<ShellRunOptions, "trace"> & {
	trace?: SandboxRunTrace;
	egress?: HostRunEgress;
	/** Tracks what the run's launched programs change, in the host ({@link HostRunFs.touch}). */
	touch?: HostRunFs["touch"];
};

let nextShellId = 0;

/** Drops the host-side shell once its proxy is collected, matching the native kill-on-drop. */
const shellFinalizer = new FinalizationRegistry<{ host: Promise<SandboxHostConnection>; shell: number }>(
	({ host, shell }) => {
		void host.then(
			connection => connection.request({ op: "shell.dispose", shell }).catch(() => {}),
			() => {},
		);
	},
);

/**
 * The `Shell` surface `bash-executor` uses, served by a shell inside a sandbox host; its tracked units
 * (`ShellJobHost`) are answered from the host's pushed mirror.
 */
export class SandboxedShell {
	readonly #host: Promise<SandboxHostConnection>;
	readonly #id = ++nextShellId;
	readonly #created: Promise<unknown>;
	#pids: number[] = [];
	#running: Promise<unknown> | undefined;
	/** Abort state of the in-flight run; `abort()` may land before the host even started. */
	#runAbort = { requested: false };
	#connection: SandboxHostConnection | undefined;
	#unusable = false;
	readonly #mirror: HostShellMirror;
	/** `ShellJobHost`: its units run inside the OS sandbox. */
	readonly contained = true;

	constructor(host: Promise<SandboxHostConnection>, init: { options: HostShellOptions } | { from: SandboxedShell }) {
		this.#host = host;
		const shell = this.#id;
		const mirror = (this.#mirror = new HostShellMirror(shell));
		this.#created =
			"from" in init
				? init.from.#created.then(() =>
						host.then(connection => connection.request({ op: "shell.fork", shell, from: init.from.#id })),
					)
				: host.then(connection => connection.request({ op: "shell.create", shell, options: init.options }));
		host.then(
			connection => {
				this.#connection = connection;
				connection.attachShell(mirror);
			},
			() => {
				this.#unusable = true;
			},
		);
		// Surfaced by the first call that awaits it.
		this.#created.catch(() => {
			this.#unusable = true;
		});
		shellFinalizer.register(this, { host, shell });
	}

	/** True once this shell can never run again: its host failed to start, died, or was retired. */
	get closed(): boolean {
		return this.#unusable || this.#connection?.closed === true;
	}

	fork(): SandboxedShell {
		return new SandboxedShell(this.#host, { from: this });
	}

	/**
	 * `Shell.adopt` in the host: carries what `fork` (settled) set into this shell's session.
	 * `false` when the host cannot answer, as when there is nothing to carry.
	 */
	async adopt(fork: SandboxedShell): Promise<boolean> {
		try {
			await Promise.all([this.#created, fork.#created]);
			const connection = await this.#host;
			return await connection.request({ op: "shell.adopt", shell: this.#id, from: fork.#id });
		} catch {
			return false;
		}
	}

	run(options: SandboxedRunOptions, onChunk?: (error: Error | null, chunk: string) => void): Promise<ShellRunResult> {
		const abort = { requested: false };
		this.#runAbort = abort;
		const running = this.#run(options, abort, onChunk);
		this.#running = running;
		void running
			.finally(() => {
				if (this.#running === running) this.#running = undefined;
				this.#pids = [];
			})
			.catch(() => {});
		return running;
	}

	async #run(
		options: SandboxedRunOptions,
		abort: { requested: boolean },
		onChunk?: (error: Error | null, chunk: string) => void,
	): Promise<ShellRunResult> {
		await this.#created;
		const connection = await this.#host;
		const signal = options.signal instanceof AbortSignal ? options.signal : undefined;
		// Cancelled while the host was starting: the command never runs. A later abort reaches the
		// run through the caller's `abort()`.
		if (abort.requested || signal?.aborted) {
			return {
				exitCode: undefined,
				cancelled: true,
				timedOut: false,
				exited: false,
				outputIncomplete: false,
				movedCwd: false,
				errexit: false,
				jobs: [],
			};
		}
		const reply = await connection.request(
			{
				op: "shell.run",
				shell: this.#id,
				run: { command: options.command, cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs },
				trace: options.trace !== undefined,
				fs: options.filesystem
					? {
							nativeLocalPaths: options.filesystem.nativeLocalPaths,
							changePrivacy: options.filesystem.changePrivacy,
							changes: options.filesystem.onFileChange !== undefined,
							access: options.filesystem.onAccess !== undefined,
							touch: options.touch,
						}
					: null,
				commands: options.commands ? options.commands.names : null,
				egress: options.egress,
				jobs: options.observeJobs ? { limit: options.jobLimit } : undefined,
			},
			{
				onChunk: onChunk ? chunk => onChunk(null, chunk) : undefined,
				trace: options.trace,
				filesystem: options.filesystem,
				commands: options.commands,
				onPids: pids => {
					this.#pids = pids;
				},
			},
		);
		try {
			return { ...reply, jobs: this.#mirror.announce(reply.jobs, options.observeJobs ? options.jobLimit : 0) };
		} catch (error) {
			connection.kill(`Sandbox host sent an invalid job report (${errorMessage(error)})`);
			throw error;
		}
	}

	/**
	 * Aborts the running command. A host that has not settled the run (or, idle, answered the
	 * abort) within {@link ABORT_SETTLE_GRACE_MS} is wedged and gets killed.
	 */
	async abort(): Promise<void> {
		const running = this.#running;
		if (running) this.#runAbort.requested = true;
		const connection = await this.#host.catch(() => undefined);
		if (!connection) return;
		const aborted = connection.request({ op: "shell.abort", shell: this.#id });
		// The reply only matters as the idle case's liveness signal below.
		aborted.catch(() => {});
		let settled = false;
		await settleWithin(
			(running ?? aborted).finally(() => {
				settled = true;
			}),
			ABORT_SETTLE_GRACE_MS,
		);
		if (!settled) connection.kill("Sandbox host did not stop the aborted command; killed");
	}

	/** Live pids of the in-flight run as last reported by the host; empty when idle. */
	pids(): number[] {
		return this.#pids;
	}

	async liveBackgroundJobCount(): Promise<number> {
		await this.#created;
		const connection = await this.#host;
		return connection.request({ op: "shell.jobs", shell: this.#id });
	}

	onJobEvent(callback?: ((error: Error | null, event: ShellJobEvent) => void) | null): void {
		this.#mirror.onJobEvent(callback);
	}

	jobExit(token: number): ShellJobExit | null {
		return this.#mirror.jobExit(token);
	}

	cancelJob(token: number): boolean {
		return this.#mirror.cancelJob(token);
	}

	releaseJob(token: number): void {
		this.#mirror.releaseJob(token);
	}

	watchJobOutput(token: number, on: boolean): void {
		this.#mirror.watchJobOutput(token, on);
	}

	jobStreams(token: number): JobStreamSource | null {
		return this.#mirror.jobStreams(token);
	}

	/** Externals the host's shell holds, as last pushed; none once the host is gone, which took them down with it. */
	heldProcesses(): HeldProcess[] {
		return this.#mirror.heldProcesses();
	}

	/**
	 * {@link heldProcesses} that descend from this shell's own live host: the host is untrusted, so only
	 * these may be listed and killed as leftovers (yield reminder, freeze gate, session-end reap). Walks
	 * each pid's ancestry. Adoption refusal keeps the full report.
	 */
	ownedHeldProcesses(): HeldProcess[] {
		const held = this.#mirror.heldProcesses();
		const connection = this.#connection;
		if (held.length === 0 || !connection || !liveHostPids.has(connection.pid)) return [];
		const host = new Set([connection.pid]);
		const owned = held.filter(proc => runsInSandboxHost(proc.pid, host));
		if (owned.length < held.length)
			logger.debug("Sandbox host reported held pids outside it; dropped", { dropped: held.length - owned.length });
		return owned;
	}
}

/** Shells (and traces) of one `executeBash` call, served by the pooled host of `scope` under `runtime`. */
export function sandboxShellFactory(runtime: SandboxRuntime, scope: SandboxHostScope) {
	return {
		create: (options: HostShellOptions) => new SandboxedShell(acquireSandboxHost(runtime, scope), { options }),
		trace: () => new SandboxRunTrace(),
	};
}

// ── PTY ──────────────────────────────────────────────────────────────────────

let nextPtyId = 0;

/**
 * The `PtySession` surface `tools/bash-interactive.ts` uses, relayed from a PtySession inside a
 * dedicated sandbox host that exits with the command. Input sent before the PTY started is
 * delivered once it has.
 */
export class SandboxedPtySession {
	readonly #runtime: SandboxRuntime;
	readonly #hostCwd: string;
	readonly #extraWrite: readonly string[] | undefined;
	readonly #egressScope: string | undefined;
	readonly #id = ++nextPtyId;
	#connection: SandboxHostConnection | undefined;
	#started = false;
	#killed = false;
	#queued: Notification[] = [];

	/** `egressScope` tags the dedicated host's egress proxy port (`SandboxSpawnRequest.egressScope`). */
	constructor(
		runtime: SandboxRuntime,
		options: { cwd: string; extraWrite?: readonly string[]; egressScope?: string },
	) {
		this.#runtime = runtime;
		this.#hostCwd = options.cwd;
		this.#extraWrite = options.extraWrite;
		this.#egressScope = options.egressScope;
	}

	/** `onStart` gets the host pid of the dedicated sandbox host (the PTY's own pid is the container's). */
	async startArgv(
		options: PtyArgvStartOptions,
		onChunk?: (error: Error | null, chunk: string) => void,
		onStart?: (error: Error | null, pid: number) => void,
	): Promise<PtyRunResult> {
		const { signal: rawSignal, ...start } = options;
		const signal = rawSignal instanceof AbortSignal ? rawSignal : undefined;
		// Cancelled before it began: no dedicated host (a container and its proxy listeners) is worth starting.
		if (this.#killed || signal?.aborted) return { exitCode: undefined, cancelled: true, timedOut: false };
		const connection = await startSandboxHost(this.#runtime, {
			cwd: this.#hostCwd,
			extraWrite: this.#extraWrite,
			egressScope: this.#egressScope,
		});
		this.#connection = connection;
		const exit = Promise.withResolvers<PtyRunResult>();
		// Awaited only once the PTY started; an early return or a failed start must not leave it unhandled.
		exit.promise.catch(() => {});
		connection.attachPty(this.#id, {
			onData: data => onChunk?.(null, data),
			onExit: (result, error) => (error ? exit.reject(new Error(error)) : exit.resolve(result)),
			onFail: exit.reject,
		});
		const onAbort = (): void => this.kill();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (this.#killed || signal?.aborted) {
				return { exitCode: undefined, cancelled: true, timedOut: false };
			}
			await connection.request({ op: "pty.start", pty: this.#id, start: start satisfies HostPtyStart });
			this.#started = true;
			onStart?.(null, connection.pid);
			for (const message of this.#queued) connection.notify(message);
			this.#queued = [];
			if (this.#killed) void connection.request({ op: "pty.kill", pty: this.#id }).catch(() => {});
			return await exit.promise;
		} finally {
			signal?.removeEventListener("abort", onAbort);
			// The host is this command's alone: ending it also ends anything the command left behind.
			connection.kill("Sandboxed PTY session ended");
		}
	}

	write(data: string): void {
		this.#send({ op: "pty.write", pty: this.#id, data });
	}

	resize(cols: number, rows: number): void {
		this.#send({ op: "pty.resize", pty: this.#id, cols, rows });
	}

	kill(): void {
		this.#killed = true;
		if (this.#started) void this.#connection?.request({ op: "pty.kill", pty: this.#id }).catch(() => {});
	}

	/** The PTY lives in the sandbox host, out of reach of a synchronous check; the caller falls back to output silence. */
	awaitsInput(): null {
		return null;
	}

	#send(message: Notification): void {
		if (this.#started && this.#connection) this.#connection.notify(message);
		else this.#queued.push(message);
	}
}

// ── Smoke probe ──────────────────────────────────────────────────────────────

/**
 * `omp --smoke-test` probe: where a backend exists, starts the host contained (network denied),
 * runs `echo` through it, and checks that a write outside the workspace is refused. Where none
 * exists it reports why and passes; that is the expected state of hosts without one.
 */
export async function smokeTestSandboxHost(): Promise<void> {
	const support = sandboxSupport();
	if (!support.supported) {
		process.stdout.write(`smoke-test: sandbox unavailable (${support.reason ?? "no backend"}); probe skipped\n`);
		return;
	}
	const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-sandbox-smoke-")));
	const runtime = await SandboxRuntime.for(workspace);
	let connection: SandboxHostConnection | undefined;
	let outsideDir: string | undefined;
	try {
		outsideDir = makeEscapeProbeDir(runtime.effectivePolicy().readwritePaths);
		connection = await startSandboxHost(runtime, { cwd: workspace, network: "deny" });
		const shell = new SandboxedShell(Promise.resolve(connection), { options: {} });
		let output = "";
		const echoed = await shell.run(
			{ command: "echo sandbox-ok", cwd: workspace, timeoutMs: SMOKE_RUN_TIMEOUT_MS },
			(error, chunk) => {
				if (!error) output += chunk;
			},
		);
		if (echoed.exitCode !== 0 || output !== "sandbox-ok\n") {
			throw new Error(`sandbox smoke failed: echo exited ${echoed.exitCode} with ${JSON.stringify(output)}`);
		}
		if (outsideDir === undefined) {
			process.stdout.write("smoke-test: sandbox escape check skipped (no directory outside the writable roots)\n");
		} else {
			const target = path.join(outsideDir, "escaped.txt");
			const escaped = await shell.run({
				command: `echo x > ${quotePosixArgv([target])}`,
				cwd: workspace,
				timeoutMs: SMOKE_RUN_TIMEOUT_MS,
			});
			if (escaped.exitCode === 0 || escaped.timedOut || fs.existsSync(target)) {
				throw new Error(`sandbox smoke failed: a write outside the writable roots succeeded (${target})`);
			}
		}
		process.stdout.write(`smoke-test: sandbox ok (${support.backend ?? "unknown"})\n`);
	} finally {
		if (connection) {
			connection.kill("smoke test done");
			// Windows refuses to delete the workspace while the host still has it as its cwd.
			await connection.exited;
		}
		await runtime.dispose();
		if (outsideDir !== undefined) fs.rmSync(outsideDir, { recursive: true, force: true });
		fs.rmSync(workspace, { recursive: true, force: true });
	}
}

/** Per-run deadline of the smoke probe's commands. */
const SMOKE_RUN_TIMEOUT_MS = 30_000;

/**
 * A fresh directory the parent can write but the contained host must not: under the first of
 * home and the working directory that lies outside every writable root. `undefined` when neither does
 * (CI may put both under the temp dir).
 */
function makeEscapeProbeDir(writable: readonly string[]): string | undefined {
	for (const base of [os.homedir(), process.cwd()]) {
		let real: string;
		try {
			real = fs.realpathSync(base);
		} catch {
			continue;
		}
		if (writable.some(root => isWithin(real, root, process.platform))) continue;
		try {
			return fs.mkdtempSync(path.join(real, ".omp-sandbox-smoke-"));
		} catch {
			// Not writable by the parent either; try the next base.
		}
	}
	return undefined;
}
