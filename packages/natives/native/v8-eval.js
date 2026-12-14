import * as fs from "node:fs";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { embeddedAddon } from "./embedded-addon.js";
import {
	detectCompiledBinary,
	embeddedAddonPath,
	extractEmbeddedAddon,
	getNativesDir,
	hasMatchingEmbeddedAddon,
	isLinuxMusl,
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

/** @type {{ path: string, stat: { dev: number, ino: number, size: number, mtimeMs: number } | null } | null | undefined} */
let cachedResolved;
/** @type {boolean | null} */
let cachedAvailable = null;
/** @type {boolean | null} */
let cachedIsMusl = null;

function cacheUnavailable() {
	cachedResolved = null;
	cachedAvailable = false;
	return null;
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

function buildDiskCandidates(platformTag, filename) {
	const leafDir = resolveLeafPackageDir(platformTag, filename);
	const candidates = [
		...(leafDir ? [path.join(leafDir, filename)] : []),
		path.join(import.meta.dir, filename),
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

function getV8EvalContext() {
	const isCompiledBinary = detectCompiledBinary({
		embeddedAddon,
		env: process.env,
		importMetaUrl: import.meta.url,
	});
	const platformTag = `${process.platform}-${process.arch}`;
	const filename = getV8EvalBinaryFilename(process.platform, process.arch);
	const versionedDir = path.join(getNativesDir(), packageJson.version);
	return { isCompiledBinary, platformTag, filename, versionedDir };
}

function getCachedResolvedPath() {
	if (cachedResolved === undefined) return undefined;
	if (cachedResolved === null) return null;
	if (cachedResolved.stat !== null) {
		const verifiedStat = isStrictExtractedExecutable(
			cachedResolved.path,
			embeddedAddon?.v8EvalBinary?.sha256,
			cachedResolved.stat,
		);
		if (verifiedStat) {
			cachedResolved.stat = verifiedStat;
			return cachedResolved.path;
		}
	} else if (isRegularExecutable(cachedResolved.path)) {
		return cachedResolved.path;
	}
	cachedResolved = undefined;
	cachedAvailable = null;
	return undefined;
}

function matchingEmbeddedV8Eval(platformTag) {
	if (
		!embeddedAddon?.v8EvalBinary ||
		!hasMatchingEmbeddedAddon({ isCompiledBinary: true, platformTag, packageVersion: packageJson.version })
	) {
		return null;
	}
	return embeddedAddon.v8EvalBinary;
}

function findDiskExecutable(ctx, stage) {
	const candidates = buildDiskCandidates(ctx.platformTag, ctx.filename);
	const shouldStage = shouldStageNodeModulesAddon({
		platform: process.platform,
		isCompiledBinary: false,
		nativeDir: import.meta.dir,
	});
	for (const candidate of candidates) {
		if (!isRegularExecutable(candidate)) continue;
		if (!stage) {
			cachedAvailable = true;
			if (!shouldStage) cachedResolved = { path: candidate, stat: null };
			return candidate;
		}
		try {
			const resolved = shouldStage
				? (stageFileToVersionedDir(candidate, ctx.versionedDir, ctx.filename) ?? candidate)
				: candidate;
			if (resolved !== candidate && !isRegularExecutable(resolved)) continue;
			cachedResolved = { path: resolved, stat: null };
			cachedAvailable = true;
			return resolved;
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
	if (cachedAvailable !== null) return cachedAvailable;
	cachedIsMusl ??= isLinuxMusl();
	if (cachedIsMusl) {
		cacheUnavailable();
		return false;
	}
	const ctx = getV8EvalContext();
	if (ctx.isCompiledBinary) {
		if (!matchingEmbeddedV8Eval(ctx.platformTag)) {
			cacheUnavailable();
			return false;
		}
		cachedAvailable = true;
		return true;
	}
	return findDiskExecutable(ctx, false) !== null;
}

/**
 * Resolve the `omp_v8_eval` sandbox subprocess binary for the current platform.
 * Checks embedded compiled-binary payloads, the platform leaf package / `native/`
 * directory, and local Cargo target outputs.
 * @returns {string | null}
 */
export function resolveV8EvalBinary() {
	const cached = getCachedResolvedPath();
	if (cached !== undefined) return cached;

	cachedIsMusl ??= isLinuxMusl();
	if (cachedIsMusl) return cacheUnavailable();

	const ctx = getV8EvalContext();
	if (ctx.isCompiledBinary) {
		const embedded = matchingEmbeddedV8Eval(ctx.platformTag);
		if (!embedded) {
			// Compiled binaries must never fall through to unhashed disk paths when the
			// matching embedded companion payload is absent.
			return cacheUnavailable();
		}
		// Fail closed when a matching embedded companion is present so compiled
		// binaries never silently substitute a stale on-disk executable.
		try {
			extractEmbeddedAddon({ file: embedded, targetDir: ctx.versionedDir });
			const extracted = embeddedAddonPath(ctx.versionedDir, embedded);
			const verifiedStat = isStrictExtractedExecutable(extracted, embedded.sha256, null);
			if (verifiedStat) {
				cachedResolved = { path: extracted, stat: verifiedStat };
				cachedAvailable = true;
				return extracted;
			}
		} catch {
			// Extraction failure fails closed below.
		}
		return cacheUnavailable();
	}

	return findDiskExecutable(ctx, true);
}
