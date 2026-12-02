"use strict";
/**
 * Report what a Node or Bun process's own file I/O is about to change, for the omp host.
 *
 * `install(getRoute, getScope)` wraps, once per realm, the functions that change files: `node:fs`'s
 * (sync, callback and `fs.promises`), `Bun.write`, and a `Bun.file()`'s `write`, `writer`, `delete`
 * and `unlink`. Before the process changes a host path, the wrapper sends a binary Touch frame
 * to the daemon's touch channel and waits for a one-byte ACK, sent after the host snapshots the path.
 * The channel is a Unix socket on POSIX and a named pipe (`\\.\pipe\…`) on Windows; `net.connect(path)`
 * opens either, from the worker thread `_omp_touch_worker.cjs`. `_omp_pyhook.py` speaks the same wire.
 *
 * The scope (`getScope()`, else `PI_TOUCH_ROOTS`, `PI_TOUCH_SKIP` and `PI_TOUCH_SYNC`) bounds the
 * work: paths outside every root, or below a skipped directory name, are dropped before any I/O.
 * With `sync` (eval cells) the host may flush mid-run, so every write is reported, not only a path's
 * first.
 *
 * Two loaders: `_omp_preload.cjs` (every Node or Bun process the host launches, through
 * `NODE_OPTIONS`/`BUN_OPTIONS`; the route comes from `PI_TOUCH_SOCK` and `PI_TOUCH_ID`) and the JS
 * eval worker (the route comes from the running cell). Plain CommonJS for both.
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

let activeRoute;
let activeScope;
let installed = false;

/**
 * Report to the `{ sock, id }` route `getRoute()` returns, within the `{ roots, skip, sync }`
 * scope `getScope()` returns. Omitted providers use `PI_TOUCH_*` in the environment. Wraps the
 * write functions on the first call.
 */
function install(getRoute, getScope) {
	activeRoute = getRoute;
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
		if (!logging) {
			const route = activeRoute ? activeRoute() : process.env;
			const sock = activeRoute ? route?.sock : route.PI_TOUCH_SOCK;
			const id = activeRoute ? route?.id : route.PI_TOUCH_ID;
			if (sock && id) logTargets(sock, id, targets(args, this));
		}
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
	if (target && typeof target === "object" && !(target instanceof URL) && !Buffer.isBuffer(target)) {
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
			const resolved = fold(hostPath(root));
			return { path: resolved, prefix: resolved.endsWith(path.sep) ? resolved : resolved + path.sep };
		});
	}
	if (skip !== skipKey) {
		skipKey = skip;
		const names = listOf(skip);
		parsedScope.skip =
			names.length === 0 ? BASE_SKIPPED : new Set([...BASE_SKIPPED, ...names.map(FOLD_CASE ? fold : byteKey)]);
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

// Keep only the latest route's paths. With sync, a host flush must see later writes again.
let routeSock;
let routeId;
let routeFailed = false;
const seen = new Set();
// The worker owns a reusable connection while the writing thread waits on the shared ACK state.
let relay;
const ACK_TIMEOUT_MS = 2000;
const MAX_PATH_BYTES = 65536;

/**
 * Send each in-scope target to the host's touch channel and wait for its ACK: the host snapshots the
 * file (or every file below a directory) before the write goes ahead. Never throws.
 */
function logTargets(sock, id, targets) {
	if (targets.length === 0) return;
	logging = true;
	try {
		if (sock !== routeSock || id !== routeId) {
			routeSock = sock;
			routeId = id;
			routeFailed = typeof id !== "string" || id.length < 1 || id.length > 64 || /[^A-Za-z0-9_-]/.test(id);
			seen.clear();
		}
		if (routeFailed) return;
		const scope = currentScope();
		for (const target of targets) {
			const file = hostPath(target.path);
			if (file === undefined || !inScope(file, scope)) continue;
			if (!scope.sync) {
				if (seen.has(file)) continue;
				seen.add(file);
			}
			if (!report(sock, id, file)) {
				routeFailed = true;
				break;
			}
		}
	} catch {
		// Best effort: an operation must not fail because reporting did.
	} finally {
		logging = false;
	}
}

function getRelay(sock) {
	if (relay?.sock === sock) return relay;
	if (relay) stopRelay(relay);
	// Callers hold `logging`, so the worker's own module loading never reaches a wrapper.
	const { Worker } = require("node:worker_threads");
	const sab = new SharedArrayBuffer(4);
	const ack = new Int32Array(sab);
	const worker = new Worker(path.join(__dirname, "_omp_touch_worker.cjs"), { workerData: { sock, sab } });
	const client = { sock, worker, ack };
	const forget = () => {
		if (relay === client) relay = undefined;
	};
	worker.on("error", forget);
	worker.on("exit", forget);
	worker.unref();
	relay = client;
	return client;
}

function stopRelay(client) {
	relay = undefined;
	void client.worker.terminate().catch(() => {});
}

/** One request/ACK round trip; false only when the connection failed or timed out. */
function report(sock, id, file) {
	const size = FOLD_CASE ? Buffer.byteLength(file) : file.length;
	if (size === 0 || size > MAX_PATH_BYTES || file.includes("\0")) return true;
	const length = 3 + id.length + size;
	// Unpooled so the worker can take ownership of exactly this frame.
	const frame = Buffer.allocUnsafeSlow(4 + length);
	frame.writeUInt32LE(length, 0);
	frame[4] = 1; // version
	frame[5] = 1; // Touch
	frame[6] = id.length;
	frame.write(id, 7, id.length, "ascii");
	frame.write(file, 7 + id.length, size, FOLD_CASE ? "utf8" : "latin1");
	const client = getRelay(sock);
	const { worker, ack } = client;
	Atomics.store(ack, 0, -1);
	worker.postMessage(frame, [frame.buffer]);
	if (Atomics.wait(ack, 0, -1, ACK_TIMEOUT_MS) === "timed-out") {
		// A late ACK must not satisfy the next route's request.
		stopRelay(client);
		return false;
	}
	// A refusal only rejects this request, not the shared connection.
	return Atomics.load(ack, 0) !== 2;
}

// POSIX keys map each filesystem byte to one character. `/`, `.` and `..` still work
// with node:path, and a string and a Buffer naming the same file share one dedupe key.
function byteKey(text) {
	return Buffer.byteLength(text) === text.length ? text : Buffer.from(text).toString("latin1");
}

/** An absolute host path key; undefined for descriptors and non-path arguments. */
function hostPath(value) {
	if (value instanceof URL) {
		if (value.protocol !== "file:") return undefined;
		value = fileURLToPath(value);
	}
	if (Buffer.isBuffer(value)) value = value.toString(FOLD_CASE ? "utf8" : "latin1");
	else if (typeof value !== "string") return undefined;
	else if (!FOLD_CASE) value = byteKey(value);
	if (FOLD_CASE || path.isAbsolute(value)) return path.resolve(value);
	// process.cwd() decodes UTF-8. Recover the actual directory bytes if that may have been lossy.
	const cwd = process.cwd();
	const base = cwd.includes("\uFFFD") ? fs.realpathSync.native(".", { encoding: "latin1" }) : byteKey(cwd);
	return path.resolve(base, value);
}

module.exports = { install, trackedBuiltin };
