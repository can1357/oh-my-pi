/** Managed Chrome-for-Testing installation with bounded downloads and atomic publication. */
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ArchiveLimits, extractArchive } from "./ar";
import { withFileLock } from "./file-lock";
import { isEnoent, pathExists } from "./fs-error";

const CHROME_FOR_TESTING_BASE_URL = "https://storage.googleapis.com/chrome-for-testing-public";
// Installation is outside browser/Eval operation deadlines, but a stalled CDN
// must still release the cached install promise and permit a later attempt.
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * Archive ceilings for managed browser downloads (Chrome for Testing, omp's
 * WebKit engine). The default archive limits (64 MiB per member / 256 MiB in
 * memory) guard against attacker-controlled archives, but these are trusted
 * first-party, digest-checked downloads whose engine binaries already exceed
 * both (Chrome's `chrome` ~269 MB, WebKit's library ~114 MB), so extraction
 * gets a ceiling sized for them.
 */
export const BROWSER_ARCHIVE_LIMITS: Partial<ArchiveLimits> = {
	maxMemberSize: 1024 * 1024 * 1024,
	maxInMemorySize: 1024 * 1024 * 1024,
};

/**
 * Name prefix of the partial archive `install()` keeps in the cache directory while a build downloads. It
 * survives an interrupted download so the next install resumes it; other `.browser-*` entries are scratch.
 */
export const PARTIAL_BROWSER_DOWNLOAD_PREFIX = ".browser-partial-";

/** Browser download platform identifiers. */
export enum BrowserPlatform {
	LINUX = "linux",
	LINUX_ARM = "linux_arm",
	MAC = "mac",
	MAC_ARM = "mac_arm",
	WIN32 = "win32",
	WIN64 = "win64",
}
type ChromeForTestingPlatform = Exclude<BrowserPlatform, BrowserPlatform.LINUX_ARM>;

function requireChromeForTestingPlatform(platform: BrowserPlatform): ChromeForTestingPlatform {
	if (platform === BrowserPlatform.LINUX_ARM)
		throw new Error("Chrome for Testing does not provide linux/arm64 builds");
	return platform;
}

/** Download progress reported while a browser archive is streamed to disk. */
export interface BrowserDownloadProgress {
	downloadedBytes: number;
	totalBytes: number;
}

/** Inputs used to locate an installed browser executable. */
export interface ComputeExecutablePathOptions {
	buildId: string;
	cacheDir: string;
	platform?: BrowserPlatform;
}

/** Inputs used to download and install a browser. */
export interface InstallOptions extends ComputeExecutablePathOptions {
	baseUrl?: string;
	downloadProgressCallback?: (progress: BrowserDownloadProgress) => void;
}

/** Metadata for a managed Chrome installation in Puppeteer's cache layout. */
export interface InstalledBrowser {
	buildId: string;
	platform: BrowserPlatform;
	path: string;
	executablePath: string;
}

/** Detect the current host's Puppeteer browser platform. */
export function detectBrowserPlatform(): BrowserPlatform | undefined {
	const platform = os.platform();
	const arch = os.arch();
	if (platform === "darwin") return arch === "arm64" ? BrowserPlatform.MAC_ARM : BrowserPlatform.MAC;
	if (platform === "linux") return arch === "arm64" ? BrowserPlatform.LINUX_ARM : BrowserPlatform.LINUX;
	if (platform === "win32") return arch === "ia32" ? BrowserPlatform.WIN32 : BrowserPlatform.WIN64;
	return undefined;
}

/** Return the Chrome-for-Testing archive URL for a browser build. */
export function getDownloadUrl(platform: BrowserPlatform, buildId: string, baseUrl = CHROME_FOR_TESTING_BASE_URL): URL {
	const archivePlatform = chromeArchivePlatform(platform);
	const root = baseUrl.replace(/\/$/, "");
	return new URL(`${root}/${buildId}/${archivePlatform}/chrome-${archivePlatform}.zip`);
}

/** Compute the executable path in Puppeteer's cache layout. */
export function computeExecutablePath(options: ComputeExecutablePathOptions): string {
	const detectedPlatform = options.platform ?? detectBrowserPlatform();
	if (!detectedPlatform) throw new Error("Cannot determine a browser platform for this host");
	const platform = requireChromeForTestingPlatform(detectedPlatform);
	const installDir = installationDir(options.cacheDir, platform, options.buildId);
	switch (platform) {
		case BrowserPlatform.LINUX:
			return path.join(installDir, "chrome-linux64", "chrome");
		case BrowserPlatform.MAC:
			return path.join(
				installDir,
				"chrome-mac-x64",
				"Google Chrome for Testing.app",
				"Contents",
				"MacOS",
				"Google Chrome for Testing",
			);
		case BrowserPlatform.MAC_ARM:
			return path.join(
				installDir,
				"chrome-mac-arm64",
				"Google Chrome for Testing.app",
				"Contents",
				"MacOS",
				"Google Chrome for Testing",
			);
		case BrowserPlatform.WIN32:
			return path.join(installDir, "chrome-win32", "chrome.exe");
		case BrowserPlatform.WIN64:
			return path.join(installDir, "chrome-win64", "chrome.exe");
	}
}

/** Download and unpack Chrome into Puppeteer's existing cache layout. */
export async function install(options: InstallOptions): Promise<InstalledBrowser> {
	const platform = options.platform ?? detectBrowserPlatform();
	if (!platform) throw new Error("Cannot determine a browser platform for this host");
	const executablePath = computeExecutablePath({ ...options, platform });
	const installPath = installationDir(options.cacheDir, platform, options.buildId);
	if (await pathExists(executablePath)) {
		return { buildId: options.buildId, platform, path: installPath, executablePath };
	}

	await fsp.mkdir(path.dirname(installPath), { recursive: true });
	return withFileLock(
		`${installPath}.install`,
		async () => {
			// The in-process launch promise cannot serialize separate OMP sessions.
			// Recheck under the OS lock: never replace a winner's running Chrome.
			if (!(await pathExists(executablePath))) {
				// One partial archive per build, written only under this lock: an interrupted download
				// (timeout, or the process exiting) is resumed by the next install instead of restarted.
				const archivePath = path.join(
					options.cacheDir,
					`${PARTIAL_BROWSER_DOWNLOAD_PREFIX}${platform}-${options.buildId}.zip`,
				);
				const stagingPath = path.join(options.cacheDir, `.browser-${process.pid}-${crypto.randomUUID()}`);
				try {
					await downloadArchive(
						getDownloadUrl(platform, options.buildId, options.baseUrl),
						archivePath,
						options.downloadProgressCallback,
					);
					try {
						await extractArchive(archivePath, stagingPath, { limits: BROWSER_ARCHIVE_LIMITS });
						if (!(await pathExists(path.join(stagingPath, path.relative(installPath, executablePath))))) {
							throw new Error(`Browser archive did not contain its expected executable: ${executablePath}`);
						}
					} catch (err) {
						// A complete but unusable archive: download it afresh next time.
						await fsp.rm(archivePath, { force: true }).catch(() => {});
						throw err;
					}
					await fsp.rm(installPath, { recursive: true, force: true });
					await fsp.rename(stagingPath, installPath);
					await fsp.rm(archivePath, { force: true }).catch(() => {});
				} finally {
					await fsp.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
				}
			}
			return { buildId: options.buildId, platform, path: installPath, executablePath };
		},
		{ retries: Math.ceil(DOWNLOAD_TIMEOUT_MS / 100) + 1, retryDelayMs: 100 },
	);
}

function chromeArchivePlatform(platform: BrowserPlatform): string {
	switch (requireChromeForTestingPlatform(platform)) {
		case BrowserPlatform.LINUX:
			return "linux64";
		case BrowserPlatform.MAC:
			return "mac-x64";
		case BrowserPlatform.MAC_ARM:
			return "mac-arm64";
		case BrowserPlatform.WIN32:
			return "win32";
		case BrowserPlatform.WIN64:
			return "win64";
	}
}

function installationDir(cacheDir: string, platform: BrowserPlatform, buildId: string): string {
	return path.join(cacheDir, "chrome", `${platform}-${buildId}`);
}

async function downloadArchive(
	url: URL,
	destination: string,
	onProgress: ((progress: BrowserDownloadProgress) => void) | undefined,
): Promise<void> {
	let offset = 0;
	try {
		offset = (await fsp.stat(destination)).size;
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	const response = await fetch(url, {
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		headers: offset > 0 ? { Range: `bytes=${offset}-` } : undefined,
	});
	// The partial archive already holds every byte.
	if (offset > 0 && response.status === 416) return;
	if (!response.ok || !response.body) {
		throw new Error(`Browser download failed (${response.status} ${response.statusText}) from ${url}`);
	}
	// A server that ignores the range sends the whole archive: start over.
	const resumed = response.status === 206;
	if (resumed && response.headers.get("content-range")?.match(/^bytes (\d+)-/)?.[1] !== String(offset)) {
		await response.body.cancel();
		await fsp.rm(destination, { force: true });
		throw new Error(`Browser download resumed at the wrong offset from ${url}`);
	}
	if (!resumed) offset = 0;
	const contentLength = Number(response.headers.get("content-length") ?? 0);
	const totalBytes = contentLength > 0 ? offset + contentLength : 0;
	const file = await fsp.open(destination, resumed ? "a" : "w");
	let downloadedBytes = offset;
	try {
		const reader = response.body.getReader();
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			let offset = 0;
			while (offset < chunk.value.byteLength) {
				const write = await file.write(chunk.value, offset, chunk.value.byteLength - offset, null);
				if (write.bytesWritten === 0) throw new Error(`Browser download stalled while writing ${destination}`);
				offset += write.bytesWritten;
			}
			downloadedBytes += chunk.value.byteLength;
			onProgress?.({ downloadedBytes, totalBytes });
		}
	} finally {
		await file.close();
	}
}
