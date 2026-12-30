"use strict";
/**
 * Report what a Node or Bun process's own file I/O is about to change, for the omp host.
 *
 * `install(getRoute)` wraps, once per realm, the functions that change files: `node:fs`'s
 * (sync, callback and `fs.promises`), `Bun.write`, and a `Bun.file()`'s `write`, `writer`, `delete`
 * and `unlink`. Before the process changes a candidate path, the wrapper sends a FilteredTouch
 * frame to the daemon's touch channel and waits for the host's one-byte snapshot decision.
 * The channel is a Unix socket on POSIX and a named pipe (`\\.\pipe\…`) on Windows; `net.connect(path)`
 * opens either, from the worker thread `_omp_touch_worker.cjs`. `_omp_pyhook.py` speaks the same wire.
 *
 * Skip bulk directory names, paths outside a checkout, and directories the host has rejected.
 * The host evaluates Git ignore rules. Eval cells (a route provider or `PI_TOUCH_SYNC=1`)
 * may flush mid-run, so every eligible write is reported, not only a path's first.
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

const { O_WRONLY, O_RDWR, O_APPEND, O_CREAT, O_TRUNC } = fs.constants;
const WRITE_FLAGS = O_WRONLY | O_RDWR | O_APPEND | O_CREAT | O_TRUNC;
// Windows paths compare case-insensitively.
const FOLD_CASE = process.platform === "win32";
const SEP = FOLD_CASE ? "\\\\" : "/";
const SKIPPED_PART = new RegExp(
	`(?:^|${SEP})(?:\\.git|\\.jj|__pycache__|node_modules|site-packages|dist-packages)(?:${SEP}|$)`,
	FOLD_CASE ? "i" : "",
);
const POSIX_PARENT = /(?:^|\/)\.\.(?:\/|$)/;
const POLICY_FILE = new RegExp(`${SEP}\\.git(?:ignore)?(?:${SEP})?$`, FOLD_CASE ? "i" : "");
const GIT_MARKER = new RegExp(`${SEP}\\.git(?:${SEP})?$`, FOLD_CASE ? "i" : "");
// A Windows named pipe or device (`\\.\pipe\x`, `\\server\pipe\x`, `\\.\COM1`), but not a file named
// through a drive, volume or share (`\\.\C:\file`). `is_windows_device` in crates/vfs decides the same.
const WINDOWS_DEVICE =
	/^\\\\(?:\.\\(?!(?:[a-z]:|volume\{[^\\]*|(?:globalroot\\device\\)?harddiskvolume[^\\]*|unc\\[^\\]+\\(?!pipe(?:\\|$))[^\\]+)(?:\\|$))|(?:\?\\UNC\\)?[^\\]+\\pipe\\)/i;

// What each write function is about to change, from its arguments (and `this`, for a Bun file):
// A directory is walked by the host.
const first = args => [args[0]];
const second = args => [args[1]];
const FS_TARGETS = {
	writeFile: first,
	appendFile: first,
	truncate: first,
	unlink: first,
	rm: first,
	// Ordinary mkdirs need no snapshot; creating a checkout marker changes cached membership.
	mkdir: args => {
		try {
			const file = hostPath(args[0]);
			return file !== undefined && GIT_MARKER.test(file) ? first(args) : [];
		} catch {
			return []; // Let mkdir itself handle invalid path arguments.
		}
	},
	rmdir: first,
	rename: args => [args[0], args[1]],
	copyFile: second,
	cp: second,
	link: second,
	open: args => (writes(args[1]) ? first(args) : []),
};

let activeRoute;
let installed = false;

/**
 * Report to the active eval cell's `{ sock, id }` route, or nowhere outside a cell.
 * A preload without a route provider uses `PI_TOUCH_*` from the process environment.
 */
function install(getRoute) {
	activeRoute = getRoute;
	if (installed) return;
	installed = true;
	for (const name in FS_TARGETS) {
		const directoryOp = name === "rm" || name === "rmdir" || name === "rename" || name === "cp";
		wrap(fs, name, FS_TARGETS[name], directoryOp);
		wrap(fs, `${name}Sync`, FS_TARGETS[name], directoryOp);
		wrap(fs.promises, name, FS_TARGETS[name], directoryOp);
	}
	wrap(fs, "createWriteStream", args => (writes(streamFlags(args[1])) ? first(args) : []));
	if (typeof Bun !== "undefined") {
		wrap(Bun, "write", args => [bunPath(args[0])]);
		wrapBunFiles();
	}
	// Node: ESM importers of `node:fs` see the wrappers too. Bun's namespaces stay snapshots.
	require("node:module").syncBuiltinESMExports?.();
}

/**
 * Log writes made through `Bun.file()` objects. Their shared prototype takes the wrappers, except in an
 * ahead-of-time compiled executable, where built-in prototypes are read-only: there every file
 * `Bun.file` returns gets a prototype holding the wrappers between it and the built-in one.
 */
function wrapBunFiles() {
	const base = Object.getPrototypeOf(Bun.file("."));
	const layer = Object.create(base);
	const methods = ["write", "writer", "delete", "unlink"].filter(name => typeof base[name] === "function");
	for (const name of methods) wrap(layer, name, (_args, self) => [bunPath(self)]);
	if (methods.every(name => Reflect.set(base, name, layer[name]))) return;
	const open = Bun.file;
	Bun.file = function file(...args) {
		const opened = Reflect.apply(open, this, args);
		return Object.getPrototypeOf(opened) === base ? Object.setPrototypeOf(opened, layer) : opened;
	};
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

function wrap(owner, name, targets, directoryOp = false) {
	const original = owner[name];
	if (typeof original !== "function") return;
	const logged = function (...args) {
		if (!logging) {
			const route = activeRoute ? activeRoute() : process.env;
			const sock = activeRoute ? route?.sock : route.PI_TOUCH_SOCK;
			const id = activeRoute ? route?.id : route.PI_TOUCH_ID;
			if (sock && id)
				logTargets(sock, id, targets(args, this), Boolean(activeRoute) || route.PI_TOUCH_SYNC === "1", directoryOp);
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

/** A skipped basename before `..` need not contain the destination; let the host resolve it. */
function skipped(file) {
	if (!SKIPPED_PART.test(file)) return false;
	if (FOLD_CASE) return true;
	if (file.endsWith("/..")) return false;
	const up = file.lastIndexOf("/../");
	return up < 0 || SKIPPED_PART.test(file.slice(up + 3));
}

// Set while reporting, so nothing the client does reaches a wrapper again.
let logging = false;

// Keep only the latest route's paths. With sync, a host flush must see later writes again.
let routeSock;
let routeId;
let routeFailed = false;
const seen = new Set();
// Only physical directory names. Never reuse a previous realpath of a logical spelling.
const directories = new Map();
const MAX_DIRECTORIES = 4096;

function forgetPolicy() {
	directories.clear();
	seen.clear();
}

function rememberDirectory(dir, eligible) {
	if (directories.size >= MAX_DIRECTORIES && !directories.has(dir)) directories.clear();
	directories.set(dir, eligible);
}

// Unix path keys are latin1-encoded bytes. Pass ASCII directly, but don't let fs UTF-8 encode a byte name.
function nativePath(file) {
	return FOLD_CASE || !/[^\x00-\x7f]/.test(file) ? file : Buffer.from(file, "latin1");
}

function physical(dir) {
	return fs.realpathSync.native(nativePath(dir), { encoding: FOLD_CASE ? "utf8" : "latin1" });
}

function eligibleDirectory(dir) {
	let eligible = directories.get(dir);
	if (eligible !== undefined) return eligible;
	// The logical path check may not see a bulk directory hidden behind a symlink.
	if (SKIPPED_PART.test(dir)) {
		rememberDirectory(dir, false);
		return false;
	}
	const visited = [];
	for (;;) {
		visited.push(dir);
		const marker = fs.statSync(nativePath(path.join(dir, ".git")), { throwIfNoEntry: false });
		if (marker && (marker.isDirectory() || marker.isFile())) {
			eligible = true;
			break;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			eligible = false;
			break;
		}
		dir = parent;
		eligible = directories.get(dir);
		if (eligible !== undefined) break;
	}
	for (let i = visited.length - 1; i >= 0; i--) rememberDirectory(visited[i], eligible);
	return eligible;
}

/** false: skip. null: ambiguous, defer to the host without learning. Otherwise the physical parent. */
function candidateParent(file, directoryOp) {
	try {
		// File-only operations need only the physical parent. The host checks the
		// leaf before ACK 3; only structural operations may target a checkout itself.
		const entry = directoryOp ? fs.lstatSync(nativePath(file), { throwIfNoEntry: false }) : undefined;
		if (entry?.isDirectory()) return eligibleDirectory(physical(file)) ? null : false;
		if (entry && !entry.isFile()) return null;
		const immediate = path.dirname(file);
		let dir = immediate;
		for (;;) {
			let real;
			try {
				real = physical(dir);
			} catch (error) {
				// A writer can create missing parent directories. Inherit from the nearest
				// existing one, but don't cache the missing suffix or a hint on its behalf.
				if (
					error.code !== "ENOENT" ||
					path.basename(dir) === ".." ||
					fs.lstatSync(nativePath(dir), { throwIfNoEntry: false })
				)
					return null;
				const parent = path.dirname(dir);
				if (parent === dir) return null;
				dir = parent;
				continue;
			}
			if (!eligibleDirectory(real)) return false;
			return dir === immediate && (!directoryOp || entry) ? real : null;
		}
	} catch {
		// Inaccessible path, marker or parent. Never turn uncertainty into a negative cache entry.
		return null;
	}
}
// The worker owns a reusable connection while the writing thread waits on the shared ACK state.
let relay;
// Until the frame is on the channel: starting the relay worker and connecting, which a loaded machine slows.
const SEND_TIMEOUT_MS = 10_000;
// From the frame on the channel to its ACK. The broker answers within its own receipt timeout (1.5s).
const ACK_TIMEOUT_MS = 2000;
const MAX_PATH_BYTES = 65536;

/**
 * Send each target to the host's touch channel and wait for its ACK: the host snapshots the
 * file (or every file below a directory) before the write goes ahead. Never throws.
 */
function logTargets(sock, id, targets, sync, directoryOp) {
	if (targets.length === 0) return;
	logging = true;
	let policyChanged = false;
	try {
		if (sock !== routeSock || id !== routeId) {
			routeSock = sock;
			routeId = id;
			routeFailed = typeof id !== "string" || id.length < 1 || id.length > 64 || /[^A-Za-z0-9_-]/.test(id);
			forgetPolicy();
		}
		if (routeFailed) return;
		for (const target of targets) {
			const file = hostPath(target);
			if (file === undefined) continue;
			const skip = skipped(file);
			if (POLICY_FILE.test(file) && (!skip || !skipped(path.dirname(file)))) {
				// Re-report each rule edit, even in a previously ignored directory. File-only
				// ignores got ACK 1 and may also stop being ignored after this mutation.
				policyChanged = true;
				forgetPolicy();
			}
			if (skip) continue;
			const parent = candidateParent(file, directoryOp);
			if (parent === false) continue;
			const key = !sync && parent !== null ? path.join(parent, path.basename(file)) : undefined;
			if (key !== undefined && seen.has(key)) continue;
			const ack = report(sock, id, file);
			if (ack === 3 && parent !== null) {
				// A symlinked parent might have been retargeted while awaiting the host.
				try {
					if (physical(path.dirname(file)) === parent) rememberDirectory(parent, false);
				} catch {
					// Parent disappeared; discard the hint, but still process the next target.
				}
			} else if (ack === 1 && key !== undefined) seen.add(key);
			else if (ack === 2) {
				routeFailed = true;
				break;
			}
		}
	} catch {
		// Best effort: an operation must not fail because reporting did.
	} finally {
		// In particular, a rename has two pre-mutation targets. Neither one's old
		// rules should seed tracking for the filesystem after that rename.
		if (policyChanged) forgetPolicy();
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

/** One request/ACK round trip. 2 is a local transport failure, never a wire ACK. */
function report(sock, id, file) {
	const size = FOLD_CASE ? Buffer.byteLength(file) : file.length;
	if (size === 0 || size > MAX_PATH_BYTES || file.includes("\0")) return 0;
	const length = 3 + id.length + size;
	// Unpooled so the worker can take ownership of exactly this frame.
	const frame = Buffer.allocUnsafeSlow(4 + length);
	frame.writeUInt32LE(length, 0);
	frame[4] = 1; // version
	frame[5] = 10; // FilteredTouch
	frame[6] = id.length;
	frame.write(id, 7, id.length, "ascii");
	frame.write(file, 7 + id.length, size, FOLD_CASE ? "utf8" : "latin1");
	const client = getRelay(sock);
	const { worker, ack } = client;
	Atomics.store(ack, 0, -1);
	worker.postMessage(frame, [frame.buffer]);
	// The worker moves -1 to -2 once the frame is written, then to the ACK. Only the host's answer is
	// held to the ACK budget: a cold relay must not cost a cell its tracking (a failed report ends the route).
	if (!waitPast(ack, -1, SEND_TIMEOUT_MS) || !waitPast(ack, -2, ACK_TIMEOUT_MS)) {
		// A late ACK must not satisfy the next route's request.
		stopRelay(client);
		return 2;
	}
	return Atomics.load(ack, 0);
}

/**
 * Wait until `word[0]` is no longer `state`; false once `timeoutMs` passes first. The worker stores an ACK before it
 * notifies, so that notify can land after this thread has seen the ACK and started the next report: "ok" alone does
 * not mean the word changed. Taken as an answer, the report would pass on its frame's ACK to the next frame.
 */
function waitPast(word, state, timeoutMs) {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		if (Atomics.load(word, 0) !== state) return true;
		const left = deadline - performance.now();
		if (left <= 0) return false;
		Atomics.wait(word, 0, state, left);
	}
}

// POSIX keys map each filesystem byte to one character. `/`, `.` and `..` still work
// with node:path, and a string and a Buffer naming the same file share one dedupe key.
function byteKey(text) {
	return Buffer.byteLength(text) === text.length ? text : Buffer.from(text).toString("latin1");
}

/** An absolute host path key; undefined for descriptors, Windows devices and non-path arguments. */
function hostPath(value) {
	if (value instanceof URL) {
		if (value.protocol !== "file:") return undefined;
		value = fileURLToPath(value);
	}
	if (Buffer.isBuffer(value)) value = value.toString(FOLD_CASE ? "utf8" : "latin1");
	else if (typeof value !== "string") return undefined;
	else if (!FOLD_CASE) value = byteKey(value);
	if (FOLD_CASE) {
		// Inspecting a pipe opens it, which can take its only instance before the caller connects.
		const file = path.resolve(value);
		return WINDOWS_DEVICE.test(file) ? undefined : file;
	}
	if (!path.isAbsolute(value)) {
		// process.cwd() decodes UTF-8. Recover the actual directory bytes if that may have been lossy.
		const cwd = process.cwd();
		const base = cwd.includes("\uFFFD") ? fs.realpathSync.native(".", { encoding: "latin1" }) : byteKey(cwd);
		value = base.endsWith("/") ? base + value : `${base}/${value}`;
	}
	// POSIX traverses a symlink before its following `..`; lexical resolution would report another file.
	return POSIX_PARENT.test(value) ? value : path.normalize(value);
}

module.exports = { install, trackedBuiltin };
