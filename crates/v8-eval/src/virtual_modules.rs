//! Canonical specifier table for built-in virtual `node:*` ES modules.
//!
//! Module exports are constructed lazily inside `node_builtins.js`
//! (`resolveBuiltin`) and exposed as V8 synthetic modules in `modules.rs`,
//! avoiding both host IPC round-trips and `globalThis.__omp_*__` escape
//! hatches.

pub fn canonical_virtual_key(specifier: &str) -> Option<&'static str> {
	let trimmed = specifier.trim();
	let bare = trimmed
		.strip_prefix("virtual:node:")
		.or_else(|| trimmed.strip_prefix("node:"))
		.unwrap_or(trimmed);
	match bare {
		"path" | "path/posix" => Some("virtual:node:path"),
		"buffer" => Some("virtual:node:buffer"),
		"url" => Some("virtual:node:url"),
		"events" => Some("virtual:node:events"),
		"assert" => Some("virtual:node:assert"),
		"assert/strict" => Some("virtual:node:assert/strict"),
		"crypto" => Some("virtual:node:crypto"),
		"zlib" => Some("virtual:node:zlib"),
		"util" => Some("virtual:node:util"),
		"string_decoder" => Some("virtual:node:string_decoder"),
		"querystring" => Some("virtual:node:querystring"),
		_ => None,
	}
}
