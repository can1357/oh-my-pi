const VIRTUAL_NODE_MODULES: ReadonlySet<string> = new Set([
	"path",
	"buffer",
	"url",
	"events",
	"assert",
	"assert/strict",
	"crypto",
	"zlib",
	"util",
	"string_decoder",
	"querystring",
]);

/**
 * Resolve a built-in virtual `node:*` module specifier to its canonical key.
 * The module exports are instantiated in-process as V8 synthetic modules by
 * `omp-v8-eval` (`crates/v8-eval/src/node_builtins.js` + `modules.rs`) with zero host IPC round-trips.
 */
export function resolveVirtualV8Module(specifier: string): string | null {
	const trimmed = specifier.trim();
	const bare = trimmed.startsWith("virtual:node:")
		? trimmed.slice("virtual:node:".length)
		: trimmed.startsWith("node:")
			? trimmed.slice("node:".length)
			: trimmed;
	const canonical = bare === "path/posix" ? "path" : bare;
	return VIRTUAL_NODE_MODULES.has(canonical) ? `virtual:node:${canonical}` : null;
}
