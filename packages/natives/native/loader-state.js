import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { embeddedAddon } from "./embedded-addon.js";
import { bindingsHaveReleaseIdentity, bindingsReleaseVersion, containsVersionStamp } from "./version-sentinel.js";

/**
 * Native addon loader for `@oh-my-pi/pi-natives`.
 *
 * Owns every step between "Node imports `native/index.js`" and "the right
 * `pi_natives.<platform>-<arch>*.node` is required, validated, and returned":
 * platform detection, candidate-path resolution, on-disk staging from
 * `node_modules` (Windows update safety), embedded-addon extraction (Bun
 * standalone binaries), release-stamp validation, and the aggregated error
 * surface for diagnostic-friendly failures.
 *
 * `native/index.js` is reduced to one `loadNative()` call plus the generated
 * surface-area exports between `MARKER_START`/`MARKER_END` (rewritten by
 * `scripts/gen-enums.ts`); everything else lives here so the pure helpers stay
 * unit-testable without triggering the side-effectful module-load path.
 *
 * Background (issue #823): `bun build --compile --define PI_COMPILED=true`
 * substitutes the bare identifier `PI_COMPILED`, NOT `process.env.PI_COMPILED`,
 * so a runtime read of the env var returns `undefined`. Older CommonJS loader
 * code also saw the original build-host absolute path in `__filename`; ESM
 * `import.meta.url` is rewritten to the bunfs URL. The embedded-addon
 * presence (true iff the build pipeline ran `embed:native`, false in the
 * post-build `--reset` stub) is the authoritative compiled-mode signal.
 */

const SUPPORTED_PLATFORMS = [
	"linux-x64",
	"linux-arm64",
	"darwin-x64",
	"darwin-arm64",
	"win32-x64",
	"win32-arm64",
];

/**
 * Streaming startup marker, enabled by `PI_DEBUG_STARTUP`. Local copy of the
 * pi-utils helper (this loader cannot depend on pi-utils). Synchronous on
 * purpose: extraction/dlopen hangs must still leave the `:start` marker.
 * @param {string} text
 */
function startupMarker(text) {
	if (!process.env.PI_DEBUG_STARTUP) return;
	try {
		fs.writeSync(2, `[startup] ${text}\n`);
	} catch {
		// stderr unavailable; markers are best-effort
	}
}

function getNativesDir() {
	// Match pi-utils directory overrides without depending on pi-utils.
	const override = process.env.PI_NATIVES_DIR?.trim();
	if (override) {
		let dir = override;
		if (dir === "~") dir = os.homedir();
		else if (dir.startsWith("~/") || dir.startsWith("~\\")) dir = os.homedir() + dir.slice(1);
		if (path.isAbsolute(dir)) return path.normalize(dir);
	}
	const xdgDataHome = process.env.XDG_DATA_HOME;
	if (xdgDataHome && fs.existsSync(path.join(xdgDataHome, "omp"))) {
		return path.join(xdgDataHome, "omp", "natives");
	}
	return path.join(os.homedir(), ".omp", "natives");
}

/**
 * Bun's install cache has no `node_modules` around a release copy, so
 * `require.resolve` cannot reach the platform leaf beside it: a version-pinned
 * sibling (`pi-natives-<tag>@<version>@@@N`) of the core package. Scan the core
 * package's scope directory for the leaf that holds the addon, matching the
 * running version (issue #8901).
 */
function findScopedLeafPackageDir(platformTag, addonFilename) {
	const scopeDir = path.join(import.meta.dir, "..", "..");
	let names;
	try {
		names = fs.readdirSync(scopeDir);
	} catch {
		return null;
	}
	const leafName = `pi-natives-${platformTag}`;
	const leaves = names.filter(name => name === leafName || name.startsWith(`${leafName}@${packageJson.version}@`));
	for (const name of leaves) {
		const dir = path.join(scopeDir, name);
		if (fs.existsSync(path.join(dir, addonFilename))) return dir;
	}
	return null;
}

function resolveLeafPackageDir(platformTag, addonFilename) {
	try {
		const require_ = createRequire(import.meta.url);
		return path.dirname(require_.resolve(`@oh-my-pi/pi-natives-${platformTag}/package.json`));
	} catch {
		return findScopedLeafPackageDir(platformTag, addonFilename);
	}
}

// =========================================================================
// Pure helpers — re-exported for unit tests in `packages/natives/test/`.
// =========================================================================

/**
 * @param {{
 *   embeddedAddon: { platformTag: string; version: string; file: unknown } | null | undefined;
 *   env: Record<string, string | undefined>;
 *   importMetaUrl: string | null | undefined;
 * }} input
 * @returns {boolean}
 */
export function detectCompiledBinary({ embeddedAddon, env, importMetaUrl }) {
	if (embeddedAddon) return true;
	if (env && env.PI_COMPILED) return true;
	if (typeof importMetaUrl === "string") {
		if (importMetaUrl.includes("$bunfs")) return true;
		if (importMetaUrl.includes("~BUN")) return true;
		if (importMetaUrl.includes("%7EBUN")) return true;
	}
	return false;
}
/**
 * Decide whether the loader should mirror the package's `native/<filename>.node`
 * into the per-version cache directory (`~/.omp/natives/<version>/`) before loading.
 *
 * Windows-only safety net for `bun install -g` updates: when a previous `omp`
 * process is running, bun cannot overwrite the locked `.node` inside
 * `node_modules/@oh-my-pi/pi-natives/native/`, leaving an old binary next to a
 * newer `index.js` and producing `<sym> is not a function` crashes on the next
 * launch. Staging into the version-pinned cache:
 *   1. Gives every package version its own filesystem path, so concurrent omp
 *      processes never collide on the same file.
 *   2. Makes the running process keep its handle on the cache copy, freeing bun
 *      to overwrite the `node_modules` copy on subsequent updates.
 * Disabled on non-Windows (no file-lock problem), in workspace dev (`nativeDir`
 * is not inside a `node_modules` segment), and for compiled binaries (handled
 * by `maybeExtractEmbeddedAddon`).
 *
 * @param {{ platform: NodeJS.Platform | string; isCompiledBinary: boolean; nativeDir: string }} input
 * @returns {boolean}
 */
export function shouldStageNodeModulesAddon({ platform, isCompiledBinary, nativeDir }) {
	if (platform !== "win32") return false;
	if (isCompiledBinary) return false;
	// Check both separators independently of the host's `path.sep`: this helper
	// is shared by the loader (running on Windows with `\`) and the test suite
	// (typically running on POSIX hosts when CI executes the regression test).
	const normalizedNativeDir = nativeDir.toLowerCase();
	return normalizedNativeDir.includes("\\node_modules\\") || normalizedNativeDir.includes("/node_modules/");
}

/**
 * @param {{
 *   addonFilename: string;
 *   isCompiledBinary: boolean;
 *   stageFromNodeModules?: boolean;
 *   nativeDir: string;
 *   leafPackageDir?: string | null;
 *   execDir: string;
 *   versionedDir: string;
 *   userDataDir: string;
 * }} input
 * @returns {string[]}
 */
export function resolveLoaderCandidates({
	addonFilename,
	isCompiledBinary,
	stageFromNodeModules = false,
	nativeDir,
	leafPackageDir = null,
	execDir,
	versionedDir,
	userDataDir,
}) {
	const dirs = isCompiledBinary
		? [versionedDir, userDataDir, nativeDir, execDir]
		: [
				...(stageFromNodeModules ? [versionedDir] : []),
				...(leafPackageDir ? [leafPackageDir] : []),
				nativeDir,
				execDir,
			];
	return [...new Set(dirs.map(dir => path.join(dir, addonFilename)))];
}

// =========================================================================

function parseReleaseVersion(version) {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isOlderReleaseVersion(candidate, current) {
	const candidateParts = parseReleaseVersion(candidate);
	// A prerelease (`19.4.11-canary.1`) counts as its release here: every release below
	// 19.4.11 is older, 19.4.11 itself and anything above stays.
	const currentParts = parseReleaseVersion(current.replace(/-[0-9A-Za-z.-]+$/, ""));
	if (!candidateParts || !currentParts) return false;
	for (let index = 0; index < candidateParts.length; index++) {
		if (candidateParts[index] !== currentParts[index]) {
			return candidateParts[index] < currentParts[index];
		}
	}
	return false;
}

// A concurrently starting older OMP binary creates or refreshes this directory
// before extracting its addon. Keep fresh directories long enough for that
// startup to finish; a later launch can reclaim them once they are genuinely
// stale.
const NATIVE_CACHE_CLEANUP_GRACE_MS = 10 * 60_000;

/**
 * Create a version cache directory and refresh its activity timestamp before
 * extraction or staging begins. Recursive mkdir does not update the mtime of
 * an existing directory, so the explicit touch is what protects interrupted
 * or partially populated caches from concurrent cleanup.
 *
 * @param {string} versionedDir
 */
export function prepareNativeVersionDir(versionedDir) {
	fs.mkdirSync(versionedDir, { recursive: true });
	const now = new Date();
	fs.utimesSync(versionedDir, now, now);
}

/**
 * Processes holding a file under `dir` mapped (Linux) or open (macOS), and
 * whether the probe could inspect every process. Windows refuses to unlink a
 * loaded DLL, so nothing there needs a probe.
 *
 * @param {string} dir
 * @returns {{ holders: number[]; complete: boolean }}
 */
export function nativeCacheHolders(dir) {
	const holders = [];
	if (process.platform === "darwin") {
		// lsof walks every process's descriptors: about 1 s per 1,000 processes.
		// `-b` would skip the stat calls `+D` needs to match the tree.
		const result = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-Fp", "+D", dir], { timeout: 5_000 });
		for (const line of result.stdout.toString().split("\n")) {
			if (line.startsWith("p")) holders.push(Number(line.slice(1)));
		}
		// lsof exits 1 with no output when no process holds a file in the tree.
		// Failed, killed, or warning probes are incomplete.
		const complete =
			result.stderr.length === 0 && (result.exitCode === 0 || (result.exitCode === 1 && holders.length === 0));
		return { holders, complete };
	}
	if (process.platform === "linux") {
		// dlopen closes its descriptor, but the file remains in the process's
		// memory map until it exits. /proc escapes newline in mapped paths.
		const prefix = `${fs.realpathSync(dir)}/`.replaceAll("\n", "\\012");
		for (const pid of fs.readdirSync("/proc")) {
			if (!/^\d+$/.test(pid)) continue;
			const procDir = `/proc/${pid}`;
			try {
				if (fs.readFileSync(`${procDir}/maps`, "utf8").includes(prefix)) holders.push(Number(pid));
			} catch (err) {
				// Exited, or unreadable: another user's process, PID 1 and system
				// daemons, and same-uid processes holding capabilities we lack
				// (`systemd --user`) all refuse an unprivileged reader. Counting
				// those as holders would disable cleanup on every host, so a cache
				// is reclaimed under sessions this process cannot inspect.
				if (err.code === "ENOENT" || err.code === "ESRCH" || err.code === "EACCES" || err.code === "EPERM")
					continue;
				throw err;
			}
		}
	}
	return { holders, complete: true };
}

// Check the kernel rather than a loader-written lease: already running releases
// do not know about the new cleanup policy. An incomplete probe must not
// authorize deletion.
function nativeCacheInUse(dir) {
	const { holders, complete } = nativeCacheHolders(dir);
	return holders.length > 0 || !complete;
}

function removeIdleNativeCache(dir, inUseProbe) {
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory() || Date.now() - stat.mtimeMs < NATIVE_CACHE_CLEANUP_GRACE_MS) return false;
	const inUse = inUseProbe(dir);
	// Startup may have touched or recreated the directory during the probe.
	const after = fs.lstatSync(dir);
	if (!after.isDirectory() || after.ino !== stat.ino || after.dev !== stat.dev || after.mtimeMs !== stat.mtimeMs)
		return false;
	if (inUse) {
		// Avoid repeating the process scan on each launch while a session holds it.
		const now = new Date();
		fs.utimesSync(dir, now, now);
		return false;
	}
	fs.rmSync(dir, { recursive: true, force: true });
	return true;
}

/**
 * Remove idle older release caches; a fresh or in-use directory is kept.
 * Filesystem and process-probe failures cannot abort startup.
 *
 * @param {{ nativesDir: string; currentVersion: string; inUse?: (dir: string) => boolean }} input
 * @returns {string[]}
 */
export function cleanupStaleNativeVersions({ nativesDir, currentVersion, inUse = nativeCacheInUse }) {
	const removed = [];
	let entries;
	try {
		entries = fs.readdirSync(nativesDir, { withFileTypes: true });
	} catch {
		return removed;
	}

	for (const entry of entries) {
		if (!entry.isDirectory() || !isOlderReleaseVersion(entry.name, currentVersion)) continue;
		const targetPath = path.join(nativesDir, entry.name);
		try {
			if (removeIdleNativeCache(targetPath, inUse)) removed.push(targetPath);
		} catch {
			// Stale caches are opportunistic cleanup only.
		}
	}
	return removed;
}

// Side-effectful loader. Everything below runs only when `loadNative()` is
// called from `native/index.js` — tests that only import the pure helpers
// above pay nothing for fs probes.
// =========================================================================

function isSafeEmbeddedAddonFilename(filename) {
	return filename.length > 0 && path.basename(filename) === filename && !filename.includes("/") && !filename.includes("\\");
}

/**
 * Embedded addons extract to `<targetDir>/embedded-<hash>/<filename>`, where
 * `hash` is the manifest's build-time content hash. Hashing verifies new
 * extractions only: the decompressed bytes are checked against that hash,
 * written through a single writable temp-file descriptor, fsynced, then
 * compared byte-for-byte against the verified buffer in bounded chunks
 * before atomic rename. If rename loses to another process, the existing
 * file is accepted only when those same bytes match. Reuse checks only the
 * file size to avoid rereading the 100+ MB addon on every startup, so an
 * already-corrupt cached file with the expected size still returns early
 * and must be removed or moved aside to trigger re-extraction. Different
 * builds of the same version never share an extraction path.
 */
const EMBEDDED_ADDON_DIR_PREFIX = "embedded-";

export function embeddedAddonPath(targetDir, file) {
	return path.join(targetDir, `${EMBEDDED_ADDON_DIR_PREFIX}${file.hash}`, file.filename);
}

function isEmbeddedAddonFileCurrent(targetPath, file) {
	try {
		const stat = fs.statSync(targetPath);
		return stat.isFile() && stat.size === file.size;
	} catch (err) {
		if (err && err.code === "ENOENT") return false;
		throw err;
	}
}

/**
 * Manifest hashes are lowercase hex and may omit leading zeros. Compare as
 * integers so a 16-digit padded digest and a shorter `toString(16)` form of
 * the same xxHash64 still match.
 * @param {string} expectedHash
 * @param {bigint} actual
 */
function embeddedAddonHashEquals(expectedHash, actual) {
	return actual === BigInt(`0x${expectedHash}`);
}

/**
 * @param {string} filename
 * @param {string} expectedHash
 * @param {NodeJS.ArrayBufferView} content
 */
function assertEmbeddedAddonHash(filename, expectedHash, content) {
	const actual = Bun.hash.xxHash64(content);
	if (!embeddedAddonHashEquals(expectedHash, actual)) {
		throw new Error(
			`Embedded addon hash mismatch for ${filename}: expected ${expectedHash}, got ${actual.toString(16).padStart(16, "0")}`,
		);
	}
}

/** Bounded read-back chunk so verification never allocates a second addon-sized buffer. */
const EMBEDDED_ADDON_READBACK_CHUNK_BYTES = 64 * 1024;

/**
 * @param {NodeJS.ArrayBufferView} content
 * @returns {Uint8Array}
 */
function embeddedAddonBytes(content) {
	if (content instanceof Uint8Array) return content;
	return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
}

/**
 * Write every byte of `content` to `fd`, retrying short writes.
 * @param {number} fd
 * @param {NodeJS.ArrayBufferView} content
 */
function writeEmbeddedAddonBytes(fd, content) {
	const bytes = embeddedAddonBytes(content);
	let offset = 0;
	while (offset < bytes.byteLength) {
		const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
		if (written <= 0) {
			throw new Error(`Embedded addon temp file write stalled after ${offset} of ${bytes.byteLength} bytes`);
		}
		offset += written;
	}
}

/**
 * Compare `filePath` with the already-verified `content` using a reusable
 * chunk buffer. Detects a byte mismatch, early EOF, and trailing bytes
 * without allocating a second addon-sized buffer.
 * @param {string} filePath
 * @param {string} filename
 * @param {NodeJS.ArrayBufferView} content
 */
function assertEmbeddedAddonFileMatches(filePath, filename, content) {
	const expected = embeddedAddonBytes(content);
	const chunk = Buffer.allocUnsafe(EMBEDDED_ADDON_READBACK_CHUNK_BYTES);
	const fd = fs.openSync(filePath, "r");
	try {
		let offset = 0;
		while (offset < expected.byteLength) {
			const toRead = Math.min(chunk.byteLength, expected.byteLength - offset);
			const bytesRead = fs.readSync(fd, chunk, 0, toRead, offset);
			if (bytesRead === 0) {
				throw new Error(
					`Embedded addon read-back truncated for ${filename}: expected ${expected.byteLength} bytes, got ${offset}`,
				);
			}
			for (let index = 0; index < bytesRead; index++) {
				if (chunk[index] !== expected[offset + index]) {
					throw new Error(`Embedded addon read-back mismatch for ${filename} at byte ${offset + index}`);
				}
			}
			offset += bytesRead;
		}
		if (fs.readSync(fd, chunk, 0, 1, offset) !== 0) {
			throw new Error(
				`Embedded addon read-back trailing bytes for ${filename}: expected ${expected.byteLength} bytes`,
			);
		}
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * macOS attaches `com.apple.quarantine` to every file a quarantine-enabled
 * process writes, including `omp` when Chrome spawns it as the extension's
 * native messaging host, and Gatekeeper then judges the addon at `dlopen()`
 * (issue #22863). The bytes come from this signed executable, not a download,
 * so the attribute is dropped before the file is published. Best-effort: the
 * addon's own Developer ID signature still covers a failure.
 */
function clearQuarantine(filePath) {
	if (process.platform !== "darwin") return;
	try {
		Bun.spawnSync(["/usr/bin/xattr", "-d", "com.apple.quarantine", filePath], {
			stdout: "ignore",
			stderr: "ignore",
			timeout: 5_000,
		});
	} catch {
		// Best-effort: the addon's own Developer ID signature covers a failure.
	}
}

function writeEmbeddedAddonFile(targetPath, content, file) {
	const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
	try {
		// Keep the create-time writable descriptor through fsync. Reopening
		// `r+` fails with EACCES when umask 0222 leaves a 0555 temp file.
		const fd = fs.openSync(tempPath, "w", 0o755);
		try {
			writeEmbeddedAddonBytes(fd, content);
			clearQuarantine(tempPath);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		assertEmbeddedAddonFileMatches(tempPath, file.filename, content);
		fs.renameSync(tempPath, targetPath);
	} catch (err) {
		try {
			fs.unlinkSync(tempPath);
		} catch {
			// Best-effort cleanup only.
		}
		throw err;
	}
}

/**
 * Refreshes the activity time of `targetDir` and of the file's
 * `embedded-<hash>` directory before probing, so neither a concurrently
 * starting newer build's `cleanupStaleNativeVersions` nor another build's
 * `pruneStaleEmbeddedAddons` removes them until this process loads the addon.
 * A directory this process cannot create or touch (read-only mount, another
 * owner) is fatal only when the file must be written: an addon already at its
 * build's hash path is used as-is. Returns the path written, or null when this
 * build's addon was already there.
 */
export function extractEmbeddedAddon({ file, targetDir }) {
	if (!isSafeEmbeddedAddonFilename(file.filename)) {
		throw new Error(`Unsafe embedded addon filename: ${file.filename}`);
	}
	if (!/^[0-9a-f]+$/.test(file.hash)) {
		throw new Error(`Unsafe embedded addon hash for ${file.filename}: ${file.hash}`);
	}
	const targetPath = embeddedAddonPath(targetDir, file);
	let prepareError = null;
	try {
		prepareNativeVersionDir(targetDir);
		prepareNativeVersionDir(path.dirname(targetPath));
	} catch (err) {
		prepareError = err;
	}
	if (isEmbeddedAddonFileCurrent(targetPath, file)) return null;
	if (prepareError) throw prepareError;
	const content = Bun.zstdDecompressSync(fs.readFileSync(file.zstdPath));
	if (content.length !== file.size) {
		throw new Error(`Embedded addon size mismatch for ${file.filename}: expected ${file.size}, got ${content.length}`);
	}
	assertEmbeddedAddonHash(file.filename, file.hash, content);
	try {
		writeEmbeddedAddonFile(targetPath, content, file);
	} catch (err) {
		// Another process published the same build first; on Windows the
		// rename then fails because that process has the file loaded.
		// Size alone is not enough: a same-size winner with the wrong bytes
		// must not be treated as this build.
		if (isEmbeddedAddonFileCurrent(targetPath, file)) {
			assertEmbeddedAddonFileMatches(targetPath, file.filename, content);
			return null;
		}
		throw err;
	}
	return targetPath;
}

/**
 * Best-effort removal of idle `embedded-<hash>` directories left by other
 * builds of this version. Fresh or in-use directories are kept for a later start.
 */
export function pruneStaleEmbeddedAddons({ targetDir, keepHash, inUse = nativeCacheInUse }) {
	const keep = `${EMBEDDED_ADDON_DIR_PREFIX}${keepHash}`;
	const removed = [];
	let entries;
	try {
		entries = fs.readdirSync(targetDir, { withFileTypes: true });
	} catch {
		return removed;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith(EMBEDDED_ADDON_DIR_PREFIX) || entry.name === keep) continue;
		const dir = path.join(targetDir, entry.name);
		try {
			if (removeIdleNativeCache(dir, inUse)) removed.push(dir);
		} catch {
			// Cache cleanup must not prevent startup.
		}
	}
	return removed;
}

/** This build's embedded addon when it targets this platform and version, else null. */
function matchingEmbeddedAddonFile(ctx) {
	if (
		!ctx.isCompiledBinary ||
		!embeddedAddon ||
		embeddedAddon.platformTag !== ctx.platformTag ||
		embeddedAddon.version !== ctx.packageVersion
	) {
		return null;
	}
	return embeddedAddon.file;
}

function maybeExtractEmbeddedAddon(ctx, file, errors) {
	if (!file) return null;

	startupMarker("native:extractEmbeddedAddon:start");
	try {
		extractEmbeddedAddon({ file, targetDir: ctx.versionedDir });
		return embeddedAddonPath(ctx.versionedDir, file);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		errors.push(`embedded addon extraction (${file.filename}): ${message}`);
		return null;
	}
}

/**
 * Final probe order for `loadNative`. When the binary carries an addon for
 * this platform and version, the unhashed `versionedDir/<filename>` paths are
 * dropped: older builds of this version extracted there, so a file at that
 * path may belong to any of them and would pass the release-version check.
 * The embedded addon is reachable only through its own hash path, which the
 * caller probes after (re-)extracting it.
 *
 * @param {{ candidates: string[]; versionedDir: string; hasEmbedded: boolean; embedded: string | null; staged: string | null }} input
 */
export function resolveRuntimeCandidates({ candidates, versionedDir, hasEmbedded, embedded, staged }) {
	const shared = hasEmbedded ? candidates.filter(candidate => path.dirname(candidate) !== versionedDir) : candidates;
	return [...new Set([...(embedded ? [embedded] : []), ...(staged ? [staged] : []), ...shared])];
}

/**
 * Mirror the `leafPackageDir ?? nativeDir` addon to `versionedDir/<filename>`
 * on Windows installs so the running process holds its lock on the cache
 * path, never on the `node_modules` copy that bun must overwrite on update.
 * No-op on non-Windows, in workspace dev, and for compiled binaries — see
 * `shouldStageNodeModulesAddon` for the gating rules.
 */
function maybeStageNodeModulesAddon(ctx, errors) {
	if (!ctx.stageFromNodeModules) return null;

	const sourcePath = path.join(ctx.leafPackageDir ?? ctx.nativeDir, ctx.addonFilename);
	const targetPath = path.join(ctx.versionedDir, ctx.addonFilename);
	if (fs.existsSync(targetPath)) return targetPath;
	if (!fs.existsSync(sourcePath)) return null;

	try {
		prepareNativeVersionDir(ctx.versionedDir);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		errors.push(`staged addon dir: ${message}`);
		return null;
	}

	try {
		// `copyFileSync` is atomic on Windows (CopyFileW) and avoids holding
		// two large buffers in JS for the read/write dance.
		fs.copyFileSync(sourcePath, targetPath);
		return targetPath;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		errors.push(`staged addon copy (${ctx.addonFilename}): ${message}`);
		return null;
	}
}

/**
 * Before release identities existed, published native addons still shared
 * this stable core ABI. Let those on-disk addons bridge a package-version bump
 * when they expose the signature; keep every identified addon and a current
 * on-disk file paired with resident old exports on the strict path below.
 */
function isCompatiblePreSentinelNativeAddon(bindings, diskHasExpectedStamp) {
	if (diskHasExpectedStamp) return false;
	if (bindingsHaveReleaseIdentity(bindings)) return false;
	return (
		typeof bindings.countTokens === "function" &&
		typeof bindings.executeShell === "function" &&
		typeof bindings.visibleWidth === "function" &&
		typeof bindings.DesktopSession === "function" &&
		typeof bindings.DesktopSession.prototype?.capture === "function" &&
		typeof bindings.DesktopSession.prototype?.execute === "function" &&
		typeof bindings.DesktopSession.prototype?.close === "function"
	);
}

export function validateLoadedBindings(ctx, bindings, candidate) {
	// In workspace dev (running out of `packages/natives/native/` rather than a
	// `node_modules` install or a compiled bundle) the local `.node` only gains
	// the new release stamp after `bun --cwd=packages/natives run build`. Skip
	// validation there so a stale post-pull dev tree boots while the rebuild
	// completes; install and compiled-binary paths still validate. The mismatch
	// is not swallowed silently: `native/index.js` exports `missingNativeExport`
	// for every symbol the stale addon predates, so the first call through one
	// reports the addon, both releases, and the rebuild command.
	if (ctx.isWorkspaceLoad) return;
	const residentVersion = bindingsReleaseVersion(bindings);
	if (residentVersion === ctx.packageVersion) return;

	// The bindings report another release (or none). Distinguish two failure
	// modes by what the file on disk carries:
	//   - disk stale: the `.node` on disk predates this loader (its own build);
	//     reinstalling re-syncs the file.
	//   - process stale: an in-place upgrade landed a new release on disk while
	//     this process still holds the previous addon generation resident in the
	//     dynamic-loader's native-module cache. `require` returns those old
	//     exports, which report the PRIOR release — disk is already consistent,
	//     so reinstall is a no-op and only restarting the process re-syncs.
	// Resident exports alone cannot tell these apart: `require` returns the
	// same exports in both cases. The restart diagnosis is valid only when the
	// selected file itself carries the current stamp; otherwise a restart would
	// simply reload stale disk.
	let diskHasExpectedStamp = false;
	try {
		diskHasExpectedStamp = containsVersionStamp(fs.readFileSync(candidate), ctx.packageVersion);
	} catch {
		// The successful require above normally guarantees readability. If the
		// file disappears concurrently, retain the safe reinstall diagnosis.
	}
	if (isCompatiblePreSentinelNativeAddon(bindings, diskHasExpectedStamp)) return;
	if (residentVersion && diskHasExpectedStamp) {
		throw new Error(
			`Loaded ${candidate}, which reports @oh-my-pi/pi-natives@${residentVersion}, but this loader is ` +
				`@${ctx.packageVersion}. omp was upgraded to ${ctx.packageVersion} while this session was running; ` +
				`the ${residentVersion} addon is still resident in this process. Disk is already consistent — ` +
				`restart omp to pick up ${ctx.packageVersion} (reinstalling changes nothing).`,
		);
	}
	throw new Error(
		`Loaded ${candidate} but it reports ${residentVersion ? `@oh-my-pi/pi-natives@${residentVersion}` : "no release version"}, ` +
			`not the @${ctx.packageVersion} this loader expects. The .node file on disk is from a different ` +
			"release than this loader — reinstall to re-sync.",
	);
}

/**
 * Identity of the addon `loadNative()` returned, in the shape the
 * missing-export diagnostic reports. Null until a load succeeds.
 * @type {{ path: string; version: string | null; packageVersion: string; stale: boolean } | null}
 */
let loadedAddon = null;

/**
 * Describe a loaded addon so a symbol it predates can name the file, the
 * release the file came from, and the release this tree expects.
 * @param {Record<string, unknown>} bindings
 * @param {string} candidate
 * @param {{ packageVersion: string }} ctx
 */
function describeLoadedAddon(bindings, candidate, ctx) {
	const version = bindingsReleaseVersion(bindings);
	return {
		path: candidate,
		version,
		packageVersion: ctx.packageVersion,
		stale: version !== ctx.packageVersion,
	};
}

/**
 * The addon behind this process's `@oh-my-pi/pi-natives` exports.
 * @returns {{ path: string; version: string | null; packageVersion: string; stale: boolean } | null}
 */
export function nativeAddonStatus() {
	return loadedAddon;
}

/**
 * Stand-in for an export the loaded addon does not provide.
 *
 * A workspace tree tolerates a release mismatch on purpose: a checkout that
 * pulled a new release keeps running until `bun run build:native` finishes
 * (see `validateLoadedBindings`), and PR CI loads release addons under a newer
 * checkout the same way. Such an addon has no value for any symbol added after
 * its build, so a bare `undefined` export surfaced as `<symbol> is not a
 * function` — every `write` call in a tree that pulled the read-projection
 * guard, for one — with nothing naming the stale addon.
 *
 * Only a stale addon gets the stub. On a current addon an absent export is not
 * version drift but a symbol this build does not implement, and callers probe
 * for exactly that (`typeof native.x === "function"`); they must keep seeing
 * `undefined`.
 * @param {string} symbolName
 * @param {ReturnType<typeof nativeAddonStatus>} [addon]
 * @returns {((...args: unknown[]) => never) | undefined}
 */
export function missingNativeExport(symbolName, addon = loadedAddon) {
	if (!addon?.stale) return undefined;
	return () => {
		throw new Error(missingNativeExportMessage(symbolName, addon));
	};
}

/**
 * Static reads a {@link missingNativeClass} stand-in answers normally rather
 * than throwing: the function-object intrinsics every caller and inspector
 * touches, and `then`, so an accidental `await` on the export resolves to the
 * class instead of exploding somewhere unrelated.
 */
const CLASS_STUB_PLAIN_STATICS = new Set(["prototype", "name", "length", "constructor", "then"]);

/**
 * Class counterpart of {@link missingNativeExport}: a stand-in that fails with
 * the addon's identity attached instead of as a bare `undefined` export, which
 * surfaces as `undefined is not a constructor` at the callsite and names
 * nothing.
 *
 * Same staleness rule as the function stub: only a stale addon gets a
 * stand-in, so `typeof native.Thing === "function"` capability probes against
 * a current addon keep their meaning.
 *
 * Several of these classes are entered through a static rather than a
 * constructor — `FileLock.tryAcquire`, `IpcServer.listen`, `Process.fromPid`,
 * `PowerAssertion.start` — so the stand-in answers any other static read with
 * the same diagnostic. Only a stale addon reaches it, and only for a class
 * that addon does not carry, so nothing on a healthy tree meets a proxy.
 * @param {string} symbolName
 * @param {ReturnType<typeof nativeAddonStatus>} [addon]
 * @returns {(new (...args: unknown[]) => never) | undefined}
 */
export function missingNativeClass(symbolName, addon = loadedAddon) {
	if (!addon?.stale) return undefined;
	const stub = class MissingNativeClass {
		constructor() {
			throw new Error(missingNativeExportMessage(symbolName, addon));
		}
	};
	return new Proxy(stub, {
		get(target, key, receiver) {
			if (typeof key === "symbol" || CLASS_STUB_PLAIN_STATICS.has(key)) return Reflect.get(target, key, receiver);
			throw new Error(missingNativeExportMessage(`${symbolName}.${key}`, addon));
		},
	});
}

/**
 * Actionable text for {@link missingNativeExport}. `addon` is injectable so the
 * wording can be pinned without a stale `.node` on disk.
 * @param {string} symbolName
 * @param {ReturnType<typeof nativeAddonStatus>} [addon]
 * @returns {string}
 */
export function missingNativeExportMessage(symbolName, addon = loadedAddon) {
	const rebuild = "rebuild it with `bun run build:native`";
	if (!addon) return `@oh-my-pi/pi-natives does not export \`${symbolName}\`; ${rebuild}.`;
	if (!addon.stale) {
		return `@oh-my-pi/pi-natives export \`${symbolName}\` is missing from ${addon.path}; ${rebuild}.`;
	}
	const loaded = addon.version
		? `the @oh-my-pi/pi-natives@${addon.version} addon`
		: "an addon without a release stamp";
	return (
		`@oh-my-pi/pi-natives export \`${symbolName}\` is missing: ${addon.path} is ${loaded}, not ` +
		`@${addon.packageVersion} — ${rebuild}.`
	);
}

/**
 * Install the addon's bounded Tokio runtime now that `dlopen` has returned and
 * the dynamic-loader lock is released. The Rust `#[module_init]` deliberately
 * does NOT build the runtime — spawning worker threads under the loader lock
 * deadlocks on some hosts — so it exposes `__ompInstallTokioRuntime` for the
 * loader to call once, before any async native runs. Best-effort: older addons
 * predating this export simply fall back to napi-rs's default runtime.
 */
function installNativeTokioRuntime(bindings) {
	const install = bindings.__ompInstallTokioRuntime;
	if (typeof install !== "function") return;
	try {
		install();
		startupMarker("native:tokioRuntime:installed");
	} catch (err) {
		startupMarker(`native:tokioRuntime:failed:${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Point the addon at `<nativesDir>/grammars`, where the agent downloads the
 * tree-sitter grammars that load as WebAssembly on demand (pi-utils
 * `getNativeGrammarsDir()` resolves the same path). Version cleanup never
 * touches it: only release-version directories are removed. Older addons
 * predating the export link every grammar and need no directory.
 */
function configureGrammarDir(bindings, nativesDir) {
	const setGrammarDir = bindings.__ompSetGrammarDir;
	if (typeof setGrammarDir === "function") setGrammarDir(path.join(nativesDir, "grammars"));
}


/**
 * Path a compiled binary loads its addon from: this build's `embedded-<hash>/`
 * path when it embeds an addon (the shared `versionedDir/<filename>` path is
 * never probed then), else the shared one.
 */
function compiledAddonPath(ctx) {
	const file = matchingEmbeddedAddonFile(ctx);
	return file ? embeddedAddonPath(ctx.versionedDir, file) : path.join(ctx.versionedDir, ctx.addonFilename);
}

function buildHelpMessage(ctx) {
	if (ctx.isCompiledBinary) {
		const targetPath = compiledAddonPath(ctx);
		const downloadUrl = `https://github.com/can1357/oh-my-pi/releases/latest/download/${ctx.addonFilename}`;
		return (
			`The compiled binary should extract:\n  ${targetPath}\n\n` +
			`If missing, delete ${ctx.versionedDir} and re-run, or download manually:\n` +
			`  curl -fsSL "${downloadUrl}" -o "${targetPath}"`
		);
	}
	return (
		"If installed via npm/bun, try reinstalling: bun install @oh-my-pi/pi-natives\n" +
		"If developing locally, build with: bun --cwd=packages/natives run build\n" +
		"Explicit targets: bun scripts/bazel-natives.ts <target> --dest packages/natives/native"
	);
}

/**
 * Initialize the loader context: resolves every path and policy decision once
 * so the inner load loop stays a pure require/validate pipeline. Called from
 * `loadNative()` rather than at module scope so importing pure helpers from
 * this file doesn't trigger filesystem probes.
 */
/**
 * @param {{ nativeDir?: string; platform?: NodeJS.Platform | string; isCompiledBinary?: boolean; leafPackageDir?: string | null }} [overrides]
 */
export function initLoaderContext(overrides = {}) {
	const platform = overrides.platform ?? process.platform;
	const platformTag = `${platform}-${process.arch}`;
	const packageVersion = packageJson.version;
	const nativeDir = overrides.nativeDir ?? path.join(import.meta.dir, "..", "native");
	const execDir = path.dirname(process.execPath);
	const nativesDir = getNativesDir();
	const versionedDir = path.join(nativesDir, packageVersion);
	const userDataDir =
		platform === "win32"
			? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "omp")
			: path.join(os.homedir(), ".local", "bin");

	const isCompiledBinary =
		overrides.isCompiledBinary ??
		detectCompiledBinary({
			embeddedAddon,
			env: process.env,
			importMetaUrl: import.meta.url,
		});
	const normalizedNativeDir = platform === "win32" ? nativeDir.toLowerCase() : nativeDir;
	// A published core manifest declares its platform leaf in `optionalDependencies`; a
	// checkout does not. A release copied into bun's install cache has no `node_modules`
	// segment, so the path alone cannot tell it from a checkout (issue #8901).
	const isWorkspaceLoad =
		!isCompiledBinary &&
		!packageJson.optionalDependencies?.[`@oh-my-pi/pi-natives-${platformTag}`] &&
		!normalizedNativeDir.includes("\\node_modules\\") &&
		!normalizedNativeDir.includes("/node_modules/");
	const addonFilename = `pi_natives.${platformTag}.node`;
	const leafPackageDir =
		isCompiledBinary || isWorkspaceLoad
			? null
			: overrides.leafPackageDir === undefined
				? resolveLeafPackageDir(platformTag, addonFilename)
				: overrides.leafPackageDir;
	const stageFromNodeModules = shouldStageNodeModulesAddon({
		platform,
		isCompiledBinary,
		nativeDir: normalizedNativeDir,
	});

	const candidates = resolveLoaderCandidates({
		addonFilename,
		isCompiledBinary,
		stageFromNodeModules,
		nativeDir,
		leafPackageDir,
		execDir,
		versionedDir,
		userDataDir,
	});

	// Release validation compares `__piNativesBuildVersion()` — the version the
	// build pipeline stamps into the addon after linking
	// (`scripts/stamp-native-version.ts`) — with `package.json#version`, so a
	// `.node` from a different release is rejected at load time instead of
	// surfacing later as a silent `<sym> is not a function` crash from a
	// Windows locked-file update.

	return {
		platformTag,
		packageVersion,
		nativeDir,
		leafPackageDir,
		versionedDir,
		isCompiledBinary,
		stageFromNodeModules,
		addonFilename,
		candidates,
		isWorkspaceLoad,
		nativesDir,
	};
}

/**
 * Exports of each `.node` file this copy of the loader opened, by the path it
 * was opened at.
 * @type {Map<string, Record<string, unknown>>}
 */
const openedAddons = new Map();

/**
 * Open one `.node` addon and return its exports, as `require` does for a
 * `.node` file. `process.dlopen` rather than `require`: Bun's `require` cannot
 * load any module from a path that contains `?` (it reads the path cut at the
 * `?`), and the addon's directory follows `HOME`, `PI_NATIVES_DIR` or the
 * install location, so it can hold one. `dlopen` takes the path as it is.
 *
 * Like `require`, it opens a file once and then returns the same exports:
 * `loadNative()` runs again on every call of the lazy entrypoints
 * (`clipboard.js`, `desktop.js`, …), and a second `dlopen` of the file runs the
 * addon's init again, which makes new classes that `instanceof` against the
 * first ones fails.
 * @param {string} candidate
 * @returns {Record<string, unknown>}
 */
export function openNativeAddon(candidate) {
	const opened = openedAddons.get(candidate);
	if (opened) return opened;
	const addonModule = { exports: {} };
	process.dlopen(addonModule, candidate);
	openedAddons.set(candidate, addonModule.exports);
	return addonModule.exports;
}

export function loadNative() {
	startupMarker("native:loadNative:start");
	const ctx = initLoaderContext();

	const errors = [];
	const embeddedFile = matchingEmbeddedAddonFile(ctx);
	const embeddedCandidate = maybeExtractEmbeddedAddon(ctx, embeddedFile, errors);
	const stagedCandidate = embeddedCandidate ? null : maybeStageNodeModulesAddon(ctx, errors);
	const runtimeCandidates = resolveRuntimeCandidates({
		candidates: ctx.candidates,
		versionedDir: ctx.versionedDir,
		hasEmbedded: !!embeddedFile,
		embedded: embeddedCandidate,
		staged: stagedCandidate,
	});

	for (const candidate of runtimeCandidates) {
		try {
			startupMarker(`native:require:${path.basename(candidate)}`);
			const bindings = openNativeAddon(candidate);
			validateLoadedBindings(ctx, bindings, candidate);
			installNativeTokioRuntime(bindings);
			configureGrammarDir(bindings, ctx.nativesDir);
			loadedAddon = describeLoadedAddon(bindings, candidate, ctx);
			// Only the launched binary prunes: after a rebuild, a worker of a
			// still-running session re-enters the older build's loader, whose
			// "other builds" include the binary now on disk. Workers would also
			// repeat the in-use probes (an `lsof` spawn per stale version on macOS).
			if (Bun.isMainThread) {
				cleanupStaleNativeVersions({ nativesDir: ctx.nativesDir, currentVersion: ctx.packageVersion });
				if (embeddedFile) pruneStaleEmbeddedAddons({ targetDir: ctx.versionedDir, keepHash: embeddedFile.hash });
			}
			startupMarker("native:loadNative:done");
			return bindings;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			errors.push(`${candidate}: ${message}`);
		}
	}

	if (!SUPPORTED_PLATFORMS.includes(ctx.platformTag)) {
		throw new Error(
			`Unsupported platform: ${ctx.platformTag}\n` +
				`Supported platforms: ${SUPPORTED_PLATFORMS.join(", ")}\n` +
				"If you need support for this platform, please open an issue.",
		);
	}
	const details = errors.map(error => `- ${error}`).join("\n");
	throw new Error(
		`Failed to load pi_natives native addon for ${ctx.platformTag}.\n\nTried:\n${details}\n\n${buildHelpMessage(ctx)}`,
	);
}
