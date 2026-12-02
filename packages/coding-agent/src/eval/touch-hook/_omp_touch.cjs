"use strict";
/**
 * Report what a Node or Bun process's own file I/O is about to change, for the omp host.
 *
 * `install(sockPath, getScope)` wraps, once per realm, the functions that change files: `node:fs`'s
 * (sync, callback and `fs.promises`), `Bun.write`, and a `Bun.file()`'s `write`, `writer`, `delete`
 * and `unlink`. Before the process changes a host path, the wrapper sends it to the host's touch
 * channel `sockPath()` names (none: nothing is reported) and waits for the host's ACK; the host
 * snapshots the path (every file below a directory) and later compares it with what the path holds
 * once the work is done: the difference is recorded as the agent's edit. The channel is a Unix
 * socket on POSIX and a named pipe (`\\.\pipe\…`) on Windows; `net.connect(path)` opens either,
 * from the worker thread `_omp_touch_worker.cjs`. The protocol (`<abs_path>\0`, 1-byte ACK) is the
 * one `crates/vfs/src/touch_server.rs` serves and `_omp_pyhook.py` speaks; keep the three in step.
 *
 * The scope (`getScope()`, else `PI_TOUCH_ROOTS`, `PI_TOUCH_SKIP` and `PI_TOUCH_SYNC`) bounds the
 * work: paths outside every root, or below a skipped directory name, are dropped before any I/O.
 * With `sync` (eval cells) the host may flush mid-run, so every write is reported, not only a path's
 * first.
 *
 * Two loaders: `_omp_preload.cjs` (every Node or Bun process the host launches, through
 * `NODE_OPTIONS`/`BUN_OPTIONS`; the channel is `PI_TOUCH_SOCK`) and the JS eval worker (the channel
 * is the running cell's). Plain CommonJS for both.
 *
 * Node updates `node:fs`'s ESM exports to the wrappers. Bun's builtin ESM namespace is a snapshot
 * taken when it is first imported: one created before `install` (the eval worker's) keeps the
 * originals, so a loader that hands modules to code supplies `trackedBuiltin`'s copy instead.
 *
 * Not seen: writes through a file descriptor opened elsewhere and native code's own writes.
 */
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

// Never commit material, and written in bulk: caches, git's own files, installed packages.
const BASE_SKIPPED = new Set(["__pycache__", ".git", "node_modules", "site-packages", "dist-packages"]);
const { O_WRONLY, O_RDWR, O_APPEND, O_CREAT, O_TRUNC } = fs.constants;
const WRITE_FLAGS = O_WRONLY | O_RDWR | O_APPEND | O_CREAT | O_TRUNC;
// Windows paths compare case-insensitively.
const FOLD_CASE = process.platform === "win32";

// What each write function is about to change, from its arguments (and `this`, for a Bun file):
// `{ path, walk }` targets, `walk` for every file below a directory.
const first = args => [{ path: args[0] }];
const firstTree = args => [{ path: args[0], walk: true }];
const FS_TARGETS = {
	writeFile: first,
	appendFile: first,
	truncate: first,
	unlink: first,
	rm: firstTree,
	rmdir: firstTree,
	rename: args => [
		{ path: args[0], walk: true },
		{ path: args[1], walk: true },
	],
	copyFile: args => [{ path: args[1] }],
	cp: args => [{ path: args[1], walk: true }],
	link: args => [{ path: args[1] }],
	open: args => (writes(args[1]) ? first(args) : []),
};

let activeSock = () => undefined;
let activeScope;
let installed = false;

/**
 * Report to the touch channel `sockPath()` names from now on, within the scope `getScope()` returns
 * (`{ roots, skip, sync }`; omitted: the `PI_TOUCH_*` environment); wraps the write functions on the
 * first call.
 */
function install(sockPath, getScope) {
	activeSock = sockPath;
	activeScope = getScope;
	if (installed) return;
	installed = true;
	for (const name in FS_TARGETS) {
		wrap(fs, name, FS_TARGETS[name]);
		wrap(fs, `${name}Sync`, FS_TARGETS[name]);
		wrap(fs.promises, name, FS_TARGETS[name]);
	}
	wrap(fs, "createWriteStream", args => (writes(streamFlags(args[1])) ? first(args) : []));
	if (typeof Bun !== "undefined") {
		wrap(Bun, "write", args => [{ path: bunPath(args[0]) }]);
		const file = Object.getPrototypeOf(Bun.file("."));
		for (const name of ["write", "writer", "delete", "unlink"])
			wrap(file, name, (_args, self) => [{ path: bunPath(self) }]);
	}
	// Node: ESM importers of `node:fs` see the wrappers too. Bun's namespaces stay snapshots.
	require("node:module").syncBuiltinESMExports?.();
}

/** `namespace` (the module `specifier` named) as code should see it: for `node:fs`, with the wrappers. */
function trackedBuiltin(specifier, namespace) {
	if (!installed) return namespace;
	const module =
		specifier === "fs" || specifier === "node:fs"
			? fs
			: specifier === "fs/promises" || specifier === "node:fs/promises"
				? fs.promises
				: undefined;
	return module ? { ...namespace, ...module, default: module } : namespace;
}

function wrap(owner, name, targets) {
	const original = owner[name];
	if (typeof original !== "function") return;
	const logged = function (...args) {
		const sock = activeSock();
		if (sock) logTargetsUds(sock, targets(args, this));
		return Reflect.apply(original, this, args);
	};
	Object.defineProperties(logged, { name: { value: original.name }, length: { value: original.length } });
	owner[name] = logged;
}

/** Whether `open` flags (`"w+"`, `O_WRONLY | …`) can change the file. */
function writes(flags) {
	if (typeof flags === "number") return (flags & WRITE_FLAGS) !== 0;
	return typeof flags === "string" && /[wa+]/.test(flags);
}

/** The flags `createWriteStream` opens with (`w` unless its options say otherwise). */
function streamFlags(options) {
	return options && typeof options === "object" && "flags" in options ? options.flags : "w";
}

/** The path of a `Bun.write` destination or `Bun.file()`; undefined for a descriptor or remote file. */
function bunPath(target) {
	if (target && typeof target === "object" && !(target instanceof URL)) {
		return typeof target.name === "string" ? target.name : undefined;
	}
	return target;
}

// The scope of the current write, parsed once per distinct value: an env string, or the array a
// `getScope` hands back. `roots` are `{ path, prefix }` (case-folded on Windows); `skip` a Set.
const parsedScope = { roots: [], skip: BASE_SKIPPED, sync: false };
let rootsKey;
let skipKey;

function currentScope() {
	let roots, skip, sync;
	if (activeScope) {
		const given = activeScope();
		roots = given?.roots;
		skip = given?.skip;
		sync = given?.sync === true;
	} else {
		const env = process.env;
		roots = env.PI_TOUCH_ROOTS;
		skip = env.PI_TOUCH_SKIP;
		sync = env.PI_TOUCH_SYNC === "1";
	}
	if (roots !== rootsKey) {
		rootsKey = roots;
		parsedScope.roots = listOf(roots).map(root => {
			const resolved = fold(path.resolve(root));
			return { path: resolved, prefix: resolved.endsWith(path.sep) ? resolved : resolved + path.sep };
		});
	}
	if (skip !== skipKey) {
		skipKey = skip;
		const names = listOf(skip);
		parsedScope.skip = names.length === 0 ? BASE_SKIPPED : new Set([...BASE_SKIPPED, ...names.map(fold)]);
	}
	parsedScope.sync = sync;
	return parsedScope;
}

/** The non-empty entries of a delimited env value or a list. */
function listOf(value) {
	const list = typeof value === "string" ? value.split(path.delimiter) : (value ?? []);
	return list.filter(Boolean);
}

function fold(value) {
	return FOLD_CASE ? value.toLowerCase() : value;
}

/** Whether `file` is inside a root (any, with none) and below no skipped directory name within it. */
function inScope(file, { roots, skip }) {
	const key = fold(file);
	let start = roots.length === 0 ? 0 : -1;
	for (const root of roots) {
		if (key === root.path || key.startsWith(root.prefix)) {
			start = Math.min(key.length, root.prefix.length);
			break;
		}
	}
	return (
		start >= 0 &&
		!key
			.slice(start)
			.split(path.sep)
			.some(part => skip.has(part))
	);
}

// Set while reporting, so nothing the client does reaches a wrapper again.
let logging = false;

// Per socket path: `{ seen, closed }`. `seen` dedupes only without `sync` (the host dedupes otherwise,
// and its `flush` must see later writes to the same path again).
const sockStates = new Map();
// The lazily started channel client worker and its shared request buffer.
let udsWorker;
let udsCtrl;
let udsData;
const UDS_TIMEOUT_MS = 2000;

/**
 * Send each in-scope target to the host's touch channel and wait for its ACK: the host snapshots the
 * file (or every file below a directory) before the write goes ahead. Never throws.
 */
function logTargetsUds(sock, targets) {
	if (targets.length === 0 || logging) return;
	logging = true;
	try {
		let state = sockStates.get(sock);
		if (!state) {
			state = { seen: new Set(), closed: false };
			sockStates.set(sock, state);
		}
		if (state.closed) return;
		const scope = currentScope();
		for (const target of targets) {
			const file = hostPath(target.path);
			if (file === undefined || !inScope(file, scope)) continue;
			if (!scope.sync) {
				if (state.seen.has(file)) continue;
				state.seen.add(file);
			}
			if (!sendUds(sock, file)) {
				state.closed = true;
				break;
			}
		}
	} catch {
		// Best effort: an operation must not fail because reporting did.
	} finally {
		logging = false;
	}
}

function ensureUdsWorker() {
	if (udsWorker) return true;
	// Callers hold `logging`, so the worker's own module loading never reaches a wrapper.
	const { Worker } = require("node:worker_threads");
	const sab = new SharedArrayBuffer(65536);
	udsCtrl = new Int32Array(sab, 0, 4);
	udsData = new Uint8Array(sab, 16);
	udsWorker = new Worker(path.join(__dirname, "_omp_touch_worker.cjs"), { workerData: { sab } });
	udsWorker.unref();
	return true;
}

/** One request/ACK round trip; false when the server is gone, refused, or did not answer in time. */
function sendUds(sock, file) {
	ensureUdsWorker();
	const sockBuf = Buffer.from(sock);
	const fileBuf = Buffer.from(file);
	if (sockBuf.length + fileBuf.length + 1 > udsData.length) return true; // too long to send; skip it
	udsData.set(sockBuf, 0);
	udsData.set(fileBuf, sockBuf.length);
	udsData[sockBuf.length + fileBuf.length] = 0;
	udsCtrl[1] = sockBuf.length;
	udsCtrl[2] = fileBuf.length + 1;
	Atomics.store(udsCtrl, 0, 1);
	udsWorker.postMessage(0);
	Atomics.wait(udsCtrl, 0, 1, UDS_TIMEOUT_MS);
	const ok = Atomics.load(udsCtrl, 0) === 2;
	Atomics.store(udsCtrl, 0, 0);
	return ok;
}

/** The absolute host path `value` names; undefined for a descriptor or anything that is not a path. */
function hostPath(value) {
	if (typeof value === "string") return path.resolve(value);
	if (value instanceof URL) return value.protocol === "file:" ? path.resolve(fileURLToPath(value)) : undefined;
	if (Buffer.isBuffer(value)) return path.resolve(value.toString());
	return undefined;
}

module.exports = { install, trackedBuiltin };
