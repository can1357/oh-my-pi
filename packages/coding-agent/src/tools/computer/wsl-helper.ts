import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

import { VERSION } from "@oh-my-pi/pi-utils";
import { isWsl } from "@oh-my-pi/pi-utils/env";

const DESKTOP_HELPER_ASSET = "omp-desktop-helper-win32-x64.exe";
const DESKTOP_HELPER_URL = `https://github.com/can1357/oh-my-pi/releases/download/v${VERSION}/${DESKTOP_HELPER_ASSET}`;
const DESKTOP_HELPER_CHECKSUMS_URL = `https://github.com/can1357/oh-my-pi/releases/download/v${VERSION}/SHA256SUMS.txt`;

const desktopHelperChecksums = new Map<string, Promise<string>>();

/** Fetches and caches the expected helper checksum from an explicit checksums file. */
async function fetchDesktopHelperChecksum(
	checksumsUrl: string,
	helperUrl: string,
	asset = DESKTOP_HELPER_ASSET,
): Promise<string> {
	const key = `${checksumsUrl}\0${asset}`;
	const pending =
		desktopHelperChecksums.get(key) ??
		(async () => {
			let checksums: string;
			try {
				const response = await fetch(checksumsUrl);
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				checksums = await response.text();
			} catch (error) {
				throw new WindowsUnavailable(
					`The Windows desktop helper checksum could not be fetched from ${checksumsUrl} (${error instanceof Error ? error.message : String(error)}). The helper is downloaded from ${helperUrl}.`,
				);
			}
			for (const line of checksums.split(/\r?\n/)) {
				const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
				if (match && path.posix.basename(match[2]!.trim()) === asset) return match[1]!.toLowerCase();
			}
			throw new WindowsUnavailable(
				`The Windows desktop helper ${asset} is not listed in ${checksumsUrl}. The helper is downloaded from ${helperUrl}.`,
			);
		})();
	desktopHelperChecksums.set(key, pending);
	try {
		return await pending;
	} catch (error) {
		if (desktopHelperChecksums.get(key) === pending) desktopHelperChecksums.delete(key);
		throw error;
	}
}

/** How long a Windows interop probe may take before it is killed. */
const WINDOWS_PROBE_TIMEOUT_MS = 500;

/** Raised when the Windows side of WSL is unavailable, so no desktop helper can run. */
export class WindowsUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WindowsUnavailable";
	}
}

const BINFMT_INTEROP_FILES = [
	"/proc/sys/fs/binfmt_misc/WSLInterop",
	"/proc/sys/fs/binfmt_misc/WSLInterop-late",
] as const;

function wslInteropEnabled(): boolean {
	for (const file of BINFMT_INTEROP_FILES) {
		try {
			if (/enabled/.test(fs.readFileSync(file, "utf8"))) return true;
		} catch {
			// Not registered in this distribution; try the next one.
		}
	}
	return false;
}

function unescapeMountField(value: string): string {
	return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/**
 * Parses drvfs drive mounts from `/proc/mounts` text. Each drvfs mount option carries
 * `aname=drvfs;path=<drive>:\\;…`, so the drive's mount point comes from the entry itself
 * rather than an assumed `/mnt/<letter>`.
 */
export function parseWslDriveMounts(mounts: string): Map<string, string> {
	const drives = new Map<string, string>();
	for (const line of mounts.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 4) continue;
		const options = fields[3]!;
		const marker = ["aname=drvfs;path=", "aname=drvfs/path="].find(candidate => options.includes(candidate));
		if (!marker) continue;
		const rest = options.slice(options.indexOf(marker) + marker.length);
		const end = rest.search(/[;,]/);
		const drivePath = unescapeMountField(end < 0 ? rest : rest.slice(0, end));
		const driveRoot = /^([A-Za-z]):[\\/]?$/.exec(drivePath);
		if (!driveRoot) continue;
		const drive = driveRoot[1]!;
		const mountPoint = unescapeMountField(fields[1]!);
		const existing = drives.get(drive.toUpperCase());
		if (!existing || mountPoint.length < existing.length) {
			drives.set(drive.toUpperCase(), mountPoint);
		}
	}
	return drives;
}

let driveMounts: Map<string, string> | undefined;

function wslDriveMounts(): Map<string, string> {
	if (!driveMounts) {
		try {
			driveMounts = parseWslDriveMounts(fs.readFileSync("/proc/mounts", "utf8"));
		} catch {
			driveMounts = new Map();
		}
	}
	return driveMounts;
}

/**
 * Translates a Windows drive path to the Linux path WSL exposes it at, using the live
 * drvfs mount points. An already-Linux path is returned unchanged; an unmapped drive
 * returns `undefined` rather than guessing a mount.
 */
export function windowsPathToWslPath(
	windowsPath: string,
	mounts: ReadonlyMap<string, string> = wslDriveMounts(),
): string | undefined {
	const trimmed = windowsPath.trim();
	if (!trimmed) return undefined;
	const withoutExtendedPrefix = trimmed.replace(/^\\\\[?.]\\(?=[A-Za-z]:[\\/])/, "").replace(/^\/\/[?]\//, "");
	if (withoutExtendedPrefix.startsWith("\\\\") || withoutExtendedPrefix.startsWith("//")) return undefined;
	if (path.posix.isAbsolute(withoutExtendedPrefix)) return path.posix.normalize(withoutExtendedPrefix);
	const match = /^([A-Za-z]):[\\/]?(.*)$/.exec(withoutExtendedPrefix);
	if (!match) return undefined;
	const mount = mounts.get(match[1]!.toUpperCase());
	if (!mount) return undefined;
	const segments = match[2]!.split(/[\\/]+/).filter(Boolean);
	return path.posix.join(mount, ...segments);
}

/** A path usable both by the Windows helper and by this Linux process (for file access). */
function joinHostPath(base: string, ...segments: string[]): string {
	return base.startsWith("%") ||
		/^[A-Za-z]:[\\/]/.test(base) ||
		base.startsWith("\\\\") ||
		/^\/\/[A-Za-z]\//.test(base)
		? path.win32.join(base, ...segments)
		: path.posix.join(base, ...segments);
}

async function probeLocalAppData(): Promise<string | undefined> {
	let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
	try {
		proc = Bun.spawn(["cmd.exe", "/d", "/c", "echo", "%LOCALAPPDATA%"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
	} catch {
		return undefined;
	}
	let timedOut = false;
	const expired = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => {
		timedOut = true;
		expired.resolve(undefined);
		try {
			proc.kill("SIGKILL");
		} catch {
			// Already gone.
		}
	}, WINDOWS_PROBE_TIMEOUT_MS);
	try {
		const output = new Response(proc.stdout).text();
		const exitCode = await Promise.race([proc.exited, expired.promise]);
		const text = await Promise.race([output, expired.promise.then(() => "")]);
		if (timedOut || exitCode !== 0) return undefined;
		const value = text.trim();
		return value && !value.includes("%LOCALAPPDATA%") ? value : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

let probedLocalAppData: Promise<string | undefined> | undefined;

/** Cached `%LOCALAPPDATA%`: an env override first, then the bounded interop probe. */
export function resolveLocalAppData(): Promise<string | undefined> {
	const configured = process.env.OMP_WSL_LOCALAPPDATA ?? process.env.LOCALAPPDATA;
	if (configured) return Promise.resolve(configured);
	probedLocalAppData ??= probeLocalAppData();
	return probedLocalAppData;
}

function expectedHelperPath(localAppData: string | undefined): string {
	const base = localAppData ?? "%LOCALAPPDATA%";
	return joinHostPath(base, "omp", "desktop-helper", VERSION, "omp-desktop-helper.exe");
}

function unavailable(hostPath: string, reason: string): WindowsUnavailable {
	return new WindowsUnavailable(
		`The Windows desktop helper is unavailable (${reason}). Expected it at ${hostPath} from ${DESKTOP_HELPER_URL}. ` +
			"Set OMP_WSL_DESKTOP_HELPER to an existing helper executable, or OMP_WSL_LOCALAPPDATA to the Windows LocalAppData directory.",
	);
}

async function sha256File(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

async function downloadHelper(destination: string, sha256: string, url: string): Promise<void> {
	const response = await fetch(url);
	if (!response.ok || !response.body) {
		throw new Error(`download failed with HTTP ${response.status}`);
	}
	await fsp.mkdir(path.dirname(destination), { recursive: true });
	const temporary = `${destination}.tmp`;
	const hash = createHash("sha256");
	const handle = await fsp.open(temporary, "w");
	try {
		const reader = response.body.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			hash.update(value);
			await handle.write(value);
		}
	} catch (error) {
		await handle.close().catch(() => undefined);
		await fsp.rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
	await handle.close();
	const digest = hash.digest("hex");
	if (digest !== sha256) {
		await fsp.rm(temporary, { force: true });
		throw new Error(`SHA-256 mismatch: got ${digest}, expected ${sha256}`);
	}
	await fsp.rename(temporary, destination);
	await fsp.chmod(destination, 0o755).catch(() => undefined);
}

export interface DesktopHelperStageOptions {
	destination: string;
	url: string;
	checksumsUrl: string;
	asset?: string;
}

/** Stages and SHA-256-verifies a desktop helper from an explicit source. */
export async function stageDesktopHelper(options: DesktopHelperStageOptions): Promise<void> {
	const expected = await fetchDesktopHelperChecksum(options.checksumsUrl, options.url, options.asset);
	let current: string | undefined;
	try {
		current = await sha256File(options.destination);
	} catch {
		// Missing; download below.
	}
	if (current !== expected) await downloadHelper(options.destination, expected, options.url);
}

/**
 * Resolves the Windows desktop helper for this WSL session, downloading it into
 * `%LOCALAPPDATA%\\omp\\desktop-helper\\<version>` when it is missing or stale.
 */
export async function resolveWslHelper(): Promise<{ path: string; version: string }> {
	const configured = process.env.OMP_WSL_DESKTOP_HELPER;
	if (configured) {
		const candidate = windowsPathToWslPath(configured) ?? configured;
		try {
			if ((await fsp.stat(candidate)).isFile()) return { path: candidate, version: VERSION };
		} catch {
			// Fall through to the managed helper, whose error names the override.
		}
	}

	if (!isWsl(process.platform, process.env)) {
		throw unavailable(expectedHelperPath(undefined), "not running under WSL");
	}
	if (!wslInteropEnabled()) {
		throw unavailable(expectedHelperPath(undefined), "Windows interop is not enabled in this WSL distribution");
	}

	const localAppDataValue = await resolveLocalAppData();
	if (!localAppDataValue) {
		throw unavailable(
			expectedHelperPath(undefined),
			"LOCALAPPDATA could not be read from the environment or cmd.exe",
		);
	}
	const hostPath = expectedHelperPath(localAppDataValue);
	const linuxPath = windowsPathToWslPath(hostPath);
	if (!linuxPath) {
		throw unavailable(hostPath, `no drvfs mount maps the drive in ${hostPath}`);
	}

	try {
		await stageDesktopHelper({
			destination: linuxPath,
			url: DESKTOP_HELPER_URL,
			checksumsUrl: DESKTOP_HELPER_CHECKSUMS_URL,
		});
	} catch (error) {
		throw unavailable(hostPath, error instanceof Error ? error.message : String(error));
	}
	return { path: linuxPath, version: VERSION };
}
