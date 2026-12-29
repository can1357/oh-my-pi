/**
 * The touch hook's environment contract: what a process needs so that it, and every Python, Node or
 * Bun process it starts, reports what it is about to change to the host's touch channel.
 *
 * The hook directory (`stage.ts`) holds a `sitecustomize` for Python (`_omp_pyhook.py`) and a preload
 * for Node and Bun (`_omp_preload.cjs` → `_omp_touch.cjs`); {@link touchHookEnv} puts them on
 * `PYTHONPATH`, `NODE_OPTIONS` and `BUN_OPTIONS`. Each client reads {@link TOUCH_SOCK_ENV},
 * {@link TOUCH_ID_ENV} and {@link TOUCH_SYNC_ENV} at every change. The embedded shell applies the
 * same contract to the programs it launches, with the hook {@link TOUCH_HOOK_ENV} names
 * (`crates/shell/src/host/touch.rs`).
 *
 * No host-only imports: the JS eval worker uses this too.
 */
import * as path from "node:path";

/** `"1"` in eval cells: the host may flush mid-run, so clients must not dedupe repeated paths. */
export const TOUCH_SYNC_ENV = "PI_TOUCH_SYNC";
/** The daemon's shared touch channel: a Unix socket (POSIX) or named pipe (Windows). */
export const TOUCH_SOCK_ENV = "PI_TOUCH_SOCK";
/** The current step's capability to request pre-write snapshots over the shared touch channel. */
export const TOUCH_ID_ENV = "PI_TOUCH_ID";
/** The hook directory the embedded shell adds to each program it launches. */
export const TOUCH_HOOK_ENV = "PI_TOUCH_HOOK";
/** The Node and Bun preload in the hook directory. */
export const TOUCH_PRELOAD = "_omp_preload.cjs";
/** The tracker the preload loads, which the JS eval worker loads itself. */
export const TOUCH_TRACKER = "_omp_touch.cjs";
/** The worker thread `_omp_touch.cjs` talks to the touch channel through. */
export const TOUCH_WORKER = "_omp_touch_worker.cjs";
/** The `runner-cache` staging name of the hook directory when the agent's cache path has whitespace. */
export const TOUCH_HOOK_FALLBACK_STAGING = "omp-touch-hook";

// Both staging layouts end in the base36 content hash. Never remove an unrelated user's preload.
const STAGED_HOOK = /(?:^|[\\/])(?:cache[\\/]touch-hook|omp-touch-hook(?:-\d+(?:-[\w-]+)?)?)[\\/][a-z0-9]+$/;

function ownedPreload(file: string, current: string | undefined): boolean {
	return file === current || (path.basename(file) === TOUCH_PRELOAD && STAGED_HOOK.test(path.dirname(file)));
}

/** Replace the flags we emitted without splitting a user's quoted Node option into words. */
function nodePreloads(options: string, file: string | undefined): string {
	const kept: string[] = [];
	for (const [word] of options.matchAll(/(?:[^\s"]|"(?:\\.|[^"\\])*")+/g)) {
		if (kept.at(-1) === "--require" && word.endsWith(`${TOUCH_PRELOAD}"`)) {
			// Only our JSON-quoted canonical spelling is ours to rewrite.
			let parsed: unknown;
			try {
				parsed = JSON.parse(word);
			} catch {
				// Other NODE_OPTIONS quoting is passed to Node verbatim.
			}
			if (typeof parsed === "string" && ownedPreload(parsed, file)) {
				kept.pop();
				continue;
			}
		}
		kept.push(word);
	}
	if (file) kept.push("--require", JSON.stringify(file));
	return kept.join(" ");
}

/**
 * The variables giving the programs a process launches the hook in `hook`: `env`'s `PYTHONPATH`,
 * `NODE_OPTIONS` and `BUN_OPTIONS` with it added, where it is not already. `BUN_OPTIONS` cannot quote,
 * so a hook path with whitespace leaves Bun without it. An outer omp's hook is taken out; with no
 * `hook`, that is all.
 */
export function touchHookEnv(
	hook: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
	const vars: Record<string, string> = {};
	const inherited = env.PYTHONPATH ? env.PYTHONPATH.split(path.delimiter) : [];
	const user = inherited.filter(dir => dir !== hook && !STAGED_HOOK.test(dir));
	const python = (hook ? [hook, ...user] : user).join(path.delimiter);
	if (python !== (env.PYTHONPATH ?? "")) vars.PYTHONPATH = python;
	const preload = hook && path.join(hook, TOUCH_PRELOAD);
	const node = nodePreloads(env.NODE_OPTIONS ?? "", preload);
	if (node !== (env.NODE_OPTIONS ?? "")) vars.NODE_OPTIONS = node;
	// Bun accepts an unquoted --preload=path. Keep all other flags, including user preloads.
	const flags = (env.BUN_OPTIONS?.match(/\S+/g) ?? []).filter(
		word => !word.startsWith("--preload=") || !ownedPreload(word.slice("--preload=".length), preload),
	);
	if (preload && !/\s/.test(preload)) flags.push(`--preload=${preload}`);
	const bun = flags.join(" ");
	if (bun !== (env.BUN_OPTIONS ?? "")) vars.BUN_OPTIONS = bun;
	return vars;
}
