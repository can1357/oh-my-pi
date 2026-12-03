/**
 * What a JS eval cell changes, reported over the cell's touch channel (`PI_TOUCH_SOCK`) for the host
 * to record as the agent's edits (`eval/touch-log.ts`).
 *
 * - Its own file I/O: the touch hook's logger (`eval/touch-hook/_omp_touch.cjs`, loaded from the staged
 *   hook directory) wraps the realm's `node:fs` and `Bun` writes, reporting to the running cell's channel.
 * - The programs it starts: they get the hook's environment (`eval/touch-hook/env.ts`), so every
 *   Python, Node or Bun among them reports to the cell's channel too. `Bun.spawn`, `Bun.spawnSync` and
 *   `node:child_process` get the cell's variables merged into the environment they pass (`Bun.spawn`
 *   would otherwise pass the worker's environment as the process started, not `process.env`);
 *   `Bun.$` calls get the running cell's environment through `.env(...)`, so overlapping cells never
 *   share `process.env`.
 *
 * Builtin ESM namespaces are snapshots taken at first import (the worker imports them before any
 * wrapper exists), so a cell's `import` of `node:fs`, `node:fs/promises` or `node:child_process` gets
 * {@link trackedBuiltin}'s copy holding the wrappers. `require` returns the wrapped module objects.
 *
 * Not seen: a package that statically imports those modules (its bindings are the snapshot), `Bun.$`
 * builtins (`echo > f`, `rm`), and writes from other programs unless they report over the touch channel,
 * as ovnfs does.
 */
import type * as ChildProcess from "node:child_process";
import * as path from "node:path";
import { TOUCH_ID_ENV, TOUCH_SOCK_ENV, TOUCH_TRACKER, touchHookEnv, touchScopeEnv } from "../../touch-hook/env";
import type { RunTouchLog } from "../worker-protocol";

/** The touch hook's logger (`_omp_touch.cjs`). */
interface TrackerScope {
	roots?: readonly string[];
	skip?: readonly string[];
	sync?: boolean;
}

interface Tracker {
	install(getRoute: () => RunTouchLog | undefined, getScope: () => TrackerScope | undefined): void;
	trackedBuiltin(specifier: string, namespace: unknown): unknown;
}

type Env = Record<string, string | undefined>;

/** The module object `require` returns: the one whose functions can be replaced. */
const childProcess: typeof ChildProcess = require("node:child_process");

let tracker: Tracker | undefined;
/** The running cell's touch log; set by {@link trackRun}. */
let activeRun: () => RunTouchLog | undefined = () => undefined;
/** Last hook variables computed, keyed by the hook and the base variables they extend. */
let hookCache:
	| { hook: string; pythonPath?: string; nodeOptions?: string; bunOptions?: string; vars: Record<string, string> }
	| undefined;

/**
 * Log what the cell running with `log` changes, and give the programs it starts the hook; `active`
 * returns the running cell's log wherever code runs. Returns the call that ends it, once the cell is
 * done. Only an isolated eval worker may call this: the wrappers replace its realm's modules.
 */
export function trackRun(log: RunTouchLog, active: () => RunTouchLog | undefined): () => void {
	activeRun = active;
	if (!tracker) {
		const loaded: Tracker = require(path.join(log.hook, TOUCH_TRACKER));
		tracker = loaded;
		wrapSpawns();
	}
	tracker.install(
		() => activeRun(),
		() => {
			const run = activeRun();
			return run ? { roots: run.roots, skip: run.skip, sync: true } : undefined;
		},
	);
	return () => {};
}

/** `namespace` (the module `specifier` named) as a cell sees it: for `node:fs` and `node:child_process`, with the wrappers. */
export function trackedBuiltin(specifier: string, namespace: unknown): unknown {
	if (!tracker) return namespace;
	if (specifier === "child_process" || specifier === "node:child_process") {
		return { ...(isOptions(namespace) ? namespace : {}), ...childProcess, default: childProcess };
	}
	return tracker.trackedBuiltin(specifier, namespace);
}

/** `given` (else `process.env`) with the running cell's touch log and hook; as given outside a cell. */
function childEnv(given: Env | undefined): Env | undefined {
	const run = activeRun();
	if (!run) return given;
	const base = given ?? process.env;
	return {
		...base,
		...hookVars(run.hook, base),
		...touchScopeEnv(run.roots || run.skip ? { roots: run.roots ?? [], skip: run.skip ?? [] } : null, { sync: true }),
		[TOUCH_SOCK_ENV]: run.sock,
		[TOUCH_ID_ENV]: run.id,
	};
}

/** {@link touchHookEnv} for `hook` over `base`, reused while the variables it extends are unchanged. */
function hookVars(hook: string, base: Env): Record<string, string> {
	const pythonPath = base.PYTHONPATH;
	const nodeOptions = base.NODE_OPTIONS;
	const bunOptions = base.BUN_OPTIONS;
	const cached = hookCache;
	if (
		cached &&
		cached.hook === hook &&
		cached.pythonPath === pythonPath &&
		cached.nodeOptions === nodeOptions &&
		cached.bunOptions === bunOptions
	) {
		return cached.vars;
	}
	const vars = touchHookEnv(hook, base);
	hookCache = { hook, pythonPath, nodeOptions, bunOptions, vars };
	return vars;
}

/** Make `.env(custom)` on a `Bun.$` promise keep the running cell's variables. */
function withCellEnv(shell: unknown): void {
	if (typeof shell !== "object" || shell === null) return;
	const setEnv: unknown = Reflect.get(shell, "env");
	if (typeof setEnv !== "function") return;
	const run = activeRun();
	if (!run) return;
	Reflect.set(shell, "env", (custom: Env | undefined) => Reflect.apply(setEnv, shell, [childEnv(custom)]));
	Reflect.apply(setEnv, shell, [childEnv(undefined)]);
}

function isOptions(value: unknown): value is { env?: Env } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wrapSpawns(): void {
	// `Bun.$` reads `process.env` unless given `.env(...)`: pass the running cell's explicitly.
	const dollar = new Proxy(Bun.$, {
		apply(target, self, args: unknown[]) {
			const shell: unknown = Reflect.apply(target, self, args);
			withCellEnv(shell);
			return shell;
		},
		get(target, prop) {
			return Reflect.get(target, prop, target);
		},
	});
	Reflect.set(Bun, "$", dollar);
	for (const name of ["spawn", "spawnSync"] as const) {
		// `Bun.spawn(cmd, options)` or `Bun.spawn({ cmd, ...options })`.
		const wrapped = new Proxy(Bun[name], {
			apply(target, self, args: unknown[]) {
				const at = isOptions(args[0]) ? 0 : 1;
				const options = args[at];
				args[at] = isOptions(options) ? { ...options, env: childEnv(options.env) } : { env: childEnv(undefined) };
				return Reflect.apply(target, self, args);
			},
		});
		Reflect.set(Bun, name, wrapped);
	}
	for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		const original = childProcess[name];
		// `(command, args?, options?, callback?)`: the options follow the command and an argument list.
		const wrapped = new Proxy(original, {
			apply(target, self, args: unknown[]) {
				const at = args.findIndex((arg, index) => index > 0 && isOptions(arg));
				const options = args[at];
				if (isOptions(options)) args[at] = { ...options, env: childEnv(options.env) };
				else args.splice(Array.isArray(args[1]) ? 2 : 1, 0, { env: childEnv(undefined) });
				return Reflect.apply(target, self, args);
			},
		});
		Reflect.set(childProcess, name, wrapped);
	}
}
