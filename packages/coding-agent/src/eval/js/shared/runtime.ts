import { AsyncLocalStorage } from "node:async_hooks";
import { Console } from "node:console";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Writable } from "node:stream";
import * as util from "node:util";
import * as vm from "node:vm";

// Subpath imports only: the computer worker's readiness graph includes this runtime and must not
// load pi_natives (verified under `--no-addons`); the `@oh-my-pi/pi-utils` barrel loads it eagerly.
import * as logger from "@oh-my-pi/pi-utils/logger";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

import type { EvalTableColumn } from "../../../tools/details/eval";
import { type EvalDisplayOutput, evalImageMetadata } from "../../types";
import { indexPreludeSnippets, samePreludeSnippet } from "../../prelude-sync";
import type { EvalPreludeSource } from "../worker-protocol";
import { createHelpers, type HelperBundle } from "./helpers";
import { awaitMaybePromise, indirectEval } from "./indirect-eval";
import { LocalModuleLoader } from "./local-module-loader";
import { JAVASCRIPT_PRELUDE_SOURCE } from "./prelude";
import type { RunTouchLog } from "../worker-protocol";
import { trackedBuiltin } from "./file-tracking";
import { diagnoseCellSyntaxError, wrapCode } from "./rewrite-imports";
import type { JsStatusEvent } from "./types";

/** The run's print sites (see {@link admitView}), kept on its hooks. */
const kViewSites: unique symbol = Symbol("eval.viewSites");

/**
 * Per-run callbacks. Runtime globals resolve these from AsyncLocalStorage so
 * overlapping async cells can route output/tool calls back to their own run.
 */
export interface RuntimeHooks {
	/** The small views each print site sent this run, or -1 once it sent a full-size one. */
	[kViewSites]?: Map<string, number>;
	onText(chunk: string): void;
	onDisplay(output: EvalDisplayOutput): void;
	callTool(name: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
	/**
	 * Called by `run` right before the cell's code is evaluated, once compiling it (which may load Babel) finished;
	 * a throw fails the run without evaluating the cell.
	 */
	onEvaluate?(): void;
}

/**
 * Bridged tool results carry image blocks as a base64 `images` array that no
 * cell code consumes. Emit each block as an image display output so the model
 * receives real image content — matching the direct tool path — and replace
 * the payload with a note so echoing the result cannot flood the transcript
 * with base64.
 */
export function surfaceBridgedToolImages(value: unknown, onDisplay?: (output: EvalDisplayOutput) => void): unknown {
	if (!isRecord(value)) return value;
	const { images, ...rest } = value;
	if (!Array.isArray(images) || images.length === 0) return value;
	let displayed = 0;
	for (const image of images) {
		if (!isRecord(image)) continue;
		const { data, mimeType } = image;
		if (typeof data !== "string" || typeof mimeType !== "string") continue;
		onDisplay?.({ type: "image", data, mimeType, ...evalImageMetadata(image) });
		displayed++;
	}
	if (displayed === 0) return value;
	return { ...rest, images: `(${displayed} image${displayed === 1 ? "" : "s"} displayed)` };
}

export interface RunContext {
	runId: string;
	hooks: RuntimeHooks;
	cwd: string;
	/** Internal-URL roots the run started with; a later run's {@link JsRuntime.setLocalRoots} must not move them. */
	localRoots: Record<string, string>;
	filename?: string;
	/** Where the run logs what it changes (`file-tracking.ts`). */
	touchLog?: RunTouchLog;
	finalExpressionSet: boolean;
	finalExpressionValue: unknown;
	/** False once the cell returns, even in async work that inherited its context. */
	active: boolean;
}

export interface RuntimeOptions {
	initialCwd: string;
	sessionId: string;
	/**
	 * Extra globals installed alongside `__omp_helpers__` / prelude. Use for stable, lifetime-
	 * of-the-worker bindings (e.g. browser's `page`, `browser`). Per-run scope should be set
	 * via `setRunScope()` instead.
	 */
	extraGlobals?: Record<string, unknown>;
	/**
	 * On-disk roots the helpers substitute for internal-URL schemes (e.g.
	 * `{ local: "/…/artifacts/local" }`). Stable for the worker's lifetime.
	 */
	localRoots?: Record<string, string>;
	/** Selected package directory consulted after the importing file's project. */
	packageRoot?: string;
}

// Strict base64: characters from the standard alphabet plus optional `=` padding, and a
// length that is a multiple of four. URL-safe base64 and embedded whitespace are not
// accepted — the Anthropic API only honors strict base64 in image sources.
const BASE64_STRICT_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DECIMAL_CSV_RE = /^\d{1,3}(?:,\d{1,3})*$/;

const PRELUDE_GLOBAL_KEYS = [
	"__omp_js_prelude_loaded__",
	"__omp_orchestration_loaded__",
	"__omp_tools__",
	"console",
	"print",
	"tool",
	"functions",
	"completion",
	"output",
	"agent",
	"wait",
	"AgentHandle",
	"CompletionHandle",
	"judge",
	"judgeBatch",
	"JudgmentBatch",
	"JudgmentItem",
	"workpool",
	"WorkPool",
	"log",
	"phase",
	"budget",
	"read",
	"write",
	"env",
	"sh",
];

function isStrictBase64(s: string): boolean {
	if (s.length === 0 || s.length % 4 !== 0) return false;
	return BASE64_STRICT_RE.test(s);
}

/**
 * Normalize the `data` field of a printed `{ type: "image", data, mimeType }` record
 * into strict base64. Accepts:
 *   - already-valid base64 strings (passed through verbatim)
 *   - `Uint8Array` / `Buffer` / `ArrayBuffer` / typed array views
 *   - `{ type: "Buffer", data: number[] }` (the shape Node serializes Buffers to via
 *     `JSON.stringify`)
 *   - decimal-CSV byte strings (the output of `uint8array.toString("base64")`, which
 *     silently ignores the encoding argument and returns `Array.prototype.toString` —
 *     a footgun for callers expecting `Buffer.toString` semantics)
 * Returns `null` if no recovery is possible.
 */
function coerceImageBase64(data: unknown): string | null {
	if (typeof data === "string") {
		if (isStrictBase64(data)) return data;
		if (DECIMAL_CSV_RE.test(data)) {
			const parts = data.split(",");
			const bytes = new Uint8Array(parts.length);
			for (let i = 0; i < parts.length; i++) {
				const n = Number(parts[i]);
				if (!Number.isInteger(n) || n < 0 || n > 255) return null;
				bytes[i] = n;
			}
			return Buffer.from(bytes).toString("base64");
		}
		return null;
	}
	if (data instanceof Uint8Array) return Buffer.from(data).toString("base64");
	if (data instanceof ArrayBuffer) return Buffer.from(data).toString("base64");
	if (ArrayBuffer.isView(data)) {
		const view = data as ArrayBufferView;
		return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64");
	}
	if (data && typeof data === "object") {
		const obj = data as { type?: unknown; data?: unknown };
		if (obj.type === "Buffer" && Array.isArray(obj.data)) {
			const arr = obj.data as unknown[];
			const bytes = new Uint8Array(arr.length);
			for (let i = 0; i < arr.length; i++) {
				const n = arr[i];
				if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 255) return null;
				bytes[i] = n;
			}
			return Buffer.from(bytes).toString("base64");
		}
	}
	return null;
}

/** Compiles `source` as a global script without running it (matches indirect eval semantics). */
function compiles(source: string): boolean {
	try {
		new vm.Script(source);
		return true;
	} catch {
		return false;
	}
}

/**
 * Shared JS runtime for the eval worker and the browser tab worker. Owns the prelude,
 * helper bag, console bridge, and indirect-eval execution. Emits text/output/tool-call
 * back through `RuntimeHooks` that the embedder supplies — wire format is the embedder's
 * concern.
 */
export class JsRuntime {
	#globalOwner = Symbol("JsRuntime globals");
	#ownedGlobalKeys = new Set<string>();
	#reservedGlobalKeys = new Set<string>();
	#installedPreludes = new Map<string, EvalPreludeSource>();
	#disposed = false;
	#guestConsole: OutputProperty = { value: undefined };

	#ownGlobal(key: string): void {
		if (this.#ownedGlobalKeys.has(key)) return;
		claimGlobalKey(key, this.#globalOwner);
		this.#ownedGlobalKeys.add(key);
	}

	#releaseGlobal(key: string): void {
		if (!this.#ownedGlobalKeys.delete(key)) return;
		releaseGlobalKey(key, this.#globalOwner);
	}

	#activateGlobals(action: string): void {
		if (this.#disposed) throw new Error(`Cannot ${action} on a disposed JS runtime`);
		activateGlobalOwner(this.#globalOwner, this.#ownedGlobalKeys, action);
	}

	/**
	 * Capture the current values of every owned global back into this owner's
	 * global stack. A cell may rebind a reserved injected global (e.g.
	 * `var fs = await import("node:fs/promises")`); without this, the next
	 * `activateGlobalOwner` would restore the install-time value and silently
	 * clobber the reassignment. Called after each run so bindings persist across
	 * cells like the eval persistence contract promises.
	 */
	#recordGlobals(): void {
		for (const key of this.#ownedGlobalKeys) recordGlobalValue(key, this.#globalOwner);
	}

	readonly helpers: HelperBundle;
	#cwd: string;
	#session: { cwd: string; sessionId: string };
	readonly sessionId: string;
	#env: Map<string, string>;
	#als = new AsyncLocalStorage<RunContext>();
	#moduleLoader: LocalModuleLoader;
	#localRoots: Record<string, string>;

	constructor(opts: RuntimeOptions) {
		this.#cwd = opts.initialCwd;
		this.#session = { cwd: opts.initialCwd, sessionId: opts.sessionId };
		this.sessionId = opts.sessionId;
		this.#env = new Map();
		this.#moduleLoader = new LocalModuleLoader(this.sessionId);
		this.#moduleLoader.setPackageRoot(opts.packageRoot);
		this.#localRoots = opts.localRoots ?? {};
		this.helpers = createHelpers({
			cwd: () => this.#activeCwd(),
			env: this.#env,
			localRoots: () => this.#als.getStore()?.localRoots ?? this.#localRoots,
			writeText: async (filePath, text) => {
				const hooks = this.#activeHooks("write");
				// Outside a run there is no host session to journal it under; write in place.
				// `__write__`: host handler in `eval/write-bridge.ts`.
				if (hooks) await hooks.callTool("__write__", { path: filePath, content: text });
				else await Bun.write(filePath, text);
			},
			emitStatus: event => this.#activeHooks("emitStatus")?.onDisplay({ type: "status", event }),
		});
		this.#install(opts.extraGlobals);
	}

	/** The touch log of the run whose code is executing now; undefined outside a run or when it keeps none. */
	touchLog(): RunTouchLog | undefined {
		return this.#als.getStore()?.touchLog;
	}

	get cwd(): string {
		return this.#cwd;
	}

	setCwd(cwd: string): void {
		if (this.#disposed) throw new Error("Cannot set cwd on a disposed JS runtime");
		// Always stamp the runtime and session state: WorkerCore/browser/cmux call
		// setCwd from init and pre-run paths that may race another same-realm
		// runtime, and a throw here used to escape the harness microtask path as
		// a fatal unhandledRejection that killed the whole session.
		// #session is the same object saved in this owner's global stack entry,
		// so the new cwd survives deferred activation and is visible to this
		// runtime's next run; run()/setRunScope still assert exclusive ownership.
		this.#cwd = cwd;
		this.#session.cwd = cwd;
		if (!activeGlobalRun || activeGlobalRun.owner === this.#globalOwner) {
			this.#activateGlobals("set cwd");
		}
	}

	setPackageRoot(packageRoot: string | undefined): void {
		if (this.#disposed) throw new Error("Cannot set package root on a disposed JS runtime");
		this.#moduleLoader.setPackageRoot(packageRoot);
	}

	/** The session's internal-URL roots move with it (a re-adopted session has a new artifacts dir). */
	setLocalRoots(localRoots: Record<string, string> | undefined): void {
		this.#localRoots = localRoots ?? {};
	}

	/**
	 * Install per-run globals. Intended for run-scoped state (browser's `tab`, `wait`,
	 * etc.). Overwrites previous assignments — caller is responsible for any
	 * cleanup it wants.
	 */
	setRunScope(scope: Record<string, unknown>): void {
		this.#activateGlobals("set run scope");
		for (const key in scope) {
			if (key === "console") {
				this.#guestConsole.value = scope[key];
				continue;
			}
			this.#ownGlobal(key);
			(globalThis as Record<string, unknown>)[key] = scope[key];
			recordGlobalValue(key, this.#globalOwner);
		}
	}

	/**
	 * Synchronize enabled capability snippets before an ordinary eval cell.
	 * Unchanged sources retain their objects; removed or replaced definitions
	 * release every declared global before replacement source runs.
	 */
	syncPreludes(preludes: readonly EvalPreludeSource[]): void {
		if (preludes.length === 0 && this.#installedPreludes.size === 0) return;
		this.#activateGlobals("sync eval preludes");
		const desired = indexPreludeSnippets(preludes, name => this.#reservedGlobalKeys.has(name));

		for (const [name, installed] of this.#installedPreludes) {
			const next = desired.get(name);
			if (next && samePreludeSnippet(next, installed)) continue;
			for (const exported of installed.exports) this.#releaseGlobal(exported);
			this.#installedPreludes.delete(name);
		}

		for (const [name, prelude] of desired) {
			if (this.#installedPreludes.has(name)) continue;
			for (const exported of prelude.exports) this.#ownGlobal(exported);
			try {
				indirectEval(prelude.source, `[eval-prelude:${name}]`);
				for (const exported of prelude.exports) recordGlobalValue(exported, this.#globalOwner);
				this.#installedPreludes.set(name, {
					name,
					exports: [...prelude.exports],
					source: prelude.source,
				});
			} catch (error) {
				for (const exported of prelude.exports) this.#releaseGlobal(exported);
				throw error;
			}
		}
	}

	/** Read a prelude-owned global from this runtime's active global set. */
	getGlobal(name: string): unknown {
		this.#activateGlobals("read runtime global");
		return name === "console" ? this.#guestConsole.value : Reflect.get(globalThis, name);
	}

	/** Invoke a callback inside this runtime's async run context. */
	runCallback<T>(runId: string, hooks: RuntimeHooks, callback: () => T | Promise<T>): Promise<T> {
		return this.#withRun(
			"run callback",
			{
				runId,
				hooks,
				cwd: this.#cwd,
				localRoots: this.#localRoots,
				finalExpressionSet: false,
				finalExpressionValue: undefined,
				active: true,
			},
			callback,
		);
	}

	run(
		code: string,
		filename: string | undefined,
		hooks: RuntimeHooks,
		options: { runId?: string; cwd?: string; localRoots?: Record<string, string>; touchLog?: RunTouchLog } = {},
	): Promise<unknown> {
		const context: RunContext = {
			runId: options.runId ?? crypto.randomUUID(),
			hooks,
			cwd: options.cwd ?? this.#cwd,
			localRoots: options.localRoots ?? this.#localRoots,
			filename,
			touchLog: options.touchLog,
			finalExpressionSet: false,
			finalExpressionValue: undefined,
			active: true,
		};
		return this.#withRun("run code", context, async () => {
			const wrapped = await wrapCode(code);
			let value: unknown;
			hooks.onEvaluate?.();
			try {
				value = indirectEval(wrapped.source, filename);
			} catch (error) {
				// The engine's own compile SyntaxError has no usable cell position; surface Babel's.
				// Sync cells run inside indirectEval, so a SyntaxError may also be a runtime one
				// (e.g. JSON.parse); only diagnose when the source itself fails to compile as a script.
				if (error instanceof SyntaxError && !compiles(wrapped.source)) {
					throw (await diagnoseCellSyntaxError(code)) ?? error;
				}
				throw error;
			}
			if (wrapped.finalExpressionReturned) {
				const awaited = await awaitMaybePromise(value);
				if (context.finalExpressionSet) {
					const finalValue = context.finalExpressionValue;
					context.finalExpressionSet = false;
					context.finalExpressionValue = undefined;
					const settled = await awaitMaybePromise(finalValue);
					return wrapped.finalExpressionSuppressed ? undefined : settled;
				}
				return awaited;
			}
			// Classification is best-effort; keep the engine's completion for valid syntax
			// the parser does not understand rather than silently dropping its result.
			if (wrapped.finalExpressionReturned === null) return await awaitMaybePromise(value);
			// The async wrapper's value is an explicit top-level `return`. A plain script's completion
			// value is whatever statement ran last (an `if` body, the expression before a trailing
			// `const`); as in Python, that is not the cell's result.
			if (wrapped.asyncWrapped) return await awaitMaybePromise(value);
			// Discard the displayed value, not its failure: assigned promises must still
			// settle inside this run instead of rejecting unhandled in a persistent worker.
			await awaitMaybePromise(value);
			return undefined;
		});
	}

	async #withRun<T>(action: string, context: RunContext, callback: () => T | Promise<T>): Promise<T> {
		this.#activateGlobals(action);
		const run = (activeGlobalRun ??= this.#captureOutput());
		run.depth++;
		try {
			return await this.#als.run(context, callback);
		} finally {
			context.active = false;
			try {
				this.#recordGlobals();
			} finally {
				// A disposed owner's late leave must not touch another owner's output or depth.
				if (activeGlobalRun === run && --run.depth === 0) closeGlobalRun(run);
			}
		}
	}

	#captureOutput(): GlobalRun {
		const activeHooks = () => {
			const run = this.#als.getStore();
			return !this.#disposed && run?.active ? run.hooks : undefined;
		};
		const restoreConsole = scopeOutputProperty(globalThis, "console", this.#guestConsole, activeHooks);
		const restoreStdout = captureStream(process.stdout, activeHooks);
		const restoreStderr = captureStream(process.stderr, activeHooks);
		return {
			owner: this.#globalOwner,
			depth: 0,
			activeHooks,
			restoreOutput() {
				restoreStderr();
				restoreStdout();
				restoreConsole();
			},
		};
	}

	/** Echoes a cell's final value exactly as `console.log(value)` would; `undefined` prints nothing. */
	echo(value: unknown, hooks: RuntimeHooks): void {
		if (value === undefined) return;
		logConsoleArgs("log", [value], hooks);
	}

	#activeCwd(): string {
		return this.#als.getStore()?.cwd ?? this.#cwd;
	}

	#activeFilename(): string | undefined {
		const filename = this.#als.getStore()?.filename;
		return filename && path.isAbsolute(filename) ? filename : undefined;
	}

	#activeHooks(action: string): RuntimeHooks | undefined {
		const hooks = this.#als.getStore()?.hooks;
		if (!hooks) {
			logger.warn("js runtime helper called outside an active run", { action });
		}
		return hooks;
	}

	#activeRequire(moduleUrlOrPath?: string): NodeJS.Require {
		return this.#moduleLoader.requireForFile(moduleUrlOrPath ?? this.#activeFilename(), this.#activeCwd());
	}

	#moduleFilename(moduleUrlOrPath?: string): string {
		return (
			this.#moduleLoader.filenameForUrl(moduleUrlOrPath ?? this.#activeFilename()) ??
			path.join(this.#activeCwd(), "[eval]")
		);
	}

	#moduleDirname(moduleUrlOrPath?: string): string {
		return this.#moduleLoader.dirnameForUrl(moduleUrlOrPath ?? this.#activeFilename(), this.#activeCwd());
	}

	#buildDynamicRequire(): NodeJS.Require {
		const dynamicRequire = ((id: string) => this.#activeRequire()(id)) as NodeJS.Require;
		const resolve = ((id: string, options?: { paths?: string[] }) =>
			this.#activeRequire().resolve(id, options)) as NodeJS.Require["resolve"] & {
			paths(request: string): string[] | null;
		};
		resolve.paths = request => this.#activeRequire().resolve.paths(request);
		Object.defineProperties(dynamicRequire, {
			resolve: { value: resolve, configurable: true },
			cache: { get: () => this.#activeRequire().cache, configurable: true },
			extensions: { get: () => this.#activeRequire().extensions, configurable: true },
			main: { get: () => this.#activeRequire().main, configurable: true },
		});
		return dynamicRequire;
	}

	#install(extraGlobals: Record<string, unknown> | undefined): void {
		// Constructing a runtime while another same-realm runtime is mid-run would
		// silently replace the live runtime's globals (Object.assign + prelude eval
		// below). Fail before any global/stack mutation; WorkerCore reports it as
		// init-failed instead of corrupting the active run.
		assertCanUseGlobalOwner(this.#globalOwner, "initialize a JS runtime");
		const injected: Record<string, unknown> = {
			__omp_session__: this.#session,
			// A previous runtime may still own its initialized prelude globals.
			// This runtime needs its own console bridge, not the restored host console.
			__omp_js_prelude_loaded__: false,
			__omp_helpers__: this.helpers,
			__omp_call_tool__: async (name: string, args: unknown, options?: { signal?: AbortSignal }) => {
				const hooks = this.#activeHooks("tool");
				if (!hooks) return undefined;
				const signal = options?.signal instanceof AbortSignal ? options.signal : undefined;
				// Every embedder of this runtime gets the pre-aborted guarantee, even those whose hooks drop `signal`.
				signal?.throwIfAborted();
				return surfaceBridgedToolImages(await hooks.callTool(name, args, signal), hooks.onDisplay);
			},
			__omp_prelude__: async (name: string, parameters: unknown) => {
				const hooks = this.#activeHooks("prelude");
				if (!hooks) return undefined;
				const payload = { name, parameters };
				return surfaceBridgedToolImages(await hooks.callTool("__prelude__", payload), hooks.onDisplay);
			},
			__omp_import__: async (source: string, options?: ImportCallOptions) => {
				const filename = this.#activeFilename();
				const baseDir = filename ? path.dirname(filename) : this.#activeCwd();
				const resolved = await this.#moduleLoader.resolveForRun(baseDir, source);
				if (resolved.mode === "local") return resolved.value;
				const target = resolved.target;
				return trackedBuiltin(target, options !== undefined ? await import(target, options) : await import(target));
			},
			__omp_import_from__: async (moduleUrl: string, source: string, options?: ImportCallOptions) => {
				const resolved = await this.#moduleLoader.resolveForModule(moduleUrl, source, this.#activeCwd());
				if (resolved.mode === "local") return resolved.value;
				const target = resolved.target;
				return trackedBuiltin(target, options !== undefined ? await import(target, options) : await import(target));
			},
			__omp_get_require__: (moduleUrl?: string) => this.#activeRequire(moduleUrl),
			__omp_get_filename__: (moduleUrl?: string) => this.#moduleFilename(moduleUrl),
			__omp_get_dirname__: (moduleUrl?: string) => this.#moduleDirname(moduleUrl),
			__omp_emit_status__: (op: string, data: Record<string, unknown> = {}) => {
				const event: JsStatusEvent = { op, ...data };
				this.#activeHooks("emitStatus")?.onDisplay({ type: "status", event });
			},
			__omp_log__: (level: string, ...args: unknown[]) => {
				const hooks = this.#activeHooks("log");
				if (hooks) logConsoleArgs(level, args, hooks, callSite);
			},
			__omp_table__: (...args: unknown[]) => {
				const hooks = this.#activeHooks("table");
				if (!hooks) return;
				let buffer = "";
				const stream = new Writable({
					write(chunk, _enc, cb) {
						buffer += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
						cb();
					},
				});
				const tableConsole = new Console({ stdout: stream, colorMode: false });
				// `table` is missing from some @types/node Console shapes, but the
				// Node runtime always provides it.
				const tableCapable = tableConsole as unknown as { table: (...args: unknown[]) => void };
				tableCapable.table(...args);
				hooks.onText(buffer.endsWith("\n") ? buffer : `${buffer}\n`);
				const table = parseConsoleTable(buffer);
				if (table) hooks.onDisplay({ type: "view", text: buffer, view: table });
			},
			__omp_set_final_expr__: (value: unknown) => {
				const context = this.#als.getStore();
				if (!context) {
					logger.warn("js runtime final expression set outside an active run");
					return;
				}
				context.finalExpressionSet = true;
				context.finalExpressionValue = value;
			},
			webcrypto: crypto,
			// `process` is intentionally not overridden — user code gets the host worker's real
			// `process` object. Subsetting it caused segfaults in workers that share state with
			// puppeteer/worker_threads internals.
			require: this.#buildDynamicRequire(),
			createRequire,
			fs,
		};

		const allGlobalKeys = new Set<string>([
			...Object.keys(injected),
			...Object.keys(extraGlobals ?? {}),
			...PRELUDE_GLOBAL_KEYS,
		]);

		this.#reservedGlobalKeys = allGlobalKeys;
		for (const key of allGlobalKeys) {
			if (key !== "console") this.#ownGlobal(key);
		}

		const hostConsole = globalThis.console;
		try {
			Object.assign(globalThis, injected, extraGlobals ?? {});
			// The prelude assigns its console bridge and aliases after helpers are in place.
			indirectEval(JAVASCRIPT_PRELUDE_SOURCE);
			this.#guestConsole.value = globalThis.console;
		} finally {
			globalThis.console = hostConsole;
		}
		this.#recordGlobals();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		// Disposal releases realm run ownership, so a run abandoned by timeout cannot hold it forever.
		if (activeGlobalRun?.owner === this.#globalOwner) closeGlobalRun(activeGlobalRun);
		for (const key of this.#ownedGlobalKeys) releaseGlobalKey(key, this.#globalOwner);
		this.#ownedGlobalKeys.clear();
		this.#reservedGlobalKeys.clear();
		this.#installedPreludes.clear();
	}
}

interface GlobalSnapshot {
	exists: boolean;
	value: unknown;
}

interface GlobalOwnerEntry {
	owner: symbol;
	value: unknown;
}

interface GlobalStack {
	base: GlobalSnapshot;
	entries: GlobalOwnerEntry[];
}

// Same-realm harnesses and cmux tabs can create multiple JsRuntime instances in one Bun realm.
// Track reserved helper globals by owner so disposing one runtime restores the next active
// owner (or the original process global after the last owner), not a stale snapshot.
const GLOBAL_STACKS = new Map<string, GlobalStack>();

function snapshotGlobal(key: string): GlobalSnapshot {
	return {
		exists: key in globalThis,
		value: (globalThis as Record<string, unknown>)[key],
	};
}

function restoreGlobal(key: string, state: GlobalSnapshot): void {
	if (state.exists) {
		(globalThis as Record<string, unknown>)[key] = state.value;
	} else {
		delete (globalThis as Record<string, unknown>)[key];
	}
}

function claimGlobalKey(key: string, owner: symbol): void {
	let stack = GLOBAL_STACKS.get(key);
	if (!stack) {
		stack = { base: snapshotGlobal(key), entries: [] };
		GLOBAL_STACKS.set(key, stack);
	}
	stack.entries.push({ owner, value: (globalThis as Record<string, unknown>)[key] });
}

function recordGlobalValue(key: string, owner: symbol): void {
	const stack = GLOBAL_STACKS.get(key);
	const entry = stack?.entries.findLast(item => item.owner === owner);
	if (entry) entry.value = (globalThis as Record<string, unknown>)[key];
}

function releaseGlobalKey(key: string, owner: symbol): void {
	const stack = GLOBAL_STACKS.get(key);
	if (!stack) return;
	const index = stack.entries.findIndex(entry => entry.owner === owner);
	if (index === -1) return;
	const wasTop = index === stack.entries.length - 1;
	stack.entries.splice(index, 1);
	if (!wasTop) return;
	const next = stack.entries.at(-1);
	if (next) {
		(globalThis as Record<string, unknown>)[key] = next.value;
		return;
	}
	restoreGlobal(key, stack.base);
	GLOBAL_STACKS.delete(key);
}

// Plain globalThis cannot safely serve two different runtimes at the same instant:
// helpers dereference reserved globals on every call. Sequential cmux tab revisits
// re-activate their owner stack; overlapping cross-runtime runs fail explicitly.
interface GlobalRun {
	owner: symbol;
	depth: number;
	activeHooks: () => RuntimeHooks | undefined;
	restoreOutput: () => void;
}

let activeGlobalRun: GlobalRun | undefined;

function assertCanUseGlobalOwner(owner: symbol, action: string): void {
	if (!activeGlobalRun || activeGlobalRun.owner === owner) return;
	throw new Error(`Cannot ${action} while another same-realm JS runtime is running`);
}

function activateGlobalOwner(owner: symbol, keys: Iterable<string>, action: string): void {
	assertCanUseGlobalOwner(owner, action);
	for (const key of keys) {
		const stack = GLOBAL_STACKS.get(key);
		const index = stack?.entries.findIndex(entry => entry.owner === owner) ?? -1;
		if (!stack || index === -1) throw new Error(`Cannot ${action} on a disposed JS runtime`);
		const entry = stack.entries[index];
		stack.entries.splice(index, 1);
		stack.entries.push(entry);
		(globalThis as Record<string, unknown>)[key] = entry.value;
	}
}

function closeGlobalRun(run: GlobalRun): void {
	activeGlobalRun = undefined;
	run.restoreOutput();
}

interface OutputProperty {
	value: unknown;
}

/** Present the guest binding only in an active cell; unrelated host tasks still see their original binding. */
function scopeOutputProperty(
	target: object,
	key: string,
	guest: OutputProperty,
	activeHooks: () => RuntimeHooks | undefined,
): () => void {
	let host = Object.getOwnPropertyDescriptor(target, key);
	const inherited = host ? undefined : Reflect.get(target, key);
	Object.defineProperty(target, key, {
		configurable: true,
		enumerable: host?.enumerable ?? false,
		get() {
			if (activeHooks()) return guest.value;
			if (!host) return inherited;
			return "value" in host ? host.value : host.get?.call(target);
		},
		set(value: unknown) {
			if (activeHooks()) guest.value = value;
			else if (host && !("value" in host)) host.set?.call(target, value);
			else {
				host ??= { configurable: true, enumerable: true, writable: true };
				host.value = value;
			}
		},
	});
	return () => {
		if (host) Object.defineProperty(target, key, host);
		else Reflect.deleteProperty(target, key);
	};
}

/** Route explicit writes without replacing the real `process` object or adding a newline. */
function captureStream(stream: NodeJS.WriteStream, activeHooks: () => RuntimeHooks | undefined): () => void {
	const original = stream.write;
	const write = function (chunk: unknown, encoding?: unknown, callback?: unknown): boolean {
		// A module may retain this function across cells and runtime owners.
		const hooks = activeGlobalRun?.activeHooks();
		if (!hooks) return Reflect.apply(original, stream, arguments);
		const cb = typeof encoding === "function" ? encoding : callback;
		const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : undefined;
		hooks.onText(chunkToString(chunk, enc));
		if (typeof cb === "function") (cb as (error?: Error | null) => void)();
		return true;
	};
	return scopeOutputProperty(stream, "write", { value: write }, activeHooks);
}

/** Coerce a `write()` chunk to text, honoring an explicit encoding for byte chunks. */
function chunkToString(chunk: unknown, encoding?: BufferEncoding): string {
	if (typeof chunk === "string") return chunk;
	if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString(encoding ?? "utf8");
	return String(chunk);
}

/** Inspect text or JSON text printed on one line this short is a small view (see `EvalDisplayOutput`). */
const JSON_VIEW_MIN_CHARS = 80;
/** Small views a print site sends before it sends a full-size one; past that its values stay text. */
const SMALL_VIEWS_PER_SITE = 64;
/** Blank to the end of the line: what may follow a view a print keeps. */
const LINE_END = /[ \t]*\r?\n/y;
/** The host drops views whose JSON exceeds 32 KiB; longer JSON text is not parsed for one. */
const JSON_TEXT_VIEW_MAX_CHARS = 32 * 1024;
const JSON_TEXT_START = /^\s*[[{]/;

/** One console argument's contribution to the printed line, plus the output it carries. */
interface ConsolePiece {
	text: string;
	output?: EvalDisplayOutput;
}

function isPlainStructure(value: object): boolean {
	if (Array.isArray(value)) return true;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** JSON round trip with bigint as decimal strings; `undefined` when the value has no JSON form. */
function toJsonValue(value: unknown): unknown {
	try {
		const json = JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
		return json === undefined ? undefined : JSON.parse(json);
	} catch {
		return undefined;
	}
}

/** A JSON view of `text`, printed for `value`; small when `text` is short and on one line. */
function jsonView(text: string, value: unknown): EvalDisplayOutput {
	const small = text.length <= JSON_VIEW_MIN_CHARS && !text.includes("\n");
	return { type: "view", text, view: { kind: "json", value }, ...(small ? { small } : {}) };
}

/** A JSON view of a printed string holding a JSON object or array. */
function jsonTextView(text: string): EvalDisplayOutput | undefined {
	if (text.length > JSON_TEXT_VIEW_MAX_CHARS || !JSON_TEXT_START.test(text)) return undefined;
	try {
		return jsonView(text, JSON.parse(text));
	} catch {
		return undefined;
	}
}

function formatConsoleArg(arg: unknown): ConsolePiece {
	if (typeof arg === "string") {
		const output = jsonTextView(arg);
		return output ? { text: arg, output } : { text: arg };
	}
	if (isRecord(arg) && arg.type === "image" && typeof arg.mimeType === "string") {
		const data = coerceImageBase64(arg.data);
		if (data !== null) {
			return {
				text: `<image ${arg.mimeType}>`,
				output: { type: "image", data, mimeType: arg.mimeType, ...evalImageMetadata(arg) },
			};
		}
	}
	const text = util.inspect(arg, { depth: 6, colors: false, breakLength: 120 });
	if (arg !== null && typeof arg === "object" && isPlainStructure(arg)) {
		const value = toJsonValue(arg);
		if (value !== undefined) return { text, output: jsonView(text, value) };
	}
	return { text };
}

/**
 * Whether a print site may send a view now: a full-size one always, a small one once the site
 * sent a full-size view or while it has sent fewer than {@link SMALL_VIEWS_PER_SITE} small ones.
 */
function admitView(hooks: RuntimeHooks, site: string, small: boolean): boolean {
	const sites = (hooks[kViewSites] ??= new Map());
	if (!small) {
		sites.set(site, -1);
		return true;
	}
	const sent = sites.get(site) ?? 0;
	if (sent >= SMALL_VIEWS_PER_SITE) return false;
	if (sent >= 0) sites.set(site, sent + 1);
	return true;
}

/** The calling statement of a console call, from its stack: every call from one statement shares it. */
function callSite(): string {
	return Bun.hash(new Error().stack ?? "").toString(36);
}

/**
 * Prints `args` as one console line (space-joined, `[warn]`/`[error]` prefixed), then emits
 * each argument's image, and the JSON view of an argument ending its line alone (a label may
 * lead it): a view beside another or before more text would tear the line apart. A view's
 * `text` is exactly its argument's piece of the line; its `site` names the calling statement.
 * Without `site` (the final-value echo), small views stay text.
 */
function logConsoleArgs(level: string, args: unknown[], hooks: RuntimeHooks, site?: () => string): void {
	const pieces = args.map(formatConsoleArg);
	const prefix = level === "error" ? "[error] " : level === "warn" ? "[warn] " : "";
	const joined = `${prefix}${pieces.map(piece => piece.text).join(" ")}`;
	const line = joined.endsWith("\n") ? joined : `${joined}\n`;
	hooks.onText(line);
	let printSite: string | undefined;
	let start = prefix.length;
	let lastViewStop = -1;
	for (const piece of pieces) {
		const stop = start + piece.text.length;
		const output = piece.output;
		if (output?.type === "view") {
			LINE_END.lastIndex = stop;
			const whole = lastViewStop < line.lastIndexOf("\n", start - 1) + 1 && LINE_END.test(line);
			lastViewStop = stop;
			if (whole && site) {
				printSite ??= site();
				if (admitView(hooks, printSite, output.small === true)) hooks.onDisplay({ ...output, site: printSite });
			} else if (whole && !output.small) hooks.onDisplay(output);
		} else if (output) hooks.onDisplay(output);
		start = stop + 1;
	}
}

const NUMERIC_CELL_RE = /^[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|\d+n|Infinity)$|^NaN$/;

/** Splits a `│ a │ b │` box row into trimmed cells; `null` when the line is not a row. */
function tableRowCells(line: string): string[] | null {
	if (line.length < 2 || !line.startsWith("│") || !line.endsWith("│")) return null;
	return line
		.slice(1, -1)
		.split(" │ ")
		.map(cell => cell.trim());
}

/**
 * Parses the box `console.table` just rendered into a table view. Returns `null` for
 * output that is not a box (non-tabular data) or rows whose cells cannot be told apart.
 */
function parseConsoleTable(rendered: string): { kind: "table"; columns: EvalTableColumn[]; rows: string[][] } | null {
	const lines = rendered.trimEnd().split("\n");
	if (lines.length < 4 || !lines[0].startsWith("┌") || !lines[2].startsWith("├") || !lines.at(-1)?.startsWith("└")) {
		return null;
	}
	const heads = tableRowCells(lines[1]);
	if (!heads) return null;
	const rows: string[][] = [];
	for (const line of lines.slice(3, -1)) {
		const cells = tableRowCells(line);
		if (!cells || cells.length !== heads.length) return null;
		rows.push(cells);
	}
	if (rows.length === 0) return null;
	const columns = heads.map((head, index): EvalTableColumn => {
		const column: EvalTableColumn = { head: head === "(index)" || head === "(iteration index)" ? "" : head };
		let sawValue = false;
		let numeric = true;
		for (const row of rows) {
			const cell = row[index];
			if (cell === "") continue;
			sawValue = true;
			if (!NUMERIC_CELL_RE.test(cell)) {
				numeric = false;
				break;
			}
		}
		if (sawValue && numeric) column.numeric = true;
		return column;
	});
	return { kind: "table", columns, rows: rows.map(row => row.map(unquoteCell)) };
}

/** A string cell's text without the quotes `inspect` puts around it (`'Ada'` → `Ada`). */
function unquoteCell(cell: string): string {
	const quote = cell[0];
	if (cell.length < 2 || (quote !== "'" && quote !== '"' && quote !== "`") || cell.at(-1) !== quote) return cell;
	return cell.slice(1, -1).replaceAll(`\\${quote}`, quote);
}

function sanitizeTableCell(cell: string): string {
	return unquoteCell(cell).replaceAll("\r\n", " ").replaceAll("\n", " ").replaceAll("\r", " ");
}

const MAX_EVAL_TABLE_CHARS = 256 * 1024;
const MAX_EVAL_TABLE_COL_WIDTH = 120;

function truncateTableDisplayText(text: string, maxWidth: number): string {
	if (Bun.stringWidth(text) <= maxWidth) return text;
	let width = 0;
	let end = 0;
	for (const ch of text) {
		const w = Bun.stringWidth(ch);
		if (width + w + 1 > maxWidth) break;
		width += w;
		end += ch.length;
	}
	return `${text.slice(0, end)}…`;
}

/** Build both an aligned ASCII box table and structured EvalDisplayOutput view from raw headers/rows. */
export function buildEvalTableView(
	rawHeads: string[],
	rawRows: string[][],
): { text: string; output: EvalDisplayOutput } | undefined {
	if (rawHeads.length === 0 || rawRows.length === 0) return undefined;
	const heads = rawHeads.map(h =>
		truncateTableDisplayText(
			h.replaceAll("\r\n", " ").replaceAll("\n", " ").replaceAll("\r", " "),
			MAX_EVAL_TABLE_COL_WIDTH,
		),
	);
	const rows: string[][] = [];
	const widths = heads.map(h => Bun.stringWidth(h));
	const colNumeric = heads.map(() => ({ sawValue: false, numeric: true }));
	for (const rawRow of rawRows) {
		if (rawRow.length !== heads.length) return undefined;
		const row: string[] = [];
		for (let i = 0; i < heads.length; i++) {
			const rawCell = rawRow[i];
			const cell = truncateTableDisplayText(sanitizeTableCell(rawCell), MAX_EVAL_TABLE_COL_WIDTH);
			row.push(cell);
			const w = Bun.stringWidth(cell);
			if (w > widths[i]) widths[i] = w;
			if (rawCell !== "") {
				colNumeric[i].sawValue = true;
				if (colNumeric[i].numeric && !NUMERIC_CELL_RE.test(rawCell)) {
					colNumeric[i].numeric = false;
				}
			}
		}
		rows.push(row);
	}
	const padCell = (cell: string, width: number) => `${cell}${" ".repeat(Math.max(0, width - Bun.stringWidth(cell)))}`;
	const border = (l: string, m: string, r: string) => `${l}${widths.map(w => "─".repeat(w + 2)).join(m)}${r}`;
	const renderRow = (cells: string[]) => `│ ${cells.map((c, i) => padCell(c, widths[i])).join(" │ ")} │`;
	const lines: string[] = [border("┌", "┬", "┐"), renderRow(heads), border("├", "┼", "┤")];
	let totalChars = lines.reduce((sum, line) => sum + line.length + 1, 0);
	const footer = border("└", "┴", "┘");
	const budgetForRows = Math.max(0, MAX_EVAL_TABLE_CHARS - footer.length - 64);
	let renderedCount = 0;
	for (const row of rows) {
		const rendered = renderRow(row);
		if (totalChars + rendered.length + 1 > budgetForRows) {
			lines.push(`… (${rows.length - renderedCount} more rows omitted)`);
			break;
		}
		lines.push(rendered);
		totalChars += rendered.length + 1;
		renderedCount++;
	}
	lines.push(footer);
	const text = `${lines.join("\n")}\n`;
	const columns: EvalTableColumn[] = heads.map((head, i) => ({
		head: head === "(index)" || head === "(iteration index)" ? "" : head,
		...(colNumeric[i].sawValue && colNumeric[i].numeric ? { numeric: true } : {}),
	}));
	return {
		text,
		output: { type: "view", text, view: { kind: "table", columns, rows: rows.slice(0, renderedCount) } },
	};
}
