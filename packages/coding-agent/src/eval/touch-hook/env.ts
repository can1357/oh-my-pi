/**
 * The touch hook's environment contract: what a process needs so that it, and every Python, Node or
 * Bun process it starts, reports what it is about to change to the host's touch channel.
 *
 * The hook directory (`stage.ts`) holds a `sitecustomize` for Python (`_omp_pyhook.py`) and a preload
 * for Node and Bun (`_omp_preload.cjs` → `_omp_touch.cjs`); {@link touchHookEnv} puts them on
 * `PYTHONPATH`, `NODE_OPTIONS` and `BUN_OPTIONS`. Each client reads {@link TOUCH_SOCK_ENV},
 * {@link TOUCH_ID_ENV} and the scope {@link touchScopeEnv} sets (roots, skipped names, sync) at every
 * change. The embedded shell applies the same contract to the programs it launches
 * (`crates/shell/src/host/touch.rs`).
 *
 * No host-only imports: the JS eval worker uses this too.
 */
import * as path from "node:path";

/** The worktree roots (path-delimiter separated) a client keeps; paths outside every root are never reported. */
export const TOUCH_ROOTS_ENV = "PI_TOUCH_ROOTS";
/** Directory names (path-delimiter separated) a client never reports below, besides its built-in ones. */
export const TOUCH_SKIP_ENV = "PI_TOUCH_SKIP";
/** `"1"` in eval cells: the host may flush mid-run, so clients must not dedupe repeated paths. */
export const TOUCH_SYNC_ENV = "PI_TOUCH_SYNC";
/** The daemon's shared touch channel: a Unix socket (POSIX) or named pipe (Windows). */
export const TOUCH_SOCK_ENV = "PI_TOUCH_SOCK";
/** The current step's capability to request pre-write snapshots over the shared touch channel. */
export const TOUCH_ID_ENV = "PI_TOUCH_ID";
/** The Node and Bun preload in the hook directory. */
export const TOUCH_PRELOAD = "_omp_preload.cjs";
/** The tracker the preload loads, which the JS eval worker loads itself. */
export const TOUCH_TRACKER = "_omp_touch.cjs";
/** The worker thread `_omp_touch.cjs` talks to the touch channel through. */
export const TOUCH_WORKER = "_omp_touch_worker.cjs";

/** What a client keeps: absolute worktree root(s), and gitignored directory names it never reports below. */
export interface TouchScopeVars {
	roots: readonly string[];
	skip: readonly string[];
}

/** The variables bounding what a client reports to `scope`; `sync` when the host may flush mid-run (eval cells). */
export function touchScopeEnv(
	scope: TouchScopeVars | null | undefined,
	options?: { sync?: boolean },
): Record<string, string> {
	const vars: Record<string, string> = {};
	if (scope?.roots.length) vars[TOUCH_ROOTS_ENV] = scope.roots.join(path.delimiter);
	if (scope?.skip.length) vars[TOUCH_SKIP_ENV] = scope.skip.join(path.delimiter);
	if (options?.sync) vars[TOUCH_SYNC_ENV] = "1";
	return vars;
}

/**
 * The variables giving the programs a process launches the hook in `hook`: `env`'s `PYTHONPATH`,
 * `NODE_OPTIONS` and `BUN_OPTIONS` with it added, where it is not already. `BUN_OPTIONS` cannot quote,
 * so a hook path with whitespace leaves Bun without it.
 */
export function touchHookEnv(hook: string, env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const vars: Record<string, string> = {};
	const pythonPath = env.PYTHONPATH;
	if (!pythonPath?.split(path.delimiter).includes(hook)) {
		vars.PYTHONPATH = pythonPath ? `${hook}${path.delimiter}${pythonPath}` : hook;
	}
	const preload = path.join(hook, TOUCH_PRELOAD);
	const node = env.NODE_OPTIONS;
	// NODE_OPTIONS reads a double-quoted path with backslash escapes.
	if (!node?.includes(preload))
		vars.NODE_OPTIONS = [node, `--require ${JSON.stringify(preload)}`].filter(Boolean).join(" ");
	const bun = env.BUN_OPTIONS;
	// `--preload <path>` would make Bun take its subcommand for a script (`bun test`).
	if (!/\s/.test(preload) && !bun?.includes(preload))
		vars.BUN_OPTIONS = [bun, `--preload=${preload}`].filter(Boolean).join(" ");
	return vars;
}
