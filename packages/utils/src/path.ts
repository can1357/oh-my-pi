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

/** Expands a leading `~` (`~`, `~/…`, `~\…`, `~user/…`) to a home directory, without spawning a shell.
 *
 * - `~`, `~/…`, `~\…` resolve under `home`, the current user's home directory.
 * - `~user/…` (forward slash, every platform) resolves under that user's home,
 *   derived as a sibling of the current home (`dirname(home)/user/…`), so
 *   standard layouts work without a user-database lookup. A bare `~name` with
 *   no trailing path stays literal: it is usually a filename (`~foo.txt`).
 * - Anything else (absolute, relative, empty) passes through unchanged.
 */
export function expandTilde(filePath: string, home?: string): string {
	const h = home ?? os.homedir();
	if (filePath === "~") return h;
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return h + filePath.slice(1);
	}
	const userMatch = /^~([^/]+)\/(.*)$/.exec(filePath);
	if (userMatch) {
		return path.join(path.dirname(h), userMatch[1]!, userMatch[2]!);
	}
	return filePath;
}

export interface ExpandTildeSlashOptions {
	/** Also expand a lone `~` to home. Default false: only `~/` is expanded. */
	bare?: boolean;
}

/** Strict subset of {@link expandTilde} for inputs where a bare `~name` must
 * stay literal (shell arguments, config file references, move destinations,
 * interpreter paths, completion prefixes): expands `~/…`, a lone `~` when
 * `bare` is set, and `~user/…` (same sibling-home rule as {@link expandTilde}).
 * Backslashes stay literal: a `~\…` prefix never counts as a username.
 * Results are normalized via `path.join`.
 */
export function expandTildeSlash(
	filePath: string,
	home: string = os.homedir(),
	options: ExpandTildeSlashOptions = {},
): string {
	if (filePath === "~") return options.bare ? home : filePath;
	if (filePath.startsWith("~/")) return path.join(home, filePath.slice(2));
	const userMatch = /^~([^/\\]+)([/].*)$/.exec(filePath);
	if (userMatch) {
		return path.join(path.dirname(home), userMatch[1]!, userMatch[2]!);
	}
	return filePath;
}
