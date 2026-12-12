/**
 * Downloads omp's WebKit engine, ABKit, from Stencil's build service (product `abkit`, its newest
 * {@link ABKIT_CHANNEL} build) into an engine directory, normally `~/.o2/lib/abkit`: when it holds no engine, and to
 * update an older one, checked once per process. An engine another app manages (Tern) or a local build is left as is.
 *
 * The archive is checked against the answer's size and SHA-256 while it streams, unpacked beside the engine directory,
 * and must hold the engine as `abkit/` with its host executable. Its version is recorded in {@link ENGINE_VERSION_FILE}
 * and it is kept as `<engine dir>-versions/<version>`; the engine directory is a link (a junction on Windows) to the
 * version in use, replaced by rename. A host runs from its version's real path, so an update never waits for running
 * hosts; a version nothing runs from is deleted at a later check. An OS lock makes concurrent omp processes install once.
 *
 * @example
 * // ~/.o2/lib/abkit -> ~/.o2/lib/abkit-versions/0.1.2
 * await installWebKitEngine(path.join(os.homedir(), ".o2/lib/abkit"));
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { executeShell } from "@oh-my-pi/pi-natives";
import {
	compareVersions,
	errorMessage,
	getWebKitHostPath,
	isEnoent,
	logger,
	parseFlag,
	tryAcquireFileLock,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import { extractArchive } from "@oh-my-pi/pi-utils/ar";
import { BROWSER_ARCHIVE_LIMITS } from "@oh-my-pi/pi-utils/browsers";
import { STENCIL_RELEASE_KEYS } from "../../../cli/build-manifest";
import {
	BUILD_DOWNLOAD_TIMEOUT_MS,
	type BuildAnswer,
	type BuildProduct,
	currentBuildHost,
	downloadBuildFile,
	type Fetch,
	fetchBuild,
	isBuildVersion,
	type UpdateChannel,
} from "../../../cli/build-service";
import { managedInstallName } from "../../../cli/managed-install";
import { withDownload } from "../../../downloads/activity";
import { hostExecutableAt, hostExecutableName, type ResolveWebKitKindOptions } from "./kind";

/** The ABKit channel omp follows (each `v<version>` tag of stencil-hq/abkit publishes one build). */
const ABKIT_CHANNEL: UpdateChannel = "stable";

/** How long the update check of an installed engine waits for the build service before the open runs that engine. */
const UPDATE_CHECK_TIMEOUT_MS = 5_000;

/** The file in an engine directory naming its version: the release omp installed, or `dev` for a local build. */
export const ENGINE_VERSION_FILE = "VERSION";

/**
 * ABKit's builds: `abkit-<version>-darwin-arm64.tar.gz`, `abkit-<version>-windows-x64.zip`, each holding the engine as
 * `abkit/`. Only builds whose manifest ABKit's release workflow signed with the Stencil release key are installed.
 */
export const ABKIT_BUILD: BuildProduct = {
	id: "abkit",
	fileName: (host, version) => `abkit-${version}-${host.asset}.${host.windows ? "zip" : "tar.gz"}`,
	trustedKeys: STENCIL_RELEASE_KEYS,
};

/** The engine directory inside an unpacked ABKit archive. */
const ARCHIVE_ROOT = "abkit";

export interface InstallWebKitEngineOptions {
	fetchImpl?: Fetch;
}

/** A default engine directory omp should install ABKit into ({@link webKitEngineToInstall}). */
export interface WebKitEngineInstall {
	engineDir: string;
	/** Whether an engine is there already: replaced only when a newer build is out, still run when that fails. */
	installed: boolean;
}

/**
 * The default engine directory when omp should install or update ABKit there, or null: only while the backend is on,
 * no other location is configured (`PI_BROWSER_WEBKIT_PATH`, `browser.webkitPath`), and it holds no host executable or
 * an unmanaged release (or versionless engine). Asks the build service nothing; throws when the version file is unreadable.
 */
export async function webKitEngineToInstall(
	options?: ResolveWebKitKindOptions | null,
	env: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<WebKitEngineInstall | null> {
	if (!parseFlag(env.PI_BROWSER_WEBKIT, options?.settingEnabled ?? true)) return null;
	if (env.PI_BROWSER_WEBKIT_PATH?.trim() || options?.settingPath?.trim()) return null;
	const engineDir = path.dirname(getWebKitHostPath(platform));
	if (hostExecutableAt(engineDir, platform) === null) return { engineDir, installed: false };
	if (isLocalBuild(await engineVersion(engineDir))) return null;
	if ((await managedInstallName(engineDir)) !== undefined) return null;
	return { engineDir, installed: true };
}

/** `read`'s result, or undefined when what it reads does not exist. */
async function unlessMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** The version the engine in `engineDir` names, or undefined when it names none (installed before omp recorded one). */
async function engineVersion(engineDir: string): Promise<string | undefined> {
	return (await unlessMissing(() => fs.readFile(path.join(engineDir, ENGINE_VERSION_FILE), "utf8")))?.trim();
}

/** Whether an engine's version is not a release, such as a local build's `dev`: omp never replaces it. */
function isLocalBuild(version: string | undefined): boolean {
	return version !== undefined && !isBuildVersion(version);
}

/** Process ids whose command lines begin with a path inside `engineDir`: hosts and their helpers (via `pgrep`). */
async function processesRunningFrom(engineDir: string): Promise<string[]> {
	const pattern = `^"?${engineDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\\\/]`.replaceAll("'", "'\\''");
	let output = "";
	const result = await executeShell(
		{ command: `pgrep -f${process.platform === "win32" ? "i" : ""} '${pattern}'`, timeoutMs: 10_000 },
		(error, chunk) => {
			if (!error) output += chunk;
		},
	);
	if (result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1)) {
		throw new Error(`could not list the processes running from ${engineDir}`);
	}
	return output.split(/\s+/).filter(pid => pid !== "");
}

const installs = new Map<string, Promise<string>>();

/** Engine directories this process brought up to date: later calls ask the build service nothing. */
const current = new Set<string>();

/**
 * Bring `engineDir` to ABKit's newest {@link ABKIT_CHANNEL} build and resolve to its host executable, keeping a
 * current or newer one, a local build, or an engine another app manages. Checked once per process; concurrent calls
 * share the check. Checking an installed engine waits {@link UPDATE_CHECK_TIMEOUT_MS} for the build service (keeping
 * the engine when it does not answer) and is skipped while another process installs: an open never waits on another
 * omp's download.
 *
 * Throws when no engine is installed and no build is available, an outdated plain engine folder is in use (its hosts
 * find helpers through that path), the download fails or mismatches, or the archive holds no `abkit/` host. Nothing is
 * left beside `engineDir` then, and the engine already there stays.
 */
export function installWebKitEngine(engineDir: string, options: InstallWebKitEngineOptions = {}): Promise<string> {
	if (current.has(engineDir)) {
		const host = hostExecutableAt(engineDir, process.platform);
		if (host !== null) return Promise.resolve(host);
		current.delete(engineDir);
	}
	let pending = installs.get(engineDir);
	if (!pending) {
		pending = install(engineDir, options)
			.then(host => {
				current.add(engineDir);
				return host;
			})
			.finally(() => installs.delete(engineDir));
		installs.set(engineDir, pending);
	}
	return pending;
}

async function install(engineDir: string, options: InstallWebKitEngineOptions): Promise<string> {
	await fs.mkdir(path.dirname(engineDir), { recursive: true });
	const lockPath = `${engineDir}.install`;
	const installed = hostExecutableAt(engineDir, process.platform);
	if (installed === null) {
		return withFileLock(lockPath, () => installLocked(engineDir, options), {
			retries: Math.ceil(BUILD_DOWNLOAD_TIMEOUT_MS / 100) + 1,
			retryDelayMs: 100,
		});
	}
	// Another omp is installing or updating it, which can take a whole download: the engine there runs now.
	const lock = tryAcquireFileLock(lockPath);
	if (lock === null) return installed;
	try {
		return await installLocked(engineDir, options);
	} finally {
		lock.release();
	}
}

/** {@link install}'s work, under the install lock. */
async function installLocked(engineDir: string, options: InstallWebKitEngineOptions): Promise<string> {
	const versionsDir = `${engineDir}-versions`;
	// An app may have taken it over while this one waited for the lock: that app updates it.
	const installed = hostExecutableAt(engineDir, process.platform);
	if (installed !== null && (await managedInstallName(engineDir)) !== undefined) return installed;
	const version = installed === null ? undefined : await engineVersion(engineDir);
	if (installed !== null && isLocalBuild(version)) return installed;

	let build: BuildAnswer;
	try {
		build = await fetchBuild(
			{ channel: ABKIT_CHANNEL },
			{
				product: ABKIT_BUILD,
				host: await currentBuildHost(),
				fetchImpl: options.fetchImpl,
				timeoutMs: installed === null ? undefined : UPDATE_CHECK_TIMEOUT_MS,
			},
		);
	} catch (error) {
		if (installed === null) throw error;
		// Offline, or the newest build's manifest does not verify: no trusted newer build is known, so the installed one
		// is current enough. Nothing unverified was downloaded.
		logger.debug("Could not check for a newer WebKit engine; running the installed one", {
			engineDir,
			error: errorMessage(error),
		});
		return installed;
	}
	const linkedTo = await linkTarget(engineDir);
	if (installed !== null) {
		// Current, or newer: another omp may have updated it while this one waited for the lock.
		if (version !== undefined && compareVersions(version, build.version) >= 0) {
			if (linkedTo !== undefined) await sweepVersions(versionsDir, linkedTo);
			return installed;
		}
		if (linkedTo === undefined) {
			const running = await processesRunningFrom(engineDir);
			if (running.length > 0) {
				throw new Error(`${engineDir} is in use (process ${running.join(", ")}); it is updated once idle`);
			}
		}
	}
	const target = path.join(versionsDir, build.version);
	if (hostExecutableAt(target, process.platform) === null) {
		logger.warn(installed === null ? "Downloading omp's WebKit engine" : "Updating omp's WebKit engine", {
			version: build.version,
			file: build.file.name,
			engineDir,
		});
		await download(build, target, options);
	}
	await pointLink(engineDir, target);
	await sweepVersions(versionsDir, target);
	return path.join(engineDir, hostExecutableName(process.platform));
}

/** Download `build`, check it, and unpack it as version folder `target` (replacing a partial one); nothing left on failure. */
async function download(build: BuildAnswer, target: string, options: InstallWebKitEngineOptions): Promise<void> {
	const versionsDir = path.dirname(target);
	await fs.mkdir(versionsDir, { recursive: true });
	const nonce = `${process.pid}-${crypto.randomUUID()}`;
	const archivePath = path.join(versionsDir, `.${nonce}-${build.file.name}`);
	const stagingPath = path.join(versionsDir, `.${nonce}`);
	const partialPath = path.join(versionsDir, `.${nonce}-gone`);
	try {
		await withDownload(`ABKit ${build.version}`, async tracker => {
			await downloadBuildFile({
				url: build.download,
				targetPath: archivePath,
				size: build.file.size,
				sha256: build.file.sha256,
				fetchImpl: options.fetchImpl,
				onProgress: loaded => tracker.update({ loaded, total: build.file.size }),
			});
			tracker.update({ detail: "extracting" });
			await extractArchive(archivePath, stagingPath, { limits: BROWSER_ARCHIVE_LIMITS });
		});
		const unpacked = path.join(stagingPath, ARCHIVE_ROOT);
		if (hostExecutableAt(unpacked, process.platform) === null) {
			throw new Error(
				`${build.file.name} holds no ${ARCHIVE_ROOT}/${hostExecutableName(process.platform)} executable`,
			);
		}
		await Bun.write(path.join(unpacked, ENGINE_VERSION_FILE), `${build.version}\n`);
		// A partial folder there has no host, so nothing runs from it.
		await unlessMissing(() => fs.rename(target, partialPath));
		await fs.rename(unpacked, target);
	} finally {
		await Promise.all(
			[archivePath, stagingPath, partialPath].map(leftover =>
				fs.rm(leftover, { recursive: true, force: true }).catch(() => {}),
			),
		);
	}
}

/** Where the link `engineDir` points, absolute; undefined when it is no link (a plain folder) or absent. */
async function linkTarget(engineDir: string): Promise<string | undefined> {
	return await unlessMissing(async () => {
		if (!(await fs.lstat(engineDir)).isSymbolicLink()) return undefined;
		return path.resolve(path.dirname(engineDir), await fs.readlink(engineDir));
	});
}

/**
 * Point the link `engineDir` at version folder `target`: a new link renamed over the old one, so a reader finds one
 * engine or the other. A Windows junction cannot be renamed over another: the old one is removed first (restored on
 * failure). A plain folder there is moved aside and deleted once the link is in (restored on failure).
 */
async function pointLink(engineDir: string, target: string): Promise<void> {
	const parent = path.dirname(engineDir);
	const base = path.basename(engineDir);
	const nonce = `${process.pid}-${crypto.randomUUID()}`;
	const staged = path.join(parent, `.${base}-${nonce}-link`);
	const retired = path.join(parent, `.${base}-${nonce}-retired`);
	const windows = process.platform === "win32";
	await fs.symlink(target, staged, windows ? "junction" : "dir");
	let moved = false;
	let removedJunction: string | undefined;
	try {
		const existing = await unlessMissing(() => fs.lstat(engineDir));
		if (existing?.isSymbolicLink()) {
			if (windows) {
				const old = await fs.readlink(engineDir);
				await fs.rmdir(engineDir);
				removedJunction = old;
			}
		} else if (existing !== undefined) {
			await fs.rename(engineDir, retired);
			moved = true;
		}
		await fs.rename(staged, engineDir);
	} catch (error) {
		await fs.rm(staged, { force: true }).catch(() => {});
		if (moved) await fs.rename(retired, engineDir).catch(() => {});
		if (removedJunction !== undefined) await fs.symlink(removedJunction, engineDir, "junction").catch(() => {});
		throw error;
	}
	if (moved) await fs.rm(retired, { recursive: true, force: true }).catch(() => {});
}

/**
 * Delete the version folders in `versionsDir` other than `keep` that nothing runs from, each renamed first so it goes
 * whole or not at all. A folder it cannot judge or delete stays for a later check.
 */
async function sweepVersions(versionsDir: string, keep: string): Promise<void> {
	for (const name of (await unlessMissing(() => fs.readdir(versionsDir))) ?? []) {
		const folder = path.join(versionsDir, name);
		if (folder === keep) continue;
		try {
			// Leftovers of an install that died midway hold no host anything runs from.
			if (!name.startsWith(".") && (await processesRunningFrom(folder)).length > 0) continue;
			const gone = name.startsWith(".") ? folder : path.join(versionsDir, `.${name}-${crypto.randomUUID()}-gone`);
			if (gone !== folder) await fs.rename(folder, gone);
			await fs.rm(gone, { recursive: true, force: true });
		} catch (error) {
			logger.debug("Could not delete an old WebKit engine version", { folder, error: String(error) });
		}
	}
}
