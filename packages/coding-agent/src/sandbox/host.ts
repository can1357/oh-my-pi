/**
 * The in-sandbox host (`omp __omp_sandbox_host`): owns the embedded `Shell` and `PtySession`
 * instances of one agent session inside an MXC container and serves them to the trusted parent
 * over the JSONL protocol of {@link ./host-protocol}. It also performs the filesystem work of the
 * parent's in-process file tools — mutations (`file.mutate`, `ast.edit`, `sqlite.write`), searches
 * and listings (`search.grep`, `search.glob`, `ast.grep`, `dir.list`), SQLite reads, and the open
 * that decides a single-file read (`file.identify`) — so the container decides those at the
 * syscall too. Exits when stdin closes.
 *
 * stdout carries protocol lines only. `cli.ts` rebinds `process.stdout` and the console to stderr
 * before this module loads; protocol lines go through a dedicated `Bun.stdout` writer, and the
 * logger forwards its records to the parent instead of opening a log file (the agent directory is
 * not writable in here).
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import {
	astEdit,
	astGrep,
	glob,
	grep,
	hasSeccompTracking,
	ipcEndpoint,
	listWorkspace,
	PtySession,
	RunTrace,
	Shell,
	type ShellCommandRequest,
	type ShellCommandResult,
	type ShellCommands,
	type HeldProcess,
	type ShellJobEvent,
	type ShellJobInfo,
	type ShellFilesystem,
	type ShellFsRequest,
	type ShellFsResponse,
	TouchBroker,
	TouchOwner,
	TouchSession,
} from "@oh-my-pi/pi-natives";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import { TOUCH_HOOK_ENV, TOUCH_ID_ENV, TOUCH_SOCK_ENV, TOUCH_SYNC_ENV, touchHookEnv } from "../eval/touch-hook/env";
import { readSqlite } from "../tools/read-sqlite";
import { writeSqliteRow } from "../tools/sqlite-reader";
import { applyFileMutation, OPEN_READ_NONBLOCK } from "./file-mutation-ops";
import {
	decodeHostMessage,
	encodeHostMessage,
	type HostCommandOutcome,
	type HostEvent,
	type HostJobInfo,
	type HostFileIdentity,
	type HostRequest,
	type HostResults,
	type HostRunEgress,
	type HostRunFs,
	MAX_HOST_LINE_BYTES,
	readHostLines,
	SANDBOX_HOST_PROTOCOL_VERSION,
} from "./host-protocol";
import { killDescendants } from "./process";

/** Cadence of the trace/pid poll while a run is in flight (matches `bash-executor`'s trace poll). */
const RUN_POLL_MS = 80;
/** Cadence of the held-externals push for idle shells that hold something or have live units. */
const HELD_POLL_MS = 500;

type RunRequest = Extract<HostRequest, { op: "shell.run" }>;
type PtyStartRequest = Extract<HostRequest, { op: "pty.start" }>;
/** Requests with a reply, except `pty.start`, which answers on its own once the PTY started. */
type DispatchRequest = Exclude<Extract<HostRequest, { id: number }>, { op: "pty.start" }>;

/**
 * The proxy variables the backend sets or strips in this host's environment (`HTTP_PROXY`,
 * `HTTPS_PROXY`, `ALL_PROXY`, in any case).
 */
const PROXY_ENV_RE = /^(?:https?|all)_proxy$/i;
const HTTP_PROXY_KEY_RE = /^http_proxy$/i;
const FTP_PROXY_KEY_RE = /^ftp_proxy$/i;

/**
 * The proxy variables of `env` (this host's own) with `egress` as their URL credentials: a run's
 * own environment overlay, so the proxy knows its requests (and its children's) as that run's. The
 * backend's in-container proxy address differs per platform, so it is taken from the host's own
 * values; one that is not an `http://` URL is left alone. `FTP_PROXY` is the odd one: bubblewrap
 * sets it to the egress proxy (the same value as `HTTP_PROXY`), which gets the run's credentials;
 * seatbelt and processcontainer pass the user's own through, which must never get the run token, so
 * an `FTP_PROXY` that differs from the host's `HTTP_PROXY` is left alone. @internal
 */
export function egressProxyEnv(
	egress: HostRunEgress,
	env: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const overlay: Record<string, string> = {};
	const backendProxies = new Set<string>();
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && HTTP_PROXY_KEY_RE.test(key)) backendProxies.add(value);
	}
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (!PROXY_ENV_RE.test(key) && !(FTP_PROXY_KEY_RE.test(key) && backendProxies.has(value))) continue;
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			continue;
		}
		if (url.protocol !== "http:") continue;
		url.username = encodeURIComponent(egress.user);
		url.password = encodeURIComponent(egress.password);
		const href = url.href;
		overlay[key] = href.endsWith("/") && !value.endsWith("/") ? href.slice(0, -1) : href;
	}
	return overlay;
}

/**
 * Opens `filePath` for reading, as the parent's read will (without blocking, so a FIFO answers at
 * once instead of waiting for a writer), and reports which file that was.
 */
async function identifyFile(filePath: string): Promise<HostFileIdentity> {
	const handle = await fs.open(filePath, OPEN_READ_NONBLOCK);
	try {
		const stats = await handle.stat({ bigint: true });
		return { dev: stats.dev, ino: stats.ino };
	} finally {
		await handle.close();
	}
}

/**
 * This host's private touch broker and the owner of its routes. Programs the host's runs launch, and
 * eval runtimes contained by the same runtime, report to it through the runtime's private temp dir;
 * the deliveries reach this process, which snapshots the files under the container's policy.
 */
interface HostTouch {
	sock: string;
	broker: TouchBroker;
	owner: TouchOwner;
}

/** Starts {@link HostTouch} with a fresh in-memory token; `undefined` where the broker cannot listen. */
async function startTouch(): Promise<HostTouch | undefined> {
	const sock = ipcEndpoint(os.tmpdir(), `touch-${crypto.randomUUID().slice(0, 8)}`);
	const token = crypto.randomUUID();
	let broker: TouchBroker | undefined;
	try {
		broker = await TouchBroker.listen(sock, token, () => {});
		return { sock, broker, owner: await TouchOwner.connect(sock, token) };
	} catch (error) {
		await broker?.close();
		logger.debug("sandbox host: launched programs run untracked", { error: errorMessage(error) });
		return undefined;
	}
}

class SandboxHost {
	readonly #out = Bun.stdout.writer();
	readonly #shells = new Map<number, Shell>();
	readonly #ptys = new Map<number, PtySession>();
	readonly #fsReplies = new Map<number, (response: ShellFsResponse) => void>();
	readonly #cmdReplies = new Map<number, (outcome: HostCommandOutcome) => void>();
	/** Abort handles of the in-flight requests whose native call takes a signal. */
	readonly #aborts = new Map<number, AbortController>();
	/** Collectors of the eval cells' touch routes, by route id. */
	readonly #cells = new Map<string, TouchSession>();
	#touch: Promise<HostTouch | undefined> | undefined;
	#nextFsReq = 0;
	#nextCmdReq = 0;
	/** Per shell, the tracked units reported to the parent that have neither settled nor been released. */
	readonly #units = new Map<number, Set<number>>();
	/** Per shell, the held externals last sent (non-empty lists only). */
	readonly #held = new Map<number, HeldProcess[]>();
	readonly #heldTimer = setInterval(() => {
		for (const id of new Set([...this.#units.keys(), ...this.#held.keys()])) this.#pushHeld(id);
	}, HELD_POLL_MS).unref();

	send(event: HostEvent): void {
		this.#out.write(encodeHostMessage(event));
		this.#out.flush();
	}

	handle(message: HostRequest): void {
		switch (message.op) {
			case "pty.write":
			case "pty.resize": {
				const pty = this.#ptys.get(message.pty);
				try {
					if (message.op === "pty.write") pty?.write(message.data);
					else pty?.resize(message.cols, message.rows);
				} catch {
					// The command already exited; input and resizes after that are dropped, as natively.
				}
				return;
			}
			case "fs.reply": {
				const resolve = this.#fsReplies.get(message.req);
				this.#fsReplies.delete(message.req);
				resolve?.(message.response);
				return;
			}
			case "cmd.reply": {
				const resolve = this.#cmdReplies.get(message.req);
				this.#cmdReplies.delete(message.req);
				resolve?.(message.outcome);
				return;
			}
			case "call.abort":
				this.#aborts.get(message.target)?.abort();
				return;
			case "shell.jobCancel":
				this.#shells.get(message.shell)?.cancelJob(message.token);
				return;
			case "shell.jobRelease":
				this.#shells.get(message.shell)?.releaseJob(message.token);
				this.#forgetUnit(message.shell, message.token);
				return;
			case "shell.jobWatch":
				this.#shells.get(message.shell)?.watchJobOutput(message.token, message.on);
				return;
			case "pty.start":
				this.#startPty(message);
				return;
			default:
				void this.#reply(message.id, () => this.#dispatch(message));
		}
	}

	/**
	 * Aborts every shell, kills every PTY, and ends the processes the shells started (they `setsid`,
	 * so this process exiting would not take them along); the process exits right after.
	 */
	async shutdown(): Promise<void> {
		clearInterval(this.#heldTimer);
		for (const pty of this.#ptys.values()) {
			try {
				pty.kill();
			} catch {
				// Already exited.
			}
		}
		await Promise.allSettled([...this.#shells.values()].map(shell => shell.abort()));
		killDescendants(process.pid);
		const touch = await this.#touch;
		touch?.owner.close();
		await touch?.broker.close();
		await this.#out.flush();
	}

	async #reply(id: number, run: () => Promise<HostResults[keyof HostResults]>): Promise<void> {
		let line: string;
		try {
			line = encodeHostMessage({ id, ok: true, result: await run() });
		} catch (error) {
			// The errno name lets the parent's file tools tell a denial from a missing path.
			const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
			this.send({ id, ok: false, error: errorMessage(error), ...(typeof code === "string" ? { code } : {}) });
			return;
		}
		// The parent drops the connection on a line over the cap; answer with an error instead.
		if (Buffer.byteLength(line) > MAX_HOST_LINE_BYTES) {
			this.send({ id, ok: false, error: `Sandbox host reply too large (over ${MAX_HOST_LINE_BYTES} bytes)` });
			return;
		}
		this.#out.write(line);
		this.#out.flush();
	}

	#track(id: number, shell: Shell): null {
		this.#shells.set(id, shell);
		// By id, never the Shell: the native TSFN holds this closure; capturing the Shell would block its kill-on-drop.
		shell.onJobEvent((error, event) => {
			if (!error) this.#jobEvent(id, event);
		});
		return null;
	}

	#jobEvent(id: number, event: ShellJobEvent): void {
		const shell = this.#shells.get(id);
		if (!shell) return;
		let children: HostJobInfo[] | undefined;
		if (event.kind === "settled") {
			this.#forgetUnit(id, event.token);
			children = event.children && this.#jobInfos(id, shell, event.children);
		}
		this.send({ ev: "shell.job", shell: id, event: { ...event, children } });
	}

	/** A shell without live units leaves {@link #units}, so the held poll stops for it once it holds nothing. */
	#forgetUnit(id: number, token: number): void {
		const units = this.#units.get(id);
		if (units?.delete(token) && units.size === 0) this.#units.delete(id);
	}

	/** `jobs` with their streams as of now; the live ones join the shell's {@link #units}. */
	#jobInfos(id: number, shell: Shell, jobs: ShellJobInfo[]): HostJobInfo[] {
		return jobs.map(job => {
			if (shell.jobExit(job.token) === null) {
				let units = this.#units.get(id);
				if (!units) this.#units.set(id, (units = new Set()));
				units.add(job.token);
			}
			return { ...job, streams: shell.jobStreams(job.token)?.list() ?? [] };
		});
	}

	/** Sends `shell.held` when what shell `id` holds changed since the last push. */
	#pushHeld(id: number): void {
		const shell = this.#shells.get(id);
		if (!shell) return;
		const held = shell.heldProcesses();
		const last = this.#held.get(id) ?? [];
		if (
			held.length === last.length &&
			held.every((p, i) => p.pid === last[i].pid && p.job === last[i].job && p.detached === last[i].detached)
		)
			return;
		if (held.length > 0) this.#held.set(id, held);
		else this.#held.delete(id);
		this.send({ ev: "shell.held", shell: id, held });
	}

	#shell(id: number): Shell {
		const shell = this.#shells.get(id);
		if (!shell) throw new Error(`Unknown sandbox shell ${id}`);
		return shell;
	}

	/**
	 * Runs a native search or rewrite for request `id` with its URL-path filesystem (when the parent
	 * bridges one) and an abort signal a `call.abort` fires; the signal is released when it settles.
	 */
	async #native<O, R>(
		message: { id: number; options: O; fs: HostRunFs | null },
		run: (options: O & { signal: AbortSignal; filesystem: ShellFilesystem | undefined }) => Promise<R>,
	): Promise<R> {
		const controller = new AbortController();
		this.#aborts.set(message.id, controller);
		try {
			return await run({
				...message.options,
				signal: controller.signal,
				filesystem: this.#requestFilesystem(message),
			});
		} finally {
			this.#aborts.delete(message.id);
		}
	}

	/** The URL-path filesystem of request `id`, when the parent bridges one. */
	#requestFilesystem({ id, fs }: { id: number; fs: HostRunFs | null }): ShellFilesystem | undefined {
		return fs ? this.#bridgeFilesystem(id, fs) : undefined;
	}

	#cell(route: string): TouchSession {
		const cell = this.#cells.get(route);
		if (!cell) throw new Error(`Unknown touch route ${route}`);
		return cell;
	}

	async #dispatch(message: DispatchRequest): Promise<HostResults[keyof HostResults]> {
		switch (message.op) {
			case "shell.create":
				return this.#track(message.shell, new Shell(message.options));
			case "shell.fork":
				return this.#track(message.shell, this.#shell(message.from).fork());
			case "shell.adopt":
				return this.#shell(message.shell).adopt(this.#shell(message.from));
			case "shell.run":
				return this.#run(message);
			case "shell.abort":
				await this.#shell(message.shell).abort();
				return null;
			case "shell.jobs":
				return this.#shell(message.shell).liveBackgroundJobCount();
			case "shell.jobScan":
				return (await this.#shell(message.shell).jobStreams(message.token)?.scan()) ?? null;
			case "shell.jobLines":
				return (
					(await this.#shell(message.shell)
						.jobStreams(message.token)
						?.readLines(message.stream, message.request)) ?? null
				);
			case "shell.dispose":
				// Dropping the last reference tears the session down (kill-on-drop), as in the parent.
				this.#shells.delete(message.shell);
				this.#units.delete(message.shell);
				this.#held.delete(message.shell);
				return null;
			case "pty.kill":
				this.#ptys.get(message.pty)?.kill();
				return null;
			case "file.mutate": {
				const { mutation, track } = message;
				const snapshot =
					track && "path" in mutation ? await TouchSession.snapshot(mutation.path, track) : undefined;
				await applyFileMutation(mutation);
				return snapshot ? snapshot.close() : null;
			}
			case "touch.open": {
				const touch = await (this.#touch ??= startTouch());
				if (!touch) return null;
				const id = await touch.owner.open(message.step);
				try {
					this.#cells.set(id, TouchSession.open(id, message.privacy));
				} catch (error) {
					touch.owner.revoke(id);
					throw error;
				}
				return { sock: touch.sock, id };
			}
			case "touch.flush":
				return this.#cell(message.route).flush();
			case "touch.close": {
				const cell = this.#cell(message.route);
				this.#cells.delete(message.route);
				(await this.#touch)?.owner.revoke(message.route);
				return cell.close();
			}
			case "file.identify":
				return identifyFile(message.path);
			case "dir.list":
				return listWorkspace(message.options);
			case "search.grep":
				return this.#native(message, options =>
					grep({
						...options,
						onMatches: message.stream
							? matches => this.send({ ev: "search.matches", id: message.id, matches })
							: undefined,
					}),
				);
			case "search.glob":
				return this.#native(message, glob);
			case "ast.grep":
				return this.#native(message, astGrep);
			case "ast.edit": {
				const result = await this.#native(message, astEdit);
				// An applied rewrite is reported by its per-file counts; the before/after text of every
				// change could outgrow a protocol line. A preview needs them.
				return message.options.dryRun ? result : { ...result, changes: [] };
			}
			case "sqlite.read":
				return readSqlite(message.target);
			case "sqlite.write": {
				const { dbPath, table, key, content } = message.write;
				return writeSqliteRow(dbPath, table, key, content);
			}
		}
	}

	async #run(message: RunRequest): Promise<HostResults["shell.run"]> {
		const shell = this.#shell(message.shell);
		const { id } = message;
		const trace = message.trace ? new RunTrace(message.run.command) : undefined;
		let traceVersion = -1;
		let pids: number[] = [];
		const poll = (): void => {
			if (trace) {
				const version = trace.version();
				if (version !== traceVersion) {
					traceVersion = version;
					this.send({ ev: "shell.trace", id, snapshot: trace.snapshot() });
				}
			}
			const live = shell.pids();
			if (live.length !== pids.length || live.some((pid, i) => pid !== pids[i])) {
				pids = live;
				this.send({ ev: "shell.pids", id, pids });
			}
			// Before the reply too (the final poll): the parent's held mirror is current once the run settles.
			this.#pushHeld(message.shell);
		};
		const touched = message.fs?.touch;
		const touch = touched ? await (this.#touch ??= startTouch()) : undefined;
		const route = await touch?.owner.open(`run:${id}`).catch((error: unknown) => {
			logger.debug("sandbox host: run's launched programs untracked", { error: errorMessage(error) });
			return undefined;
		});
		let env = message.egress ? { ...message.run.env, ...egressProxyEnv(message.egress) } : message.run.env;
		if (touched && touch && route) {
			// Seccomp sees every program's writes; elsewhere interpreter preloads report them.
			const seccomp = hasSeccompTracking();
			env = {
				...env,
				// The shell adds the hook to each launch; its variables hold only the user's values.
				...(seccomp ? {} : { ...touchHookEnv(undefined, env ?? {}), [TOUCH_HOOK_ENV]: touched.hook }),
				[TOUCH_SOCK_ENV]: touch.sock,
				[TOUCH_ID_ENV]: route,
				[TOUCH_SYNC_ENV]: "0",
				...(seccomp && touched.ovnfs ? { PI_TOUCH_OVNFS: touched.ovnfs } : {}),
			};
		}
		const timer = setInterval(poll, RUN_POLL_MS);
		const { fs, shell: shellId } = message;
		const filesystem = this.#requestFilesystem(message);
		try {
			const result = await shell.run(
				{
					...message.run,
					env,
					trace,
					filesystem: filesystem && {
						...filesystem,
						// Tagged with the shell: a program the run left running may report after it.
						onFileChange: fs?.changes
							? (error, change) => {
									if (!error) this.send({ ev: "fs.change", shell: shellId, id, change });
								}
							: undefined,
						onAccess: fs?.access
							? (error, access) => {
									if (!error) this.send({ ev: "fs.access", shell: shellId, id, access });
								}
							: undefined,
					},
					commands: message.commands ? this.#bridgeCommands(id, shellId, message.commands) : undefined,
					observeJobs: message.jobs !== undefined,
					jobLimit: message.jobs?.limit,
				},
				(error, chunk) => {
					if (!error) this.send({ ev: "shell.chunk", id, data: chunk });
				},
			);
			return { ...result, jobs: this.#jobInfos(shellId, shell, result.jobs) };
		} finally {
			if (route) touch?.owner.revoke(route);
			clearInterval(timer);
			poll();
		}
	}

	/** A filesystem whose every routed operation is answered by the parent (`fs.request` → `fs.reply`). */
	#bridgeFilesystem(id: number, fs: HostRunFs): ShellFilesystem {
		return {
			nativeLocalPaths: fs.nativeLocalPaths,
			changePrivacy: fs.changePrivacy,
			handler: (error: Error | null, request: ShellFsRequest): Promise<ShellFsResponse> => {
				if (error) return Promise.resolve({ error: { code: "EIO", message: error.message } });
				const req = ++this.#nextFsReq;
				const { promise, resolve } = Promise.withResolvers<ShellFsResponse>();
				this.#fsReplies.set(req, resolve);
				this.send({ ev: "fs.request", id, req, request });
				return promise;
			},
		};
	}

	/** Session tool commands of run `id`, each invocation answered by the parent (`cmd.request` → `cmd.reply`). */
	#bridgeCommands(id: number, shell: number, names: string[]): ShellCommands {
		return {
			names,
			handler: async (request: ShellCommandRequest): Promise<ShellCommandResult> => {
				const req = ++this.#nextCmdReq;
				const { promise, resolve } = Promise.withResolvers<HostCommandOutcome>();
				this.#cmdReplies.set(req, resolve);
				// In-call adoption (`o2ctl services add x $!`) looks the pid up in the parent's held mirror.
				this.#pushHeld(shell);
				this.send({ ev: "cmd.request", id, req, request });
				const outcome = await promise;
				if (!outcome.ok) throw new Error(outcome.error);
				return outcome.result;
			},
		};
	}

	#startPty(message: PtyStartRequest): void {
		const session = new PtySession();
		this.#ptys.set(message.pty, session);
		let started = false;
		session
			.startArgv(
				message.start,
				(error, chunk) => {
					if (!error && chunk) this.send({ ev: "pty.data", pty: message.pty, data: chunk });
				},
				(error, pid) => {
					if (error || started) return;
					started = true;
					this.send({ id: message.id, ok: true, result: { pid } });
				},
			)
			.then(
				result => {
					if (!started) {
						started = true;
						this.send({ id: message.id, ok: true, result: { pid: 0 } });
					}
					this.send({ ev: "pty.exit", pty: message.pty, result });
				},
				(error: unknown) => {
					if (!started) {
						started = true;
						this.send({ id: message.id, ok: false, error: errorMessage(error) });
						return;
					}
					this.send({
						ev: "pty.exit",
						pty: message.pty,
						result: { exitCode: undefined, cancelled: false, timedOut: false },
						error: errorMessage(error),
					});
				},
			)
			.finally(() => this.#ptys.delete(message.pty));
	}
}

/** Serves the protocol on stdin/stdout until stdin closes, then exits the process. */
export async function runSandboxHost(): Promise<void> {
	const host = new SandboxHost();
	logger.setLogForwarder({
		emit: event => host.send({ ev: "log", record: { ...event, timestamp: event.timestamp.getTime() } }),
		flush: () => {},
	});
	host.send({ ev: "ready", version: SANDBOX_HOST_PROTOCOL_VERSION });
	try {
		for await (const line of readHostLines(Bun.stdin.stream())) {
			try {
				host.handle(decodeHostMessage<HostRequest>(line));
			} catch (error) {
				logger.warn("sandbox host: invalid request", { error: errorMessage(error) });
			}
		}
	} catch (error) {
		logger.warn("sandbox host: request stream failed", { error: errorMessage(error) });
	} finally {
		await host.shutdown();
		process.exit(0);
	}
}
