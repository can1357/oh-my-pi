import * as fs from "node:fs";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { embeddedAddon } from "./embedded-addon.js";
import {
	detectCompiledBinary,
	embeddedAddonPath,
	extractEmbeddedAddons,
	getNativesDir,
	hasMatchingEmbeddedAddon,
	isWorkspaceCheckoutDir,
	resolveLeafPackageDir,
	shouldStageNodeModulesAddon,
	stageFileToVersionedDir,
	verifyOptionalSha256,
} from "./loader-state.js";

/**
 * Canonical filename of the `omp_v8_eval` companion binary for a platform/arch pair.
 * @param {string} [platform]
 * @param {string} [arch]
 * @returns {string}
 */
export function getV8EvalBinaryFilename(platform = process.platform, arch = process.arch) {
	return `omp_v8_eval.${platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
}

/**
 * Whether the current Linux process links against musl (read from `/proc/self/exe` PT_INTERP).
 * @returns {boolean}
 */
export function isLinuxMusl() {
	if (process.platform !== "linux") return false;
	let fd;
	try {
		fd = fs.openSync("/proc/self/exe", "r");
		const header = Buffer.alloc(64);
		if (fs.readSync(fd, header, 0, 64, 0) < 64) return false;
		if (header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) return false;
		const phoff = Number(header.readBigUInt64LE(32));
		const phentsize = header.readUInt16LE(54);
		const phnum = header.readUInt16LE(56);
		const tableSize = phentsize * phnum;
		if (phentsize < 40 || tableSize === 0 || tableSize > 65536) return false;
		const table = Buffer.alloc(tableSize);
		if (fs.readSync(fd, table, 0, tableSize, phoff) < tableSize) return false;
		for (let offset = 0; offset + phentsize <= table.length; offset += phentsize) {
			if (table.readUInt32LE(offset) !== 3) continue;
			const interpOffset = Number(table.readBigUInt64LE(offset + 8));
			const filesz = Number(table.readBigUInt64LE(offset + 32));
			if (filesz === 0 || filesz > 4096) return false;
			const interp = Buffer.alloc(filesz);
			const read = fs.readSync(fd, interp, 0, filesz, interpOffset);
			return interp.subarray(0, read).toString("utf8").replace(/\0+$/, "").includes("musl");
		}
	} catch {
		return false;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	return false;
}

const UNRESOLVED = Symbol("unresolved");
/** @type {string | null | typeof UNRESOLVED} */
let cachedV8EvalBinaryPath = UNRESOLVED;
/** @type {{ dev: number, ino: number, size: number, mtimeMs: number } | null} */
let cachedV8EvalBinaryStat = null;
/** @type {boolean | null} */
let cachedHasV8EvalBinary = null;
/** @type {boolean | null} */
let cachedIsMusl = null;

function cacheUnavailable() {
	cachedV8EvalBinaryPath = null;
	cachedV8EvalBinaryStat = null;
	cachedHasV8EvalBinary = false;
	return { available: false, path: null };
}

function statExecutable(filePath, followSymlinks) {
	try {
		const st = followSymlinks ? fs.statSync(filePath) : fs.lstatSync(filePath);
		if (!st.isFile()) return null;
		if (process.platform !== "win32") {
			fs.accessSync(filePath, fs.constants.X_OK);
		}
		return st;
	} catch {
		return null;
	}
}

function isRegularExecutable(filePath) {
	return statExecutable(filePath, true) !== null;
}

function isStrictExtractedExecutable(filePath, expectedSha256, cachedStat) {
	const st = statExecutable(filePath, false);
	if (!st) return null;
	const statMatched =
		cachedStat !== null &&
		cachedStat !== undefined &&
		st.dev === cachedStat.dev &&
		st.ino === cachedStat.ino &&
		st.size === cachedStat.size &&
		st.mtimeMs === cachedStat.mtimeMs;
	try {
		if (!statMatched && !verifyOptionalSha256(filePath, expectedSha256)) return null;
	} catch {
		return null;
	}
	return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
}

function buildDiskCandidates(platformTag, filename, versionedDir) {
	const leafDir = resolveLeafPackageDir(platformTag, [filename]);
	const candidates = [
		...(leafDir ? [path.join(leafDir, filename)] : []),
		path.join(import.meta.dir, filename),
		path.join(versionedDir, filename),
	];
	if (isWorkspaceCheckoutDir({ isCompiledBinary: false, platformTag, nativeDir: import.meta.dir })) {
		const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
		if (fs.existsSync(path.join(repoRoot, "crates", "v8-eval", "Cargo.toml"))) {
			const cargoName = process.platform === "win32" ? "omp-v8-eval.exe" : "omp-v8-eval";
			candidates.push(
				path.join(repoRoot, "target", "local", cargoName),
				path.join(repoRoot, "target", "release", cargoName),
				path.join(repoRoot, "target", "debug", cargoName),
			);
		}
	}
	return candidates;
}

/**
 * Locate the `omp_v8_eval` binary. When `extract` is false, avoids
 * decompressing an embedded compiled-binary payload during startup/description
 * rendering while still memoizing positive and negative results.
 * @param {{ extract: boolean }} opts
 * @returns {{ available: boolean, path: string | null }}
 */
function locateV8EvalBinary({ extract }) {
	const isCompiledBinary = detectCompiledBinary({
		embeddedAddon,
		env: process.env,
		importMetaUrl: import.meta.url,
	});
	if (!extract && cachedHasV8EvalBinary !== null) {
		return { available: cachedHasV8EvalBinary, path: null };
	}
	if (cachedV8EvalBinaryPath !== UNRESOLVED) {
		if (cachedV8EvalBinaryPath === null) return { available: false, path: null };
		if (isCompiledBinary) {
			const verifiedStat = isStrictExtractedExecutable(
				cachedV8EvalBinaryPath,
				embeddedAddon?.v8EvalBinary?.sha256,
				cachedV8EvalBinaryStat,
			);
			if (verifiedStat) {
				cachedV8EvalBinaryStat = verifiedStat;
				return { available: true, path: cachedV8EvalBinaryPath };
			}
		} else if (isRegularExecutable(cachedV8EvalBinaryPath)) {
			return { available: true, path: cachedV8EvalBinaryPath };
		}
		cachedV8EvalBinaryPath = UNRESOLVED;
		cachedV8EvalBinaryStat = null;
		cachedHasV8EvalBinary = null;
	}
	cachedIsMusl ??= isLinuxMusl();
	if (cachedIsMusl) {
		return cacheUnavailable();
	}
	const platformTag = `${process.platform}-${process.arch}`;
	const filename = getV8EvalBinaryFilename(process.platform, process.arch);
	const versionedDir = path.join(getNativesDir(), packageJson.version);

	if (isCompiledBinary) {
		if (
			!embeddedAddon?.v8EvalBinary ||
			!hasMatchingEmbeddedAddon({ isCompiledBinary: true, platformTag, packageVersion: packageJson.version })
		) {
			// Compiled binaries must never fall through to unhashed disk paths when the
			// matching embedded companion payload is absent.
			return cacheUnavailable();
		}
		if (!extract) {
			cachedHasV8EvalBinary = true;
			return { available: true, path: null };
		}
		// Fail closed when a matching embedded companion is present so compiled
		// binaries never silently substitute a stale on-disk executable.
		try {
			extractEmbeddedAddons({ files: [embeddedAddon.v8EvalBinary], targetDir: versionedDir });
			const extracted = embeddedAddonPath(versionedDir, embeddedAddon.v8EvalBinary);
			const verifiedStat = isStrictExtractedExecutable(extracted, embeddedAddon.v8EvalBinary.sha256, null);
			if (verifiedStat) {
				cachedV8EvalBinaryPath = extracted;
				cachedV8EvalBinaryStat = verifiedStat;
				cachedHasV8EvalBinary = true;
				return { available: true, path: extracted };
			}
		} catch {
			// Extraction failure fails closed below.
		}
		return { available: false, path: null };
	}

	const candidates = buildDiskCandidates(platformTag, filename, versionedDir);
	const shouldStage = shouldStageNodeModulesAddon({
		platform: process.platform,
		isCompiledBinary: false,
		nativeDir: import.meta.dir,
	});
	const stageFromNodeModules = extract && shouldStage;
	for (const candidate of candidates) {
		if (!isRegularExecutable(candidate)) continue;
		if (!extract) {
			cachedHasV8EvalBinary = true;
			if (!shouldStage) {
				cachedV8EvalBinaryPath = candidate;
			}
			return { available: true, path: candidate };
		}
		try {
			const resolved =
				stageFromNodeModules && candidate !== path.join(versionedDir, filename)
					? (stageFileToVersionedDir(candidate, versionedDir, filename) ?? candidate)
					: candidate;
			if (!isRegularExecutable(resolved)) continue;
			cachedV8EvalBinaryPath = resolved;
			cachedHasV8EvalBinary = true;
			return { available: true, path: resolved };
		} catch {
			// Ignore inaccessible paths.
		}
	}
	return cacheUnavailable();
}

/**
 * Cheap availability check for `omp_v8_eval` that avoids decompressing an
 * embedded compiled-binary payload during startup/description rendering.
 * @returns {boolean}
 */
export function hasV8EvalBinary() {
	return locateV8EvalBinary({ extract: false }).available;
}

/**
 * Resolve the `omp_v8_eval` sandbox subprocess binary for the current platform.
 * Checks embedded compiled-binary payloads, the platform leaf package / `native/`
 * directory, and local Cargo target outputs.
 * @returns {string | null}
 */
export function resolveV8EvalBinary() {
	return locateV8EvalBinary({ extract: true }).path;
}
