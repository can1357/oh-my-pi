import { ToolError } from "../../tools/tool-errors";
import { isRecord } from "@oh-my-pi/pi-utils";
import { JsRuntime, type RuntimeHooks } from "./shared/runtime";
import { trackRun } from "./shared/file-tracking";
import {
	errorFromRunPayload,
	evalErrorPayload,
	type SessionSnapshot,
	type RunTouchLog,
	type ToolReply,
	type Transport,
	type WorkerInbound,
	type WorkerOutbound,
} from "./worker-protocol";

interface PendingTool {
	resolve(value: unknown): void;
	reject(error: Error): void;
}

interface ActiveRun {
	runId: string;
	filename: string;
	/** Rejections floated by this run's cell code, captured before its result was sent. */
	floatingRejections: unknown[];
}

interface KernelToolSpec {
	name: string;
	fn: (args: Record<string, unknown>) => unknown;
	description: string;
	parameters: Record<string, unknown>;
}

function isKernelToolSpec(value: unknown): value is KernelToolSpec {
	if (value === null || typeof value !== "object") return false;
	return (
		typeof Reflect.get(value, "name") === "string" &&
		typeof Reflect.get(value, "fn") === "function" &&
		typeof Reflect.get(value, "description") === "string" &&
		Reflect.get(value, "parameters") !== null &&
		typeof Reflect.get(value, "parameters") === "object"
	);
}

type RunResult = Extract<WorkerOutbound, { type: "result" }>;

export type RejectionInterceptor = (handler: (reason: unknown) => boolean) => () => void;

export type WorkerCoreOptions =
	| {
			mode: "isolated";
			/**
			 * Mirror the session cwd onto the real process cwd so cell code using
			 * `process.cwd()`, relative paths, or child processes without an explicit
			 * `cwd` resolves against the project. Only the dedicated subprocess may
			 * pass this: `process.chdir` is unavailable in Worker threads and would
			 * mutate the host's own cwd in a same-realm test harness.
			 */
			chdir?: (cwd: string) => void;
			/** Share the subprocess host's fatal-rejection guard when one is installed. */
			interceptUnhandledRejections?: RejectionInterceptor;
	  }
	| {
			mode: "inline";
			interceptUnhandledRejections: RejectionInterceptor;
	  };

/** Finished-cell filenames retained for attributing rejections that surface after the run settled. */
const RECENT_CELL_FILES_MAX = 256;
/** Detailed late errors shown by the next cell before summarizing the remainder. */
const LATE_REJECTION_NOTICES_MAX = 10;

/**
 * Fold rejections floated by cell code into the run result: an otherwise
 * successful run fails with the first floating rejection (an unawaited promise
 * failing is a cell failure, not a success with noise); the rest surface as
 * output text so nothing is silently dropped.
 */
function foldFloatingRejections(active: ActiveRun, result: RunResult, hooks: RuntimeHooks): RunResult {
	const rejections = active.floatingRejections;
	if (rejections.length === 0) return result;
	let folded = result;
	let reported = rejections;
	if (result.ok) {
		const error = evalErrorPayload(rejections[0]);
		const message = `Unhandled rejection (missing await?): ${error.message}`;
		if (error.stack) {
			const name = error.name ?? "Error";
			const header = error.message ? `${name}: ${error.message}` : name;
			const annotatedHeader = `${name}: ${message}`;
			// A cached/custom stack may no longer describe the current message. Keep
			// its diagnostics intact and append the annotation; the formatter then
			// deliberately leaves that mismatched stack unfiltered.
			error.stack =
				error.stack === header || error.stack.startsWith(`${header}\n`)
					? annotatedHeader + error.stack.slice(header.length)
					: `${error.stack}\n${annotatedHeader}`;
		}
		error.message = message;
		folded = { type: "result", runId: active.runId, ok: false, error };
		reported = rejections.slice(1);
	}
	for (const reason of reported) {
		const payload = evalErrorPayload(reason);
		hooks.onText(`[unhandled rejection] ${payload.name ?? "Error"}: ${payload.message}\n`);
	}
	return folded;
}

/** The process directory, or `undefined` once it is deleted. */
function processCwd(): string | undefined {
	try {
		return process.cwd();
	} catch {
		return undefined;
	}
}

export class WorkerCore {
	#transport: Transport;
	#runtime: JsRuntime | null = null;
	#runs = new Map<string, ActiveRun>();
	#pendingTools = new Map<string, PendingTool>();
	#recentCellFiles = new Set<string>();
	#lateRejections: string[] = [];
	#omittedLateRejections = 0;
	#unsubscribe: () => void = () => {};
	#uninstallRejectionGuard: () => void;
	#options: WorkerCoreOptions;
	/** Set by a close; a stopped core takes no more messages. */
	#stopped = false;

	constructor(transport: Transport, options: WorkerCoreOptions) {
		this.#transport = transport;
		this.#options = options;
		// The CLI host's inbox replays buffered messages synchronously inside `onMessage`, so a replayed close can stop
		// the core before `onMessage` returns, while the replay goes on to the messages queued behind that close; the
		// rejection guard must already be installed.
		this.#uninstallRejectionGuard = this.#installRejectionGuard();
		const unsubscribe = transport.onMessage(msg => {
			if (!this.#stopped) this.#handle(msg);
		});
		if (this.#stopped) unsubscribe();
		else this.#unsubscribe = unsubscribe;
	}

	/**
	 * Capture unhandled rejections floated by eval-cell code (unawaited async
	 * calls) so they fail the owning run instead of tearing down the worker or —
	 * via the global postmortem handler — the whole session. On the main thread
	 * (same-realm unit harness) only cell-attributable rejections are consumed;
	 * in the dedicated worker realm a rejection during a live run is cell activity even
	 * without a usable stack, while anything else keeps its default fatality.
	 */
	#installRejectionGuard(): () => void {
		if (this.#options.interceptUnhandledRejections) {
			return this.#options.interceptUnhandledRejections(reason => this.#consumeRejection(reason));
		}
		const onRejection = (reason: unknown): void => {
			if (this.#consumeRejection(reason)) return;
			// Not cell-attributable: restore default fatality. Rethrowing from a
			// timer surfaces it as an uncaught exception, which reaches the host
			// as a worker `error` event exactly like an unhandled rejection did
			// before this listener existed.
			setTimeout(() => {
				throw reason;
			}, 0);
		};
		process.on("unhandledRejection", onRejection);
		return () => {
			process.off("unhandledRejection", onRejection);
		};
	}

	/**
	 * Attribute an unhandled rejection to eval-cell code. Live runs are stashed
	 * on the run (folded into its result after the settle drain); finished cells
	 * downgrade to a host-side warn log. Returns false when the rejection is not
	 * cell activity and must keep the default fatal path.
	 */
	#consumeRejection(reason: unknown): boolean {
		const stack = reason instanceof Error && typeof reason.stack === "string" ? reason.stack : undefined;
		if (stack) {
			// The stack can name several cells (helper defined by an earlier cell,
			// called from the live one); the outermost matching frame is the caller
			// that owns the floating promise.
			let owner: ActiveRun | undefined;
			let ownerIndex = -1;
			for (const run of this.#runs.values()) {
				const index = stack.lastIndexOf(run.filename);
				if (index > ownerIndex) {
					ownerIndex = index;
					owner = run;
				}
			}
			if (owner) {
				owner.floatingRejections.push(reason);
				return true;
			}
			let recent: string | undefined;
			let recentIndex = -1;
			for (const filename of this.#recentCellFiles) {
				const index = stack.lastIndexOf(filename);
				if (index > recentIndex) {
					recentIndex = index;
					recent = filename;
				}
			}
			if (recent) {
				const payload = evalErrorPayload(reason);
				if (this.#lateRejections.length < LATE_REJECTION_NOTICES_MAX) {
					this.#lateRejections.push(
						`[unhandled rejection from finished cell ${recent}; missing await?] ${payload.stack ?? `${payload.name ?? "Error"}: ${payload.message}`}\n`,
					);
				} else {
					this.#omittedLateRejections++;
				}
				this.#transport.send({
					type: "log",
					level: "warn",
					msg: "Unhandled rejection from a finished eval cell (missing await?)",
					meta: { filename: recent, error: payload },
				});
				return true;
			}
		}
		if (this.#options.mode === "isolated" && this.#runs.size > 0) {
			// Dedicated eval worker: during a live run, a rejection without a cell
			// frame (e.g. `Promise.reject("msg")` or a library-created reason) is
			// still cell activity — nothing else runs user code in this realm.
			if (this.#runs.size === 1) {
				const only = this.#runs.values().next().value;
				only?.floatingRejections.push(reason);
				return true;
			}
			this.#transport.send({
				type: "log",
				level: "warn",
				msg: "Unhandled rejection during concurrent eval runs; cannot attribute to a cell",
				meta: { error: evalErrorPayload(reason) },
			});
			return true;
		}
		return false;
	}

	#handle(msg: WorkerInbound): void {
		switch (msg.type) {
			case "init":
				try {
					this.#ensureRuntime(msg.snapshot);
					this.#transport.send({ type: "ready" });
				} catch (error) {
					// Same-realm harnesses deliver messages on a microtask. A sync throw
					// from ensureRuntime/setCwd would otherwise become a process-fatal
					// unhandledRejection on the main thread.
					this.#transport.send({ type: "init-failed", error: evalErrorPayload(error) });
				}
				return;
			case "run":
				void this.#runOne(msg.runId, msg.code, msg.filename, msg.snapshot, msg.touchLog);
				return;
			case "tool":
				void this.#invokeTool(msg);
				return;
			case "tool-reply":
				this.#deliverToolReply(msg.id, msg.reply);
				return;
			case "close":
				this.#close();
				return;
		}
	}

	#ensureRuntime(snapshot: SessionSnapshot, currentRunId?: string): JsRuntime {
		this.#syncProcessCwd(snapshot.cwd, currentRunId);
		if (this.#runtime) {
			this.#runtime.setCwd(snapshot.cwd);
			this.#runtime.setPackageRoot(snapshot.packageRoot);
			this.#runtime.setLocalRoots(snapshot.localRoots);
			return this.#runtime;
		}
		this.#runtime = new JsRuntime({
			initialCwd: snapshot.cwd,
			sessionId: snapshot.sessionId,
			localRoots: snapshot.localRoots,
			packageRoot: snapshot.packageRoot,
			// Only here does the process directory belong to the cells; elsewhere it is the host's.
			extraGlobals:
				this.#options.mode === "isolated" && this.#options.chdir ? { __omp_process_cwd__: processCwd } : undefined,
		});
		return this.#runtime;
	}

	#syncProcessCwd(cwd: string, currentRunId?: string): void {
		if (this.#options.mode !== "isolated" || !this.#options.chdir) return;
		try {
			if (process.cwd() === cwd) return;
		} catch {
			// The current cwd was deleted; the chdir below is the recovery.
		}
		// Process cwd is realm-wide state. Moving it while another cell is mid-run
		// would silently redirect that cell's `process.cwd()`, relative fs access,
		// and child spawns, so keep it in place; this run still resolves against
		// its own virtual cwd, and the next cell to start alone lands the move.
		for (const runId of this.#runs.keys()) {
			if (runId === currentRunId) continue;
			this.#transport.send({
				type: "log",
				level: "warn",
				msg: "JS eval subprocess kept its process cwd: other cells are mid-run",
				meta: { cwd },
			});
			return;
		}
		try {
			this.#options.chdir(cwd);
		} catch (error) {
			// `process.chdir` throws when the session cwd no longer exists; keep
			// the cell on the runtime's virtual cwd instead of failing the run.
			this.#transport.send({
				type: "log",
				level: "warn",
				msg: "JS eval subprocess could not enter the session cwd",
				meta: { cwd, error: evalErrorPayload(error) },
			});
		}
	}

	async #runOne(
		runId: string,
		code: string,
		filename: string,
		snapshot: SessionSnapshot,
		touchLog: RunTouchLog | undefined,
	): Promise<void> {
		const active: ActiveRun = { runId, filename, floatingRejections: [] };
		this.#runs.set(runId, active);
		const hooks: RuntimeHooks = {
			onText: chunk => this.#transport.send({ type: "text", runId, chunk }),
			onDisplay: output => this.#transport.send({ type: "display", runId, output }),
			callTool: (name, args, signal) => this.#callTool(active, name, args, signal),
		};
		for (const notice of this.#lateRejections.splice(0)) hooks.onText(notice);
		if (this.#omittedLateRejections > 0) {
			hooks.onText(`[+${this.#omittedLateRejections} more late rejections]\n`);
			this.#omittedLateRejections = 0;
		}
		let result: RunResult;
		try {
			const runtime = this.#ensureRuntime(snapshot, runId);
			if (snapshot.packagesInstalled && snapshot.packageRoot) {
				await runtime.forgetInstalledPackages(snapshot.packageRoot);
			}
			// An isolated worker owns its realm's modules; inline, the realm is the host's.
			if (touchLog && this.#options.mode === "isolated") trackRun(touchLog, () => runtime.touchLog());
			runtime.setCwd(snapshot.cwd);
			runtime.syncPreludes(snapshot.preludes ?? []);
			const value = await runtime.run(code, filename, hooks, {
				runId,
				cwd: snapshot.cwd,
				localRoots: snapshot.localRoots ?? {},
				touchLog,
			});
			runtime.echo(value, hooks);
			result = { type: "result", runId, ok: true };
		} catch (error) {
			result = { type: "result", runId, ok: false, error: evalErrorPayload(error) };
		}
		try {
			// One event-loop turn so rejections the cell already floated surface
			// while this run can still own them (rejection callbacks run before
			// timers fire).
			await Bun.sleep(0);
			result = foldFloatingRejections(active, result, hooks);
		} finally {
			this.#runs.delete(runId);
			this.#rememberCellFile(filename);
			this.#transport.send(result);
		}
	}

	async #invokeTool(msg: Extract<WorkerInbound, { type: "tool" }>): Promise<void> {
		const active: ActiveRun = {
			runId: msg.runId,
			filename: `tool-${msg.runId}`,
			floatingRejections: [],
		};
		this.#runs.set(msg.runId, active);
		const hooks: RuntimeHooks = {
			onText: chunk => this.#transport.send({ type: "text", runId: msg.runId, chunk }),
			onDisplay: output => this.#transport.send({ type: "display", runId: msg.runId, output }),
			callTool: (name, args, signal) => this.#callTool(active, name, args, signal),
		};

		try {
			const runtime = this.#runtime;
			if (!runtime) throw new ToolError("JavaScript kernel is not running");
			const rawRegistry = runtime.getGlobal("__omp_tools__");
			const tools = new Map<string, KernelToolSpec>();
			if (rawRegistry instanceof Map) {
				for (const [name, value] of rawRegistry) {
					if (typeof name === "string" && isKernelToolSpec(value)) tools.set(name, value);
				}
			}

			let envelope: Record<string, unknown>;
			if (msg.op === "describe") {
				const names = msg.names.length > 0 ? msg.names : [...tools.keys()];
				envelope = {
					ok: true,
					tools: names.flatMap(name => {
						const spec = tools.get(name);
						return spec ? [{ name: spec.name, description: spec.description, parameters: spec.parameters }] : [];
					}),
					missing: names.filter(name => !tools.has(name)),
				};
			} else {
				const spec = tools.get(msg.name);
				if (!spec) throw new ToolError(`tool ${JSON.stringify(msg.name)} is not defined`);
				const value = await runtime.runCallback(msg.runId, hooks, () => spec.fn(msg.args ?? {}));
				let cloneable: unknown;
				try {
					cloneable = structuredClone(value);
				} catch {
					cloneable = String(value);
				}
				envelope = { ok: true, value: cloneable };
			}
			this.#transport.send({ type: "result", runId: msg.runId, ok: true, value: envelope });
		} catch (error) {
			this.#transport.send({ type: "result", runId: msg.runId, ok: false, error: evalErrorPayload(error) });
		} finally {
			this.#runs.delete(msg.runId);
			this.#rememberCellFile(active.filename);
		}
	}

	#rememberCellFile(filename: string): void {
		this.#recentCellFiles.delete(filename);
		this.#recentCellFiles.add(filename);
		if (this.#recentCellFiles.size > RECENT_CELL_FILES_MAX) {
			const oldest = this.#recentCellFiles.values().next().value;
			if (oldest !== undefined) this.#recentCellFiles.delete(oldest);
		}
	}

	async #callTool(active: ActiveRun, name: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
		const id = `tc-${active.runId}-${crypto.randomUUID()}`;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.#pendingTools.set(id, { resolve, reject });
		// The cell's own abort signal for this call (e.g. a codemode script ending or timing out) settles it at
		// once with the signal's reason and cancels the host-side call; a tool that ignores its cancel cannot
		// hold the cell's await, and its late reply finds no pending call.
		const cancel = (): void => {
			if (!this.#pendingTools.delete(id)) return;
			reject(signal!.reason);
			try {
				this.#transport.send({ type: "tool-cancel", id, runId: active.runId });
			} catch {
				// Transport gone: the pending call is failed by close/release.
			}
		};
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			this.#transport.send({ type: "tool-call", id, runId: active.runId, name, args });
		} catch (error) {
			// Non-serializable args (DataCloneError from postMessage / IPC send).
			// No reply will ever arrive; fail this call instead of stranding a
			// pending entry until close.
			this.#pendingTools.delete(id);
			reject(error);
		}
		try {
			return await promise;
		} catch (error) {
			// Bridge errors are constructed outside the cell, so retain its origin
			// even when the call rejects after the run has finished.
			this.#rememberCellFile(active.filename);
			// The signal's reason belongs to the cell and may be shared by other calls: rethrow it untouched.
			if (error instanceof Error && error !== signal?.reason) {
				let call = name;
				if (name === "__prelude__" && isRecord(args) && typeof args.name === "string") {
					call = args.name;
					if (isRecord(args.parameters) && typeof args.parameters.action === "string") {
						call += `.${args.parameters.action}`;
					}
				}
				error.stack = `${error.stack ?? error.message}\n    at ${call} (${active.filename})`;
			}
			throw error;
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}

	#deliverToolReply(id: string, reply: ToolReply): void {
		const pending = this.#pendingTools.get(id);
		if (!pending) return;
		this.#pendingTools.delete(id);
		if (reply.ok) pending.resolve(reply.value);
		else pending.reject(errorFromRunPayload(reply.error));
	}

	/** Fails pending tool calls, forgets runs, and disposes the runtime: what closing and disposing share. */
	#releaseRuntime(): void {
		for (const pending of this.#pendingTools.values()) {
			pending.reject(new ToolError("JS worker closed"));
		}
		this.#pendingTools.clear();
		this.#runs.clear();
		this.#runtime?.dispose?.();
		this.#runtime = null;
	}

	#close(): void {
		this.#stopped = true;
		this.#releaseRuntime();
		this.#transport.send({ type: "closed" });
		this.#uninstallRejectionGuard();
		this.#unsubscribe();
		this.#transport.close();
	}

	dispose(): void {
		this.#releaseRuntime();
		this.#uninstallRejectionGuard();
		this.#unsubscribe();
		try {
			this.#transport.close();
		} catch {
			// Ignore
		}
	}
}
