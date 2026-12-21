import * as os from "node:os";
import * as path from "node:path";

const WINDOWS_DRIVE_PATH = /^([A-Za-z]):[\\/](.*)$/;

/** Maps an absolute Windows drive path to the drive's default WSL mount. */
export function windowsPathToWslMount(filePath: string): string | undefined {
	const normalized = path.win32.normalize(filePath.trim());
	const match = WINDOWS_DRIVE_PATH.exec(normalized);
	if (!match) return undefined;
	const [, drive, rest] = match;
	const segments = rest.split("\\").filter(Boolean);
	return path.posix.join("/mnt", drive!.toLowerCase(), ...segments);
}

const WINDOWS_DRIVE_EXTENDED_PREFIX = /^\\\\[?]\\([A-Za-z]:[\\/].*)$/;
const WINDOWS_UNC_EXTENDED_PREFIX = /^\\\\[?]\\UNC[\\/]([^\\/]+)[\\/](.+)$/i;
const WINDOWS_DRIVE_EXTENDED_FORWARD_PREFIX = /^\/\/[?]\/([A-Za-z]:\/.*)$/;
const WINDOWS_UNC_EXTENDED_FORWARD_PREFIX = /^\/\/[?]\/UNC\/([^/]+)\/(.+)$/i;
const WINDOWS_DRIVE_NT_PREFIX = /^\\\\[?][?]\\([A-Za-z]:[\\/].*)$/;
const WINDOWS_UNC_NT_PREFIX = /^\\\\[?][?]\\UNC[\\/]([^\\/]+)[\\/](.+)$/i;

/** Removes Win32 extended-length prefixes before passing paths to Bun APIs. */
export function stripWindowsExtendedLengthPathPrefix(
	filePath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform !== "win32") return filePath;

	const uncMatch = WINDOWS_UNC_EXTENDED_PREFIX.exec(filePath) ?? WINDOWS_UNC_NT_PREFIX.exec(filePath);
	if (uncMatch) return `\\\\${uncMatch[1]}\\${uncMatch[2]}`;

	const driveMatch = WINDOWS_DRIVE_EXTENDED_PREFIX.exec(filePath) ?? WINDOWS_DRIVE_NT_PREFIX.exec(filePath);
	if (driveMatch) return driveMatch[1];

	const forwardUncMatch = WINDOWS_UNC_EXTENDED_FORWARD_PREFIX.exec(filePath);
	if (forwardUncMatch) return `//${forwardUncMatch[1]}/${forwardUncMatch[2]}`;

	const forwardDriveMatch = WINDOWS_DRIVE_EXTENDED_FORWARD_PREFIX.exec(filePath);
	if (forwardDriveMatch) return forwardDriveMatch[1];

	return filePath;
}

/**
 * Test whether a path is fully qualified and drive-independent.
 * On Windows, requires a drive letter with separator (e.g. `C:\`) or UNC (`\\server\share` or `//server/share`).
 * On POSIX, requires an absolute path.
 */
export function isFullyQualifiedPath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
	const p = platform === "win32" ? path.win32 : path.posix;
	if (!p.isAbsolute(filePath)) return false;
	if (platform === "win32") {
		return /^[a-zA-Z]:[/\\]/.test(filePath) || /^[\\/]{2}[^\\/]/.test(filePath);
	}
	return true;
}

/**
 * Compare paths already normalized for comparison.
 *
 * Returns the relative path (an empty string when the paths are equal), or
 * `null` when the candidate is outside the root. Callers classifying one
 * candidate against several static roots can normalize each side once and
 * reuse the public helpers' containment semantics without repeating realpath
 * work.
 *
 * The comparison itself is lexical: it never resolves symlinks. Callers that
 * want a purely lexical check may pass `path.resolve()`d paths instead, as long
 * as both sides are prepared the same way.
 */
export function relativePathWithinNormalizedRoot(normalizedRoot: string, normalizedCandidate: string): string | null {
	const relative = path.relative(normalizedRoot, normalizedCandidate);
	// `..name` is a child; only a `..` segment leaves the root.
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
	return relative;
}

/** Expands a leading `~` (`~`, `~/…`, `~\…`, `~name`) to `home`, the user's home directory by default. */
export function expandTilde(filePath: string, home?: string): string {
	const h = home ?? os.homedir();
	if (filePath === "~") return h;
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return h + filePath.slice(1);
	}
	if (filePath.startsWith("~")) {
		return path.join(h, filePath.slice(1));
	}
	return filePath;
}
