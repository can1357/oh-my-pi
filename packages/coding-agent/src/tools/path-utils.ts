import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import { extractUriScheme } from "../internal-urls/parse";
import { type LineRange } from "./line-ranges";
import { isReadableUrlPath } from "./details/read";
import {
	type DelimitedPathSplitMode,
	nextPathSeparator,
	splitTopLevelDelimitedPath,
	toPathList,
} from "../utils/render-utils";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import { glob } from "@oh-my-pi/pi-natives";
import { msysTmpAlias } from "@oh-my-pi/pi-natives/path";
import {
	expandTilde,
	hasFsCode,
	isEnoent,
	isEnotdir,
	isRecord,
	isWsl,
	prompt,
	resolveEquivalentPath,
	splitPathAndSel,
	stripWindowsExtendedLengthPathPrefix,
	windowsPathToWslMount,
} from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";
import rootSearchRefusedTemplate from "../prompts/tools/root-search-refused.md" with { type: "text" };
import { type InternalUrlFilesystem, joinUrlPath, UrlFsError } from "../internal-urls/url-filesystem";
import { ToolAbortError } from "./tool-errors";
import { ToolError } from "./tool-errors";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** POSIX absolute, Windows drive, or UNC (`\\server\share` / `//server/share`). */
export function isFilesystemSourcePath(value: string): boolean {
	return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
}
const NARROW_NO_BREAK_SPACE = "\u202F";

function normalizeUnicodeSpaces(str: string): string {
	return str.replace(UNICODE_SPACES, " ");
}

function tryMacOSScreenshotPath(filePath: string): string {
	return filePath.replace(/ (AM|PM)\./g, `${NARROW_NO_BREAK_SPACE}$1.`);
}

function tryNFDVariant(filePath: string): string {
	// macOS stores filenames in NFD (decomposed) form, try converting user input to NFD
	return filePath.normalize("NFD");
}

function tryCurlyQuoteVariant(filePath: string): string {
	// macOS uses U+2019 (right single quotation mark) in screenshot names like "Capture d'écran"
	// Users typically type U+0027 (straight apostrophe)
	return filePath.replace(/'/g, "\u2019");
}

function tryShellEscapedPath(filePath: string): string {
	if (!filePath.includes("\\") || !filePath.includes("/")) return filePath;
	return filePath.replace(/\\([ \t"'(){}[\]])/g, "$1");
}

function fileExistsSync(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.promises.access(filePath, fs.constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function normalizeAtPrefix(filePath: string): string {
	if (!filePath.startsWith("@")) return filePath;

	const withoutAt = filePath.slice(1);

	// We only treat a leading "@" as a shorthand for a small set of well-known
	// syntaxes. This avoids mangling literal paths like "@my-file.txt".
	if (
		withoutAt.startsWith("/") ||
		withoutAt === "~" ||
		withoutAt.startsWith("~/") ||
		// Windows absolute paths (drive letters / UNC / root-relative)
		path.win32.isAbsolute(withoutAt) ||
		// Internal URL shorthands
		InternalUrlRouter.instance().canHandle(withoutAt)
	) {
		return withoutAt;
	}

	return filePath;
}

/**
 * Whether opening `file` contacts another host: on Windows a UNC path (`\\host\share`, in either slash, behind a device
 * prefix or as a `file:` URL), which also offers that host the user's network credentials. A drive behind a device
 * prefix (`\\?\C:\`) is local.
 */
export function namesUncPath(file: string): boolean {
	if (process.platform !== "win32") return false;
	const url = /^file:/i.test(file) ? URL.parse(file) : null;
	if (url?.host) return true;
	return /^[\\/]{2,}(?![?.][\\/][a-z]:)[^\\/]|^[\\/]\?\?[\\/](?![a-z]:)/i.test(url?.pathname ?? expandPath(file));
}

/** A UNC path as `\\host\share\...`, whatever its spelling, by its text alone; `undefined` for any other path. */
export function canonicalUncPath(file: string): string | undefined {
	if (!namesUncPath(file)) return undefined;
	const url = /^file:/i.test(file) ? URL.parse(file) : null;
	let text = expandPath(file);
	if (url) {
		text = `//${url.host}${url.pathname}`;
		try {
			text = decodeURIComponent(text);
		} catch {
			// A stray percent sign stays as written.
		}
	}
	const names = text.split(/[\\/]+/).filter(Boolean);
	if (/^(?:\?\??|\.)$/.test(names[0] ?? "")) names.shift();
	if (names[0]?.toLowerCase() === "unc") names.shift();
	return path.win32.normalize(`\\\\${names.join("\\")}`);
}

/** The host a UNC path is on, lowercased; `undefined` for any other path. */
export function uncHost(file: string): string | undefined {
	return canonicalUncPath(file)?.split("\\")[2]?.toLowerCase();
}

/**
 * Whether merely looking `file` up on disk contacts a host that `cwd` is not on already. What runs before a call is
 * allowed (approval keys, previews, the tool guard) must not look such a path up: the host name alone can carry a
 * secret out, and a refusal would come too late.
 */
export function lookupContactsHost(file: string, cwd?: string): boolean {
	const host = uncHost(file);
	return host !== undefined && (cwd === undefined || uncHost(cwd) !== host);
}

/**
 * Whether what runs before a call is allowed must leave `file` alone on disk: the tool guard is on (`guardedCwd` is
 * the session's directory then, undefined otherwise) and the lookup would contact another host.
 */
export function lookupWaitsForGuard(file: string, guardedCwd: string | undefined): boolean {
	return guardedCwd !== undefined && lookupContactsHost(file, guardedCwd);
}

function stripFileUrl(filePath: string): string {
	if (!filePath.toLowerCase().startsWith("file://")) return filePath;

	try {
		return url.fileURLToPath(filePath);
	} catch {
		return filePath;
	}
}

export { expandTilde };

export function expandPath(filePath: string): string {
	// Untyped callers (browser helpers fed from eval code) can pass any value; name the contract
	// instead of failing on `filePath.startsWith is not a function`.
	if (typeof filePath !== "string") {
		throw new ToolError(`Expected a file path string; got ${filePath === null ? "null" : typeof filePath}.`);
	}
	// Some models intermittently prefix an otherwise-valid path with a stray
	// `:` (e.g. `:/abs/path`, `:../rel`, or the Windows forms `:C:\repo\file`
	// and `:.\src`). No real path starts with `:` and it never begins a
	// selector against an absolute/relative path, so strip it before
	// resolution — mirroring the `@`-prefix normalization above and the
	// implicit stripping `write` already tolerates (issues #5508, #5624). The
	// lookahead admits POSIX (`/`, `~`, `./`, `../`) and Windows (`\`, `.\`,
	// `..\`, drive-letter `C:`) path shapes.
	const deColoned = /^:(?=[/\\~]|\.\.?[/\\]|[A-Za-z]:)/.test(filePath) ? filePath.slice(1) : filePath;
	const normalized = stripWindowsExtendedLengthPathPrefix(
		stripFileUrl(normalizeUnicodeSpaces(normalizeAtPrefix(deColoned))),
	);
	return expandTilde(normalized);
}

function isAsciiDriveLetter(value: string): boolean {
	if (value.length !== 1) return false;
	const code = value.charCodeAt(0);
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function windowsDriveAliasPath(filePath: string): string | undefined {
	if (!filePath.startsWith("/")) return undefined;
	const parts = filePath.split("/");
	if (parts[0] !== "") return undefined;

	let drive: string | undefined;
	let tailStart = 2;
	if (parts.length >= 2 && isAsciiDriveLetter(parts[1] ?? "")) {
		drive = parts[1]!.toUpperCase();
	} else if (parts.length >= 3 && (parts[1] ?? "").toLowerCase() === "mnt" && isAsciiDriveLetter(parts[2] ?? "")) {
		drive = parts[2]!.toUpperCase();
		tailStart = 3;
	}
	if (!drive) return undefined;

	const tail = parts.slice(tailStart).filter(Boolean).join("\\");
	return tail ? `${drive}:\\${tail}` : `${drive}:\\`;
}

/**
 * Reconcile a drive-alias path with the current host so filesystem reads land
 * on the same bytes the user meant, in either translation direction:
 *
 * - On native Windows (`win32`), MSYS/WSL mount roots (`/c/...`, `/mnt/c/...`)
 *   map to native drive paths (`C:\...`), and `/tmp/...` maps under the system
 *   temp directory by the shell's own rule (`msysTmpAlias`).
 * - Under WSL, pasted Windows drive paths (`C:\...`, `C:/...`) map to their
 *   `/mnt/<drive>/...` mount so the file resolves on the Linux side instead of
 *   being `path.resolve`d into a nonexistent path under cwd (issue #10426).
 */
export function normalizeWindowsDriveAliasPath(
	filePath: string,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (platform === "win32") return windowsDriveAliasPath(filePath) ?? msysTmpAlias(filePath) ?? filePath;
	if (isWsl(platform, env)) return windowsPathToWslMount(filePath) ?? filePath;
	return filePath;
}

const TAIL_SELECTOR_RE = /^-(\d+)$/;

/**
 * Parse a `-N` tail selector into its line count (`:-60` → 60 last lines).
 * Returns `null` when `sel` is not tail-shaped; throws {@link ToolError} for `-0`.
 */
export function parseTailCount(sel: string): number | null {
	const match = TAIL_SELECTOR_RE.exec(sel);
	if (!match) return null;
	const count = Number.parseInt(match[1]!, 10);
	if (count < 1) throw new ToolError("Tail selector -0 is invalid; use :-N with N >= 1 to read the last N lines.");
	return count;
}

/** Return `true` when `lineNumber` (1-indexed) falls in any of the supplied ranges. */
export function isLineInRanges(lineNumber: number, ranges: readonly LineRange[]): boolean {
	for (const range of ranges) {
		if (lineNumber < range.startLine) continue;
		if (range.endLine === undefined || lineNumber <= range.endLine) return true;
	}
	return false;
}

/**
 * Kind of a non-regular, non-directory file, or undefined. Reading one in-process can block
 * forever (a FIFO, `/dev/stdin` on the TUI's terminal) or never end (`/dev/zero`).
 */
export function specialFileKind(stat: fs.Stats): string | undefined {
	if (stat.isFile() || stat.isDirectory()) return undefined;
	if (stat.isCharacterDevice()) return "character device";
	if (stat.isBlockDevice()) return "block device";
	if (stat.isFIFO()) return "FIFO";
	if (stat.isSocket()) return "socket";
	return "special file";
}

/** Windows path naming an NTFS stream: a colon after the root (`C:\`, `\\?\C:\`, UNC). */
function needsWindowsStreamExistenceCheck(resolved: string): boolean {
	return process.platform === "win32" && resolved.slice(path.win32.parse(resolved).root.length).includes(":");
}

/**
 * Three-way probe for whether the exact filesystem entry named by `filePath`
 * exists. `stat` (used earlier) failed for reasons other than "no such file"
 * (dangling symlink, `EACCES` on a parent, transient I/O), and each of those
 * silently reinterpreted a real literal path such as `test:1-2` as `test`
 * plus selector `1-2` (issue #4618). `lstat` inspects the entry itself, so a
 * dangling symlink is still detected as present; ambiguous errors resolve to
 * `"unknown"` so callers keep the raw path instead of guessing.
 *
 * `ENAMETOOLONG` resolves to `"missing"` rather than `"unknown"`: a path whose
 * component or whole length exceeds the OS limit can never name a real single
 * entry, so it is strictly stronger evidence of non-existence than `ENOENT`.
 * Without this, a semicolon-joined `path` list long enough to trip the limit
 * (bare filenames past `NAME_MAX`, or a total past `PATH_MAX`) was read as one
 * literal path and the delimited split was suppressed (issue #7597).
 *
 * On Windows a colon after the root names an NTFS alternate data stream, and
 * `lstat` of a nonexistent stream such as `file.md:1-40` can intermittently
 * succeed with the base file's metadata while `open` fails with `ENOENT`. That
 * false positive made the literal-preferring splitters drop a valid selector and
 * `read` open `file.md:1-40` verbatim. Such paths are confirmed with an `F_OK`
 * access check, which rejects missing streams and accepts real ones.
 */
export async function probeLiteralPathExists(filePath: string, cwd: string): Promise<"exists" | "missing" | "unknown"> {
	const resolved = await resolveReadPath(filePath, cwd);
	try {
		await fs.promises.lstat(resolved);
		if (needsWindowsStreamExistenceCheck(resolved)) await fs.promises.access(resolved, fs.constants.F_OK);
		return "exists";
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err) || hasFsCode(err, "ENAMETOOLONG")) return "missing";
		return "unknown";
	}
}

/**
 * Async sibling of {@link splitPathAndSel} that prefers a literal filesystem
 * path over selector interpretation. Selector-shaped tails may be POSIX
 * filenames or NTFS alternate data streams, so a confirmed `lstat` always
 * preserves the literal path. Ambiguous probe errors preserve the literal on
 * POSIX, where colon filenames are valid, but fall back to the strict split on
 * Windows, where only a confirmed alternate data stream can be literal. A list
 * repeating its colon (`a:1-30,:-30`) folds into one selector unless the path
 * before the last colon (`a:1-30,`) names an existing file.
 */
export async function splitPathAndSelPreferringLiteral(
	rawPath: string,
	cwd: string,
): Promise<{ path: string; sel?: string }> {
	const strict = splitPathAndSel(rawPath);
	if (strict.sel === undefined) return strict;
	const probe = await probeLiteralPathExists(rawPath, cwd);
	if (probe === "exists" || (probe === "unknown" && process.platform !== "win32")) return { path: rawPath };
	const unfolded = splitPathAndSel(rawPath, { foldListColons: false });
	if (unfolded.path !== strict.path && (await probeLiteralPathExists(unfolded.path, cwd)) === "exists")
		return unfolded;
	return strict;
}

/**
 * Synchronous sibling of {@link probeLiteralPathExists}, only for contracts
 * that cannot await: approval cache targets and the ACP event mapper, which
 * builds tool-call notifications synchronously. It blocks the event loop for
 * as long as the filesystem takes to answer. The error-code handling matches
 * the async version exactly.
 */
export function probeLiteralPathExistsSync(
	filePath: string,
	cwd: string,
	guardedCwd?: string,
): "exists" | "missing" | "unknown" {
	if (lookupWaitsForGuard(filePath, guardedCwd)) return "unknown";
	const resolved = resolveReadPathSync(filePath, cwd);
	try {
		fs.lstatSync(resolved);
		if (needsWindowsStreamExistenceCheck(resolved)) fs.accessSync(resolved, fs.constants.F_OK);
		return "exists";
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err) || hasFsCode(err, "ENAMETOOLONG")) return "missing";
		return "unknown";
	}
}

/**
 * Synchronous sibling of {@link splitPathAndSelPreferringLiteral}. It applies
 * the same platform-specific handling for inconclusive literal-path probes.
 */
export function splitPathAndSelPreferringLiteralSync(
	rawPath: string,
	cwd: string,
	guardedCwd?: string,
): { path: string; sel?: string } {
	const strict = splitPathAndSel(rawPath);
	if (strict.sel === undefined) return strict;
	const probe = probeLiteralPathExistsSync(rawPath, cwd, guardedCwd);
	if (probe === "exists" || (probe === "unknown" && process.platform !== "win32")) return { path: rawPath };
	const unfolded = splitPathAndSel(rawPath, { foldListColons: false });
	if (unfolded.path !== strict.path && probeLiteralPathExistsSync(unfolded.path, cwd, guardedCwd) === "exists") {
		return unfolded;
	}
	return strict;
}

function assertNotInternalUrl(expanded: string, original: string): void {
	if (!InternalUrlRouter.instance().canHandle(expanded)) return;
	throw new Error(
		`Path "${original}" uses internal scheme "${extractUriScheme(expanded)}://" and must be resolved through the proper protocol handler, not as a filesystem path.`,
	);
}

/** Whether `filePath` (after `@`/single-slash alias normalization) is a URL of a registered internal scheme. */
export function isInternalUrlPath(filePath: string): boolean {
	return InternalUrlRouter.instance().canHandle(expandPath(filePath));
}

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 *
 * A bare root slash is treated as a workspace-root alias for tool inputs. Users
 * often pass `/` to mean “search from here”, and letting tools escape to the
 * filesystem root is almost never what they intended. A shell `cd` target is
 * not a tool input: use {@link resolveShellDirectory}.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
	return resolveDirectory(filePath, cwd, true);
}

/**
 * Resolve a directory a shell command named (`cd <path>`), relative to `cwd`.
 *
 * Same expansion as {@link resolveToCwd}, except a bare root (`/`, `//`, `///`)
 * is the filesystem root. Explicit tool path inputs keep the workspace alias.
 */
export function resolveShellDirectory(filePath: string, cwd: string): string {
	return resolveDirectory(filePath, cwd, false);
}

function resolveDirectory(filePath: string, cwd: string, aliasWorkspaceRoot: boolean): string {
	const expanded = normalizeWindowsDriveAliasPath(expandPath(filePath));
	assertNotInternalUrl(expanded, filePath);
	if (aliasWorkspaceRoot && /^\/+$/.test(expanded)) return cwd;
	if (path.isAbsolute(expanded)) return expanded;
	return path.resolve(cwd, expanded);
}

/**
 * Resolve a path that MUST stay inside `cwd`, or `null` when it would escape.
 *
 * {@link resolveToCwd} deliberately honors absolute paths, `~`, and `..` —
 * correct for a path a user typed, wrong for one a remote peer supplied.
 * Callers handling untrusted input (Cursor's `download_path`) use this instead:
 * only a non-empty relative path landing under the live cwd is accepted, so
 * neither `/etc/passwd` nor `../../escape` can be written through.
 *
 * The lexical check alone is not containment: a symlink inside the workspace
 * can point anywhere, so `out/config` under a `ws/out -> /elsewhere` link is
 * relative, `..`-free, and still writes outside. Both the target and its
 * deepest existing ancestor are therefore realpath-resolved — the ancestor
 * because a download names a file that does not exist yet, so the link in its
 * path is the only thing that can be resolved before the write.
 *
 * The cwd itself is rejected: a download names a file, never the directory.
 */
export async function confineToWorkspace(filePath: string, cwd: string): Promise<string | null> {
	if (!filePath || path.isAbsolute(filePath)) return null;
	// `~` expands to an absolute path, and an internal URL is not a filesystem
	// target at all; neither is a relative workspace path.
	if (filePath.startsWith("~") || isInternalUrlPath(filePath)) return null;
	const root = path.resolve(cwd);
	const resolved = path.resolve(root, filePath);
	if (!isUnderRootLexical(resolved, root)) return null;

	// A workspace reached through a link of its own is legitimate (/tmp on
	// macOS), so the real root is the comparison basis. An unresolvable root is
	// not a workspace to contain anything in.
	const realRoot = await tryRealpath(root);
	if (!realRoot) return null;

	// An existing target is authoritative: resolve it outright.
	const realTarget = await tryRealpath(resolved);
	if (realTarget) return isUnderRootLexical(realTarget, realRoot) ? resolved : null;

	// `realpath` also fails on a *dangling* link, and a write follows that link
	// to wherever it points. Chasing the chain to decide would mean
	// reimplementing symlink resolution (multi-hop, relative hops, loops, and
	// a TOCTOU window against a link that can be re-pointed between the check
	// and the write). A download names a file to create, so a path that is
	// already an unresolvable link is refused outright — the one shape where
	// "cannot tell where this lands" is the whole answer.
	if (await isSymlink(resolved)) return null;

	// Otherwise walk up to the deepest ancestor that does exist and check that,
	// then re-apply the segments below it. Those segments are `..`-free by the
	// lexical check above, so they cannot climb back out.
	let ancestor = path.dirname(resolved);
	const tail: string[] = [path.basename(resolved)];
	for (;;) {
		const real = await tryRealpath(ancestor);
		if (real) {
			return isUnderRootLexical(path.join(real, ...tail.reverse()), realRoot) ? resolved : null;
		}
		const parent = path.dirname(ancestor);
		// Ran past the root without finding anything real: the workspace itself
		// resolved above, so this cannot happen unless it vanished mid-check.
		if (parent === ancestor || !isUnderRootLexical(ancestor, root)) return null;
		tail.push(path.basename(ancestor));
		ancestor = parent;
	}
}

/** Whether `target` is a strict descendant of `root`, ignoring symlinks. */
function isUnderRootLexical(target: string, root: string): boolean {
	const relative = path.relative(root, target);
	return !!relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function tryRealpath(target: string): Promise<string | null> {
	try {
		return await fs.promises.realpath(target);
	} catch {
		return null;
	}
}

/** The most paths {@link spellingsOf} compares for one file. */
const MAX_SPELLINGS = 256;

/** The paths that lead to one file, see {@link spellingsOf}. */
export interface PathSpellings {
	/** With the links of its directory followed, and a link it names itself not. */
	entries: readonly string[];
	/** Where the path leads with every link followed, also to a file that does not exist yet, then {@link entries}. */
	paths: readonly string[];
	/** Not every path can be told: a link loop, a directory that may not be searched, or more than {@link MAX_SPELLINGS}. */
	unresolved: boolean;
}

/**
 * The absolute `file` as given, and each path that following its links one at a time gives, in any order: a link that
 * leads to another link also counts as that one. Names are also given in the letter case the disk has, where that can
 * differ. What does not exist stays as it is. `cache` holds the answers for one lookup of many files, by path.
 */
export function spellingsOf(file: string, cache: Map<string, PathSpellings>): PathSpellings {
	const known = cache.get(file);
	if (known) return known;
	const normalized = path.normalize(file);
	// A lookup of `link/` follows the link instead of finding it.
	const slashed = normalized.endsWith(path.sep) && normalized !== path.parse(normalized).root;
	const plain = slashed ? normalized.slice(0, -1) : normalized;
	if (plain !== file) {
		const spellings = parentSpellings(file, spellingsOf(plain, cache), cache);
		cache.set(file, spellings);
		return spellings;
	}
	const parent = path.dirname(file);
	const above = parent === file ? undefined : spellingsOf(parent, cache);
	let followed: readonly string[] = [];
	let unresolved = above?.unresolved ?? false;
	try {
		followed = [realPath(file)];
	} catch (error) {
		// A name too long or with a NUL byte names no file, like a missing one.
		const missing =
			isEnoent(error) ||
			isEnotdir(error) ||
			hasFsCode(error, "ENAMETOOLONG") ||
			hasFsCode(error, "ERR_INVALID_ARG_VALUE");
		unresolved ||= !missing;
		// A write through a link to a missing file creates that file.
		if (missing && typeof linkTextSync(file) === "string") {
			const destination = writeDestinationSync(file);
			const target = destination === undefined ? undefined : spellingsOf(destination, cache);
			followed = target?.paths ?? [];
			unresolved ||= target?.unresolved ?? true;
		}
	}
	const name = followed.length === 0 ? path.basename(file) : nameOnDisk(file, followed[0]);
	const linked = (above?.paths ?? []).map(directory => path.join(directory, name));
	const paths = new Set(followed);
	// A path that is its own destination holds no link. Each path below has one link less, so this ends.
	const link = unresolved || followed.length === 0 || followed[0] === file ? undefined : linkTextSync(file);
	if (typeof link === "string") {
		for (const next of new Set((above?.paths ?? []).map(directory => namedFrom(directory, link)))) {
			const spellings = next === undefined ? undefined : spellingsOf(next, cache);
			for (const spelling of spellings?.paths ?? []) paths.add(spelling);
			unresolved ||= spellings?.unresolved ?? true;
			if (unresolved) break;
		}
	}
	for (const spelling of [...linked, file]) paths.add(spelling);
	const complete = paths.size <= MAX_SPELLINGS;
	const spellings = {
		entries: Array.from(new Set([file, ...linked])),
		paths: complete ? Array.from(paths) : Array.from(paths).slice(0, MAX_SPELLINGS),
		unresolved: unresolved || !complete,
	};
	cache.set(file, spellings);
	return spellings;
}

/**
 * The path that `name` is from the absolute `directory`, with no link followed except where a `..` leaves the directory
 * a link leads to, as the kernel does. `undefined` when that cannot be told, also after `budget.links` links.
 */
function namedFrom(directory: string, name: string, budget = { links: MAX_LINKS }): string | undefined {
	const target = stripWindowsExtendedLengthPathPrefix(name);
	const { root } = path.parse(target);
	let reached = root ? path.resolve(directory, root) : directory;
	for (const part of target.slice(root.length).split(process.platform === "win32" ? /[\\/]/ : "/")) {
		if (part === "" || part === ".") continue;
		if (part !== "..") {
			reached = path.join(reached, part);
			continue;
		}
		for (let link = linkTextSync(reached); link !== undefined; link = linkTextSync(reached)) {
			if (link === null || --budget.links < 0) return undefined;
			const next = namedFrom(path.dirname(reached), link, budget);
			if (next === undefined) return undefined;
			reached = next;
		}
		reached = path.dirname(reached);
	}
	return reached;
}

/**
 * The {@link spellingsOf} a `file` that is not normalized, `plain` being those of the normalized one: tools that open it
 * as it is reach another file when a `..` in it comes after a link, since it then leaves the link's destination. Windows
 * resolves each `..` before it follows links.
 */
function parentSpellings(file: string, plain: PathSpellings, cache: Map<string, PathSpellings>): PathSpellings {
	if (process.platform === "win32" || !file.split("/").includes("..")) return plain;
	const named = namedFrom(path.parse(file).root, file);
	if (named === undefined) return { ...plain, unresolved: true };
	const opened = spellingsOf(named, cache);
	return {
		entries: Array.from(new Set([...plain.entries, ...opened.entries])),
		paths: Array.from(new Set([...opened.paths, ...plain.paths])),
		unresolved: plain.unresolved || opened.unresolved,
	};
}

/** `file` with every link followed; on Windows only the native call also settles the letter case. */
function realPath(file: string): string {
	if (process.platform === "win32") {
		try {
			return stripWindowsExtendedLengthPathPrefix(fs.realpathSync.native(file));
		} catch {
			// Some drivers cannot name an open file; the call below walks the path instead.
		}
	}
	return fs.realpathSync(file);
}

/** The name of the existing entry `file`, which leads to `real`, in the letter case the disk has. */
function nameOnDisk(file: string, real: string): string {
	const name = path.basename(file);
	if (process.platform !== "win32" && process.platform !== "darwin") return name;
	try {
		if (!fs.lstatSync(file).isSymbolicLink()) return path.basename(real);
		const fold = (text: string) => text.normalize("NFC").toLowerCase();
		const names = fs.readdirSync(path.dirname(file));
		return names.includes(name) ? name : (names.find(other => fold(other) === fold(name)) ?? name);
	} catch {
		return name;
	}
}

/** As many links as Linux follows in one lookup. */
const MAX_LINKS = 40;

/** What a link holds; `undefined` for an entry that is no link or does not exist, `null` when that cannot be told. */
type LinkText = string | undefined | null;

async function linkText(entry: string): Promise<LinkText> {
	try {
		if (!(await fs.promises.lstat(entry)).isSymbolicLink()) return undefined;
		return await fs.promises.readlink(entry);
	} catch (error) {
		return isEnoent(error) ? undefined : null;
	}
}

function linkTextSync(entry: string): LinkText {
	try {
		return fs.lstatSync(entry).isSymbolicLink() ? fs.readlinkSync(entry) : undefined;
	} catch (error) {
		return isEnoent(error) ? undefined : null;
	}
}

/**
 * Where a write to the absolute `filePath` lands: symlinks followed as the kernel follows them (a `..` after a link
 * leaves the link's destination), also ones whose destination does not exist yet. `undefined` when it cannot be told
 * (a link loop, an unreadable entry).
 */
export async function writeDestination(filePath: string): Promise<string | undefined> {
	const walk = followLinks(filePath);
	let step = walk.next();
	while (!step.done) step = walk.next(await linkText(step.value));
	return step.value;
}

/** {@link writeDestination} for callers that cannot await. */
function writeDestinationSync(filePath: string): string | undefined {
	const walk = followLinks(filePath);
	let step = walk.next();
	while (!step.done) step = walk.next(linkTextSync(step.value));
	return step.value;
}

/** The walk of {@link writeDestination}: yields each entry on the way and is sent its {@link LinkText}. */
function* followLinks(filePath: string): Generator<string, string | undefined, LinkText> {
	const separator = process.platform === "win32" ? /[\\/]/ : "/";
	let { root: reached } = path.parse(filePath);
	const ahead = filePath.slice(reached.length).split(separator).reverse();
	let links = 0;
	for (let name = ahead.pop(); name !== undefined; name = ahead.pop()) {
		if (name === "" || name === ".") continue;
		if (name === "..") {
			reached = path.dirname(reached);
			continue;
		}
		const entry = path.join(reached, name);
		const link = yield entry;
		if (link === null) return undefined;
		if (link === undefined) {
			reached = entry;
			continue;
		}
		if (++links > MAX_LINKS) return undefined;
		const { root } = path.parse(link);
		if (root) reached = path.resolve(reached, root);
		ahead.push(...link.slice(root.length).split(separator).reverse());
	}
	// No link is left: this only settles the spelling (letter case, Windows short names).
	return resolveEquivalentPath(reached, { throughMissing: true });
}

/**
 * The entry a removal of the absolute `filePath` removes: the links of its directory followed, a link it names itself
 * not. `undefined` when it cannot be told, as for {@link writeDestination}.
 */
export async function removalDestination(filePath: string): Promise<string | undefined> {
	if (!(await isSymlink(filePath))) return writeDestination(filePath);
	const directory = await writeDestination(path.dirname(filePath));
	return directory === undefined ? undefined : path.join(directory, path.basename(filePath));
}

/** Whether the path itself is a symlink, without following it. */
async function isSymlink(target: string): Promise<boolean> {
	try {
		return (await fs.promises.lstat(target)).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Resolve the path a syscall on `filePath` would really act on, or `null` when
 * that cannot be established.
 *
 * A lexical path is not a destination. The kernel follows every component above
 * the last, so `ws/link/file` under a `ws/link -> /elsewhere` link lands outside
 * `ws` while still looking relative and `..`-free. Handing such a path to a
 * privileged helper defeats the defence a helper author reaches for first — a
 * prefix allowlist passes, because the link sits inside the allowed root while
 * its target does not. Callers that hand a path to something more privileged
 * than the syscall that just failed resolve it here first.
 *
 * Rejecting symlinked components outright is not an option: `/var` and `/tmp`
 * are links on macOS, so every path under `os.tmpdir()` traverses one. They are
 * resolved instead, and only a path whose real destination cannot be established
 * is refused, because "where would this land" then has no answer to hand over.
 * {@link confineToWorkspace} refuses an unresolvable link for the same reason.
 *
 * @param followFinal `true` for a syscall that follows a link at the final
 *   component (`open`, so every write), `false` for one that acts on the link
 *   itself (`unlink`) and therefore needs it left alone.
 */
export async function resolveSyscallTarget(filePath: string, followFinal: boolean): Promise<string | null> {
	const target = path.resolve(filePath);
	if (followFinal) {
		const real = await tryRealpathAsync(target);
		if (real !== null) return real;
		// `realpath` also fails on a DANGLING link, which a write follows to a place
		// this cannot name, and on a path whose ancestor may not be searched. Neither
		// is proof the final component is a plain name, and only proof continues.
		if (!(await isProvenNotSymlink(target))) return null;
	}
	// Walk up to the deepest ancestor that does resolve, then re-apply the
	// components below it. A resolved ancestor vouches for the ones above it, so
	// re-applying them lexically matches what the kernel would have done.
	const tail: string[] = [path.basename(target)];
	let ancestor = path.dirname(target);
	for (;;) {
		const real = await tryRealpathAsync(ancestor);
		if (real !== null) return path.join(real, ...tail.reverse());
		// This component is about to be re-applied lexically without a resolved
		// ancestor vouching for it, which is exactly the escape being closed — so it
		// has to prove itself. `realpath` fails here for a component that does not
		// exist yet AND for one inside a directory the caller may not search (the
		// usual shape when a sandbox hides a denied path), and the second still
		// permits `lstat`.
		if (!(await isProvenNotSymlink(ancestor))) return null;
		const parent = path.dirname(ancestor);
		// Ran past the filesystem root: `realpath("/")` cannot fail, so only a
		// filesystem disappearing mid-walk gets here.
		if (parent === ancestor) return null;
		tail.push(path.basename(ancestor));
		ancestor = parent;
	}
}

async function tryRealpathAsync(target: string): Promise<string | null> {
	try {
		// `fs.promises.realpath` has no `.native` variant under Bun, unlike its sync
		// counterpart; the JS implementation resolves links identically.
		return await fs.promises.realpath(target);
	} catch {
		return null;
	}
}

/**
 * Whether `target` is known NOT to redirect. A path that does not exist cannot
 * redirect anything, and nothing below it exists either; any other `lstat`
 * failure leaves the question unanswered, which is not proof.
 */
async function isProvenNotSymlink(target: string): Promise<boolean> {
	try {
		return !(await fs.promises.lstat(target)).isSymbolicLink();
	} catch (error) {
		return isEnoent(error);
	}
}

/** {@link formatPathRelativeToCwd} for the absolute path of a file, which is not expanded like typed text. */
export function formatResolvedPathRelativeToCwd(filePath: string, cwd: string): string {
	const relative = path.relative(path.resolve(cwd), filePath);
	const isWithinCwd = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
	return normalizePosixPath(isWithinCwd ? relative || "." : filePath);
}

export function formatPathRelativeToCwd(
	filePath: string,
	cwd: string,
	options: { trailingSlash?: boolean } = {},
): string {
	const normalized = InternalUrlRouter.instance().normalize(filePath);
	if (isInternalUrlPath(normalized)) {
		return options.trailingSlash && !normalized.endsWith("/") ? `${normalized}/` : normalized;
	}
	let displayPath = formatResolvedPathRelativeToCwd(path.resolve(cwd, expandPath(normalized)), cwd);
	if (options.trailingSlash && displayPath !== "." && !displayPath.endsWith("/")) {
		displayPath += "/";
	}
	return displayPath;
}

/**
 * Strip matching surrounding double quotes from a path string.
 * Common when users paste quoted paths from Windows Explorer or shell copy-paste.
 * Only double quotes — single quotes are valid POSIX filename characters.
 * Tradeoff: a POSIX path literally starting AND ending with " would also be unquoted.
 * Accepted because such names are virtually nonexistent in practice.
 */
export function stripOuterDoubleQuotes(input: string): string {
	return input.startsWith('"') && input.endsWith('"') && input.length > 1 ? input.slice(1, -1) : input;
}

/**
 * Refuses search roots that name a filesystem root (`/.`, `/usr/..`, a `../..` climbing to `/`, `C:\`):
 * a whole-disk walk visits every file on the machine and runs for hours. Called by `grep`, `ast_grep`,
 * `ast_edit` (via {@link resolveToolSearchScope}) and `glob`; the shell builtins' `root_guard` applies
 * the same rule. A bare `/` never reaches here, since {@link resolveToCwd} aliases it to the workspace.
 * Internal URLs are never whole disks.
 *
 * @throws {ToolError} naming the root and what to search instead.
 */
export function assertNotFilesystemRoot(searchPaths: Iterable<string>): void {
	const router = InternalUrlRouter.instance();
	for (const searchPath of searchPaths) {
		if (router.canHandle(searchPath)) continue;
		const resolved = path.resolve(searchPath);
		if (path.dirname(resolved) === resolved) {
			throw new ToolError(prompt.render(rootSearchRefusedTemplate, { root: resolved }));
		}
	}
}

/** Search root for a parsed base path: a registered internal URL as spelled (single-slash alias normalized), else {@link resolveToCwd}. */
export function resolveSearchBase(basePath: string, cwd: string): string {
	const router = InternalUrlRouter.instance();
	const url = router.normalize(basePath);
	return router.canHandle(url) ? url : resolveToCwd(basePath, cwd);
}

/**
 * Absolute spelling of a native search result `rel` (root-relative `/`-separated
 * raw entry names; `""` names the root itself) under the search root `base`.
 * Absolute paths and URLs pass through; below a URL root each name joins as a
 * percent-encoded segment.
 */
export function resolveSearchResultPath(base: string, rel: string): string {
	if (rel === "") return base;
	const router = InternalUrlRouter.instance();
	if (router.canHandle(rel) || path.isAbsolute(rel)) return rel;
	return router.canHandle(base) ? joinUrlPath(base, rel) : path.resolve(base, rel);
}

/**
 * Absolute path of a native result for one resolved search target.
 * Directory results are walk-relative and join onto `basePath`. A file
 * target's display path is only its name, so the file is `basePath` itself.
 */
export function resolveTargetResultPath(
	target: { basePath: string; isDirectory: boolean },
	displayPath: string,
): string {
	return target.isDirectory ? resolveSearchResultPath(target.basePath, displayPath) : target.basePath;
}

/**
 * Name `names` gives the host file of a native result, if any. Keys are `path.resolve` spellings; on Windows a
 * scope path or a result on another drive than its base is spelled with `/`, so the lookup resolves it first.
 */
export function searchResultName(names: ReadonlyMap<string, string>, base: string, rel = ""): string | undefined {
	return names.size > 0 ? names.get(path.resolve(resolveSearchResultPath(base, rel))) : undefined;
}

/** `target` relative to the host directory `base` with `/` separators; `target` itself when either is an internal URL. */
export function relativeSearchResultPath(base: string, target: string): string {
	const router = InternalUrlRouter.instance();
	if (router.canHandle(base) || router.canHandle(target)) return target;
	return path.relative(base, target).replace(/\\/g, "/");
}
function normalizePathSeparators(input: string): string {
	if (isInternalUrlPath(input)) return input;
	if (!input.includes("\\")) return input;
	return input.replace(/\\/g, "/");
}

export function normalizePathLikeInput(input: string): string {
	return stripOuterDoubleQuotes(input.trim());
}

const GLOB_PATH_CHARS = ["*", "?", "[", "{"] as const;

export function hasGlobPathChars(filePath: string): boolean {
	return GLOB_PATH_CHARS.some(char => filePath.includes(char));
}

type PathEntrySplitter = (item: string) => { basePath: string };

async function delimitedPathPartResolves(entry: string, cwd: string, splitter: PathEntrySplitter): Promise<boolean> {
	if (isInternalUrlPath(entry)) return true;
	const peeled = splitPathAndSel(entry).path;
	const { basePath } = splitter(peeled);
	const absoluteBasePath = resolveToCwd(basePath, cwd);
	try {
		await fs.promises.stat(absoluteBasePath);
		return true;
	} catch (err) {
		// ENOENT and ENAMETOOLONG both mean this string cannot name an existing
		// path, so the whole entry does not resolve and the delimited split may
		// proceed (issue #7597). Other errors (EACCES, transient I/O) stay fatal.
		if (isEnoent(err) || hasFsCode(err, "ENAMETOOLONG")) return false;
		throw err;
	}
}

/**
 * How many split parts must resolve to an existing path for the split to win.
 * Semicolon is the documented list delimiter, so it splits unconditionally
 * (`"none"`) — an all-missing list must still fan out so multi-path missing
 * semantics can name every entry. Comma is legacy recovery (`"some"`), and
 * whitespace/mixed are aggressive heuristics gated on every part existing.
 */
type DelimitedResolveRequirement = "all" | "some" | "none";

async function tryDelimitedPathSplit(
	entry: string,
	cwd: string,
	splitter: PathEntrySplitter,
	mode: DelimitedPathSplitMode,
	requirement: DelimitedResolveRequirement,
): Promise<string[] | null> {
	const rawParts = splitTopLevelDelimitedPath(entry, mode);
	if (rawParts.length < 2) return null;

	const parts = rawParts.map(normalizePathLikeInput).filter(part => part.length > 0);
	if (parts.length === 0) return null;
	if (parts.length < 2 && rawParts.length === parts.length) return null;
	// A bare glob fragment always "resolves" (its base is the cwd), so a name
	// with a space (`notes/*deep research*.md`) would split into globs that
	// match nothing (issue #12179). A bare glob part splits off only when it
	// opens with a glob token (`*.ts *.md`); one that opens with literal text
	// (`research*.md`) is the tail of a spaced name.
	if (
		(mode === "whitespace" || mode === "mixed") &&
		parts.some(part => hasGlobPathChars(part) && !/[/\\]/.test(part) && !/^[*?[{]/.test(part))
	) {
		return null;
	}

	if (requirement !== "none") {
		const resolved = await Promise.all(parts.map(part => delimitedPathPartResolves(part, cwd, splitter)));
		const valid = requirement === "all" ? resolved.every(Boolean) : resolved.some(Boolean);
		if (!valid) return null;
	}
	return parts;
}

/**
 * Split one path-like entry whose multiple targets were flattened into one
 * string. Existing paths are kept intact, so real filenames containing spaces,
 * commas, or semicolons win over delimiter recovery.
 */
/** A `!glob` exclusion part of a path list, which search tools take beside URLs. */
function isExclusionPart(part: string): boolean {
	return part.length > 1 && part.startsWith("!") && !part.includes("://");
}

const MISSING_OR_INVALID_URL_CODES = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL"]);

async function probeInternalUrlTarget(
	url: string,
	filesystem: InternalUrlFilesystem,
	requireDirectory = false,
): Promise<boolean> {
	try {
		const stat = await filesystem.stat(url);
		// A missing JSON field stats as a file of the "null" sentinel. Readers keep
		// that sentinel; only this probe treats it as not found.
		if (stat.absent === true) return false;
		return !requireDirectory || stat.type === "directory";
	} catch (err) {
		return !(err instanceof UrlFsError && MISSING_OR_INVALID_URL_CODES.has(err.code));
	}
}

async function internalUrlEntryResolves(entry: string, filesystem: InternalUrlFilesystem): Promise<boolean> {
	const router = InternalUrlRouter.instance();
	const peeledUrl = router.split(expandPath(entry)).path;
	if (router.isGlob(peeledUrl)) {
		let parsedUrl: ParsedSearchPath | undefined;
		try {
			parsedUrl = parseUrlSearchPath(peeledUrl);
		} catch {
			return false;
		}
		if (parsedUrl?.glob !== undefined) {
			const rawGlobTail = peeledUrl.slice(parsedUrl.basePath.length);
			if (nextPathSeparator(rawGlobTail, "semicolon") < 0) {
				return probeInternalUrlTarget(parsedUrl.basePath, filesystem, true);
			}
		}
	}
	return probeInternalUrlTarget(peeledUrl, filesystem);
}

export async function splitDelimitedPathEntry(
	entry: string,
	cwd: string,
	options: {
		splitter?: PathEntrySplitter;
		routedUrlPredicate?: (entry: string) => boolean;
		/** Let `!glob` exclusion parts sit beside URLs in a `;` list (grep's path syntax). */
		exclusionParts?: boolean;
		/**
		 * Filesystem that probes a `;` list starting with an internal URL and also
		 * naming local paths or globs (`local://1.log;src/*.ts`). Search tools pass
		 * the filesystem they search with. Omit it so a `;` inside one internal
		 * URL cannot select an extra file.
		 */
		mixedLocalPaths?: InternalUrlFilesystem;
	} = {},
): Promise<string[] | null> {
	const normalizedEntry = normalizePathLikeInput(entry);
	if (nextPathSeparator(normalizedEntry, "mixed") < 0) return null;
	const splitter = options.splitter ?? parseSearchPath;
	if (options.routedUrlPredicate?.(normalizedEntry)) {
		const parts = await tryDelimitedPathSplit(normalizedEntry, cwd, splitter, "semicolon", "none");
		const routed = options.routedUrlPredicate;
		return parts?.every(part => routed(part) || (options.exclusionParts === true && isExclusionPart(part)))
			? parts
			: null;
	}
	if (options.mixedLocalPaths !== undefined && isInternalUrlPath(normalizedEntry)) {
		// Before the all-internal branch, which keeps the whole string when any
		// part is not itself an internal URL. All-URL lists always split. For a
		// mixed list, probe the range-free URL (or its non-glob base directory)
		// and split only on confirmed missing or invalid targets so semicolons
		// inside real URLs and read/permission/size errors stay intact.
		const isUrlPart = (part: string): boolean =>
			isInternalUrlPath(part) || (options.exclusionParts === true && isExclusionPart(part));
		const parts = await tryDelimitedPathSplit(normalizedEntry, cwd, splitter, "semicolon", "none");
		if (!parts || parts.length <= 1) return null;
		if (parts.every(isUrlPart)) return parts;
		// No resolve cache: a URL that does resolve is read again during the search.
		// Only mixed `;` lists pay that second read, including ssh:// and mcp://.
		return (await internalUrlEntryResolves(normalizedEntry, options.mixedLocalPaths)) ? null : parts;
	}
	if (isInternalUrlPath(normalizedEntry)) {
		// A `;` list of internal URLs (`local://44.log;local://43.log`) names
		// several resources: the router resolves one URI per entry, so the list
		// must split before dispatch (issue #14091). Split only when every part
		// is itself an internal URL or a `!glob` exclusion (`local://notes;!*.test.ts`)
		// — a URL whose own path contains `;` stays whole, and a single URL ending
		// in `;` (`local://report;`) names one resource.
		const parts = await tryDelimitedPathSplit(normalizedEntry, cwd, splitter, "semicolon", "none");
		return parts &&
			parts.length > 1 &&
			parts.every(part => isInternalUrlPath(part) || (options.exclusionParts === true && isExclusionPart(part)))
			? parts
			: null;
	}
	// A real POSIX file may contain a delimiter and a selector-shaped tail
	// (`a;b:1-2`, `a b:1-2`). Preserve the raw entry whenever the full literal
	// resolves — or is only ambiguous — so downstream literal-preferring
	// splitters see it before delimiter expansion peels or splits (issue #4618).
	if ((await probeLiteralPathExists(normalizedEntry, cwd)) !== "missing") return null;
	const selectorSplit = splitPathAndSel(normalizedEntry);
	const peeledEntry = selectorSplit.path;
	// A range may instead target a literal file whose name combines delimiters
	// with glob syntax (`a;b[1].md:1-2`). Check the exact peeled path before the
	// search splitter interprets those characters and semicolon fan-out wins.
	if (selectorSplit.sel !== undefined && (await probeLiteralPathExists(peeledEntry, cwd)) !== "missing") return null;
	// `a:1-30,:-30` may name a literal `a:1-30,` with a tail selector instead of `a` with a list.
	const unfoldedPath = splitPathAndSel(normalizedEntry, { foldListColons: false }).path;
	if (unfoldedPath !== peeledEntry && (await probeLiteralPathExists(unfoldedPath, cwd)) !== "missing") return null;
	if (!hasGlobPathChars(peeledEntry) && (await delimitedPathPartResolves(normalizedEntry, cwd, splitter))) {
		return null;
	}

	return (
		(await tryDelimitedPathSplit(normalizedEntry, cwd, splitter, "semicolon", "none")) ??
		(await tryDelimitedPathSplit(normalizedEntry, cwd, splitter, "comma", "some")) ??
		(await tryDelimitedPathSplit(normalizedEntry, cwd, splitter, "whitespace", "all")) ??
		(await tryDelimitedPathSplit(normalizedEntry, cwd, splitter, "mixed", "all"))
	);
}

/**
 * Split a `;` list that names URLs alongside local paths
 * (`https://x;src/a.ts:1-20`, `omp://;Makefile:1-3`). Engages only when URL
 * detection would otherwise claim the whole entry; everything else keeps the
 * normal image/sqlite/archive/literal ordering. Every part must be a URL (per
 * `isUrl`) or an existing literal path without glob characters, so a URL that
 * merely contains `;` (`https://a/x;v=1`) and a literal file named with `;`
 * (including `a;b.md:1-2`, issue #4618) stay whole.
 */
export async function splitMixedUrlPathList(
	entry: string,
	cwd: string,
	isUrl: (part: string) => boolean,
): Promise<string[] | null> {
	const normalizedEntry = normalizePathLikeInput(entry);
	if (!normalizedEntry.includes(";") || !isUrl(normalizedEntry)) return null;
	if (!isInternalUrlPath(normalizedEntry)) {
		if ((await probeLiteralPathExists(normalizedEntry, cwd)) !== "missing") return null;
		const selectorSplit = splitPathAndSel(normalizedEntry);
		if (selectorSplit.sel !== undefined && (await probeLiteralPathExists(selectorSplit.path, cwd)) !== "missing") {
			return null;
		}
	}
	const parts = await tryDelimitedPathSplit(normalizedEntry, cwd, parseSearchPath, "semicolon", "none");
	if (!parts) return null;
	for (const part of parts) {
		if (isUrl(part)) continue;
		const partPath = splitPathAndSel(part).path;
		if (hasGlobPathChars(partPath) || (await probeLiteralPathExists(partPath, cwd)) !== "exists") return null;
	}
	return parts;
}

/** Expand delimited entries in-place while preserving unsplit entries. */
export async function expandDelimitedPathEntries(
	entries: readonly string[],
	cwd: string,
	options: {
		splitter?: PathEntrySplitter;
		exclusionParts?: boolean;
		mixedLocalPaths?: InternalUrlFilesystem;
	} = {},
): Promise<string[]> {
	const expanded: string[] = [];
	for (const entry of entries) {
		const normalizedEntry = normalizePathLikeInput(entry);
		const split = await splitDelimitedPathEntry(normalizedEntry, cwd, options);
		if (split) expanded.push(...split);
		else expanded.push(normalizedEntry);
	}
	return expanded;
}

export interface ParsedSearchPath {
	basePath: string;
	glob?: string;
}

export interface ParsedFindPattern {
	basePath: string;
	globPattern: string;
	hasGlob: boolean;
	/** A trailing separator restricts glob matches to directories. */
	directoryOnly?: boolean;
}

export interface ResolvedSearchTarget {
	basePath: string;
	glob?: string;
	bareGlob?: boolean;
	/** `basePath` is a directory. A file target's native display path is only its name. */
	isDirectory: boolean;
}

export interface ResolvedMultiSearchPath {
	basePath: string;
	glob?: string;
	scopePath: string;
	exactFilePaths?: string[];
	targets?: ResolvedSearchTarget[];
}

export interface ResolvedFindTarget {
	basePath: string;
	globPattern: string;
	hasGlob: boolean;
	directoryOnly?: boolean;
}

export interface ResolvedMultiFindPattern {
	targets: ResolvedFindTarget[];
	scopePath: string;
}
/** Index of the first segment at or after `from` holding glob metacharacters; -1 when none does. */
function firstGlobSegment(segments: readonly string[], from = 0): number {
	for (let i = from; i < segments.length; i++) {
		if (hasGlobPathChars(segments[i])) return i;
	}
	return -1;
}

/**
 * Decode percent-escapes in one URL glob segment, bracket-escaping any
 * metacharacter that was percent-encoded so it stays a literal name character.
 */
function decodeUrlGlobSegment(rawSegment: string, input: string): string {
	try {
		// Escape runs are decoded together so multi-byte UTF-8 sequences survive;
		// decoded glob metacharacters are bracket-escaped to stay literal.
		return rawSegment.replace(/(?:%[0-9a-f]{2})+/gi, run => decodeURIComponent(run).replace(/[*?[{]/g, "[$&]"));
	} catch {
		throw new ToolError(`Invalid URL encoding in glob pattern: ${input}`);
	}
}

/**
 * A registered internal URL split like a host path at its first glob segment:
 * the base stays a percent-encoded URL (`local://*.md` → `local://`), the glob
 * tail matches the raw entry names a native walk reports. Undefined for
 * anything but a registered URL.
 */
function parseUrlSearchPath(input: string): ParsedSearchPath | undefined {
	const router = InternalUrlRouter.instance();
	const url = router.normalize(input);
	if (!router.canHandle(url)) return undefined;
	if (!router.isGlob(url)) return { basePath: url };
	const rootLength = url.indexOf("://") + 3;
	const segments = url.slice(rootLength).split("/");
	// A host authority (`ssh://[::1]/…`) is never a glob segment.
	const hostAuthority = router.spec(url.slice(0, rootLength - 3))?.portAuthority === true;
	const firstGlobIndex = firstGlobSegment(segments, hostAuthority ? 1 : 0);
	if (firstGlobIndex === -1) return { basePath: url };
	return {
		basePath: url.slice(0, rootLength) + segments.slice(0, firstGlobIndex).join("/"),
		glob: segments
			.slice(firstGlobIndex)
			.map(segment => decodeUrlGlobSegment(segment, input))
			.join("/"),
	};
}

export function parseSearchPath(filePath: string): ParsedSearchPath {
	const urlPath = parseUrlSearchPath(filePath);
	if (urlPath) return urlPath;
	const normalizedPath = normalizePathSeparators(filePath);
	const segments = normalizedPath.split("/");
	const firstGlobIndex = firstGlobSegment(segments);

	if (firstGlobIndex === -1) {
		return { basePath: normalizedPath };
	}

	if (firstGlobIndex <= 0) {
		return { basePath: ".", glob: normalizedPath };
	}

	return {
		basePath: segments.slice(0, firstGlobIndex).join("/"),
		glob: segments.slice(firstGlobIndex).join("/"),
	};
}

function isBareSearchGlob(raw: string, parsed: ParsedSearchPath): boolean {
	return Boolean(parsed.glob) && ((!raw.includes("/") && !raw.includes("\\")) || parsed.basePath.endsWith("://"));
}

/**
 * Async sibling of {@link parseSearchPath} that prefers literal interpretation
 * when a path containing glob metacharacters resolves to an existing entry on
 * disk. Disambiguates Next.js/SvelteKit routes like `apps/[id]/page.tsx` —
 * without this, `[id]` is parsed as a glob character class and silently
 * matches nothing.
 */
export async function parseSearchPathPreferringLiteral(filePath: string, cwd: string): Promise<ParsedSearchPath> {
	if (!hasGlobPathChars(filePath) || isInternalUrlPath(filePath)) return parseSearchPath(filePath);
	try {
		await fs.promises.stat(resolveToCwd(filePath, cwd));
		return { basePath: normalizePathSeparators(filePath) };
	} catch {
		return parseSearchPath(filePath);
	}
}

function globFindPattern(basePath: string, globPattern: string): ParsedFindPattern {
	return globPattern.endsWith("/")
		? { basePath, globPattern: globPattern.replace(/\/+$/, ""), hasGlob: true, directoryOnly: true }
		: { basePath, globPattern, hasGlob: true };
}

// Parse a find pattern into a base directory path and a glob pattern.
// Examples:
//   src/app/**/\*.tsx -> { basePath: "src/app", globPattern: "**/*.tsx", hasGlob: true }
//   src/app/\*.tsx -> { basePath: "src/app", globPattern: "*.tsx", hasGlob: true }
//   \*.ts -> { basePath: ".", globPattern: "**/*.ts", hasGlob: true }
//   **/\*.json -> { basePath: ".", globPattern: "**/*.json", hasGlob: true }
//   /abs/path/**/\*.ts -> { basePath: "/abs/path", globPattern: "**/*.ts", hasGlob: true }
//   src/app -> { basePath: "src/app", globPattern: "**/*", hasGlob: false }
export function parseFindPattern(pattern: string): ParsedFindPattern {
	const urlPath = parseUrlSearchPath(pattern);
	if (urlPath) {
		// A URL names its root explicitly, so its glob stays anchored there like `dir/*`.
		return urlPath.glob === undefined
			? { basePath: urlPath.basePath, globPattern: "**/*", hasGlob: false }
			: globFindPattern(urlPath.basePath, urlPath.glob);
	}
	const normalizedPattern = normalizePathSeparators(pattern);
	const segments = normalizedPattern.split("/");
	const firstGlobIndex = firstGlobSegment(segments);

	if (firstGlobIndex === -1) {
		return { basePath: normalizedPattern, globPattern: "**/*", hasGlob: false };
	}

	if (firstGlobIndex === 0) {
		const needsRecursive = !normalizedPattern.startsWith("**/");
		return globFindPattern(".", needsRecursive ? `**/${normalizedPattern}` : normalizedPattern);
	}

	return globFindPattern(segments.slice(0, firstGlobIndex).join("/"), segments.slice(firstGlobIndex).join("/"));
}

export function combineSearchGlobs(prefixGlob?: string, suffixGlob?: string): string | undefined {
	if (!prefixGlob) return suffixGlob;
	if (!suffixGlob) return prefixGlob;

	const normalizedPrefix = prefixGlob.replace(/\/+$/, "");
	const normalizedSuffix = suffixGlob.replace(/^\/+/, "");

	return `${normalizedPrefix}/${normalizedSuffix}`;
}

function normalizePosixPath(filePath: string): string {
	return filePath.replace(/\\/g, "/");
}

function joinRelativeGlob(basePath: string | undefined, globPattern: string): string {
	if (!basePath || basePath === ".") return normalizePosixPath(globPattern).replace(/^\/+/, "");
	const normalizedBase = normalizePosixPath(basePath).replace(/\/+$/, "");
	const normalizedGlob = normalizePosixPath(globPattern).replace(/^\/+/, "");
	return `${normalizedBase}/${normalizedGlob}`;
}

function buildBraceUnion(patterns: string[]): string | undefined {
	const uniquePatterns = [...new Set(patterns.map(pattern => normalizePosixPath(pattern).trim()).filter(Boolean))];
	if (uniquePatterns.length === 0) return undefined;
	if (uniquePatterns.length === 1) return uniquePatterns[0];
	return `{${uniquePatterns.join(",")}}`;
}

// Comparison key for deciding whether two absolute paths denote the same search
// scope. A Windows drive letter is case-insensitive by OS guarantee, so `c:` and
// `C:` unify; every other component is compared exactly. Blanket-lowercasing
// would conflate distinct entries under a per-directory case-sensitive dir
// (FILE_CASE_SENSITIVE_DIR / WSL), collapsing `C:\repo\src` with `C:\repo\Src`.
function pathComparisonKey(component: string): string {
	return process.platform === "win32" ? component.replace(/^[a-zA-Z]:/, drive => drive.toLowerCase()) : component;
}

function findCommonBasePath(paths: string[]): string {
	if (paths.length === 0) return ".";
	let commonParts = path.resolve(paths[0]).split(path.sep);
	for (const candidatePath of paths.slice(1)) {
		const candidateParts = path.resolve(candidatePath).split(path.sep);
		let sharedCount = 0;
		const maxShared = Math.min(commonParts.length, candidateParts.length);
		while (
			sharedCount < maxShared &&
			pathComparisonKey(commonParts[sharedCount]!) === pathComparisonKey(candidateParts[sharedCount]!)
		) {
			sharedCount += 1;
		}
		commonParts = commonParts.slice(0, sharedCount);
	}
	if (commonParts.length === 0) {
		return path.parse(path.resolve(paths[0])).root;
	}
	const joined = commonParts.join(path.sep);
	return joined || path.parse(path.resolve(paths[0])).root;
}

function toScopeDisplay(items: string[], cwd: string, names?: ReadonlyMap<string, string>): string {
	return items
		.map(
			item =>
				names?.get(item) ??
				formatPathRelativeToCwd(item, cwd, {
					trailingSlash: item.endsWith("/") || item.endsWith("\\"),
				}),
		)
		.join(", ");
}

async function resolveSearchPathItems(
	pathItems: string[],
	cwd: string,
	filesystem: InternalUrlFilesystem,
	suffixGlob?: string,
	fanOutFileItems = false,
): Promise<ResolvedMultiSearchPath | undefined> {
	if (pathItems.length < 1) {
		return undefined;
	}

	const router = InternalUrlRouter.instance();
	const parsedItems = await Promise.all(
		pathItems.map(async item => {
			const parsedPath = await parseSearchPathPreferringLiteral(item, cwd);
			const absoluteBasePath = resolveSearchBase(parsedPath.basePath, cwd);
			const { type } = await filesystem.stat(absoluteBasePath);
			return { raw: item, parsedPath, absoluteBasePath, type, isUrl: router.canHandle(absoluteBasePath) };
		}),
	);

	const allExactFiles = !suffixGlob && parsedItems.every(item => !item.parsedPath.glob && item.type === "file");
	// One walk spans host paths only; every URL item is its own target.
	const hostItems = parsedItems.filter(item => !item.isUrl);
	const commonBasePath =
		hostItems.length > 0 ? findCommonBasePath(hostItems.map(item => item.absoluteBasePath)) : path.resolve(cwd);
	const combinedPatterns = hostItems.map(item => {
		const relativeBasePath = normalizePosixPath(path.relative(commonBasePath, item.absoluteBasePath)) || ".";
		if (item.parsedPath.glob) {
			const pathGlob = joinRelativeGlob(relativeBasePath, item.parsedPath.glob);
			return combineSearchGlobs(pathGlob, suffixGlob) ?? pathGlob;
		}
		if (suffixGlob) {
			const pathPrefix = relativeBasePath === "." ? undefined : relativeBasePath;
			return combineSearchGlobs(pathPrefix, suffixGlob) ?? suffixGlob;
		}
		if (item.type === "directory") {
			return joinRelativeGlob(relativeBasePath, "**/*");
		}
		return relativeBasePath === "." ? path.basename(item.absoluteBasePath) : relativeBasePath;
	});
	// A single walk rooted at the common ancestor is only safe when that
	// ancestor is itself one of the requested scopes (e.g. `.` + `src/foo.ts`):
	// the walk then covers exactly what the caller asked for. When the common
	// ancestor is an unrequested parent (`.` + `~/.gitconfig` → `$HOME`, or
	// disjoint trees → `/`), a collapsed walk traverses every unrelated sibling
	// under it — fan out into per-item targets so each scan stays bounded to a
	// requested path.
	// resolveToCwd returns absolute inputs verbatim (so the kernel, not a lexical
	// pass, resolves `..` across symlinks for real filesystem operations), while
	// findCommonBasePath and path.relative compare lexically via path.resolve. To
	// decide overlap on the same footing, canonicalize both sides here — this key
	// never reaches the filesystem, so lexical `..`/separator collapse is safe.
	// pathComparisonKey folds only the Windows drive letter, so a differently
	// cased drive cannot force a fan-out while distinct components stay distinct.
	const commonIsRequestedScope = hostItems.some(
		item => pathComparisonKey(path.resolve(item.absoluteBasePath)) === pathComparisonKey(commonBasePath),
	);
	// Walkers prune `.git` unconditionally and honor gitignore, so a plain-file
	// item folded into a directory walk's glob union (`.` + `.git/config`) can
	// silently never match. Callers that dedupe overlapping results opt in via
	// `fanOutFileItems` to get explicit file targets, which bypass the walker.
	const demotesFileItem =
		fanOutFileItems && !allExactFiles && parsedItems.some(item => !item.parsedPath.glob && item.type === "file");
	const targets =
		hostItems.length < parsedItems.length ||
		(parsedItems.length > 1 &&
			(!commonIsRequestedScope ||
				demotesFileItem ||
				(fanOutFileItems && parsedItems.some(item => item.parsedPath.glob))))
			? parsedItems.map(item => ({
					basePath: item.absoluteBasePath,
					glob: item.parsedPath.glob ? combineSearchGlobs(item.parsedPath.glob, suffixGlob) : suffixGlob,
					bareGlob: isBareSearchGlob(item.raw, item.parsedPath),
					isDirectory: item.type === "directory",
				}))
			: undefined;

	return {
		basePath: commonBasePath,
		glob: buildBraceUnion(combinedPatterns),
		scopePath: toScopeDisplay(pathItems, cwd),
		exactFilePaths: allExactFiles ? parsedItems.map(item => item.absoluteBasePath) : undefined,
		targets,
	};
}

export async function resolveExplicitSearchPaths(
	pathItems: string[],
	cwd: string,
	filesystem: InternalUrlFilesystem,
	suffixGlob?: string,
	fanOutFileItems = false,
): Promise<ResolvedMultiSearchPath | undefined> {
	return resolveSearchPathItems([...new Set(pathItems)], cwd, filesystem, suffixGlob, fanOutFileItems);
}

async function resolveFindPatternItems(
	patternItems: string[],
	cwd: string,
): Promise<ResolvedMultiFindPattern | undefined> {
	if (patternItems.length <= 1) {
		return undefined;
	}

	// Each path becomes its own walk root. Collapsing to a shared common ancestor
	// (and filtering with a brace-union glob) would force the walker to traverse
	// and stat every unrelated sibling under that ancestor — two paths under
	// $HOME would scan all of $HOME. The find tool fans these targets out in
	// parallel instead, so every scan stays bounded to exactly one requested path.
	const targets = patternItems.map(item => {
		const parsedPattern = parseFindPattern(item);
		return {
			basePath: resolveSearchBase(parsedPattern.basePath, cwd),
			globPattern: parsedPattern.globPattern,
			hasGlob: parsedPattern.hasGlob,
			directoryOnly: parsedPattern.directoryOnly,
		};
	});

	return {
		targets,
		scopePath: toScopeDisplay(patternItems, cwd),
	};
}

export async function resolveExplicitFindPatterns(
	patternItems: string[],
	cwd: string,
): Promise<ResolvedMultiFindPattern | undefined> {
	return resolveFindPatternItems([...new Set(patternItems)], cwd);
}

/**
 * Result of partitioning a list of user-supplied paths/globs into entries whose
 * base directory currently exists on disk versus those that do not.
 *
 * Used by multi-path tools (search, find, ast_grep, ast_edit) to tolerate one
 * or more missing entries in a multi-path call: the surviving entries should
 * still be searched, with the missing entries surfaced as a non-fatal warning.
 */
export interface PartitionedPaths {
	/** Raw input strings whose resolved base path exists. */
	valid: string[];
	/** Raw input strings whose resolved base path is missing (ENOENT). */
	missing: string[];
}

/**
 * Stat each input's base path concurrently; return entries split by existence.
 *
 * `splitter` is expected to be {@link parseFindPattern} or
 * {@link parseSearchPath}: both return a `basePath` field that this helper
 * resolves against `cwd` ({@link resolveSearchBase}) and stats through
 * `filesystem`. ENOENT is the only swallowed error — every other stat failure
 * (permission, IO, tier refusal, etc.) propagates so callers do not silently
 * skip paths that exist but are unreadable.
 *
 * Order of `valid` and `missing` follows the input order, so callers can rely
 * on `valid[0]` matching the first surviving user-supplied entry.
 */
export async function partitionExistingPaths(
	items: string[],
	cwd: string,
	splitter: (item: string) => { basePath: string },
	filesystem: InternalUrlFilesystem,
): Promise<PartitionedPaths> {
	const settled = await Promise.all(
		items.map(async item => {
			const { basePath } = splitter(item);
			try {
				await filesystem.stat(resolveSearchBase(basePath, cwd));
				return { item, exists: true } as const;
			} catch (err) {
				if (err instanceof UrlFsError && err.code === "ENOENT") return { item, exists: false } as const;
				throw err;
			}
		}),
	);
	const valid: string[] = [];
	const missing: string[] = [];
	for (const entry of settled) {
		if (entry.exists) valid.push(entry.item);
		else missing.push(entry.item);
	}
	return { valid, missing };
}

/**
 * Paths {@link resolveReadPath} tries, in order: the cwd-resolved path and its
 * shell-unescaped form, then each one's macOS filename variants (AM/PM narrow
 * no-break space, NFD, curly quote, NFD + curly quote).
 *
 * The variants apply on every platform: a file copied from macOS keeps its
 * NFD/curly bytes wherever it lands.
 */
function* readPathCandidates(resolved: string): Generator<string> {
	const shellEscapedVariant = tryShellEscapedPath(resolved);
	const baseCandidates = shellEscapedVariant !== resolved ? [resolved, shellEscapedVariant] : [resolved];
	yield* baseCandidates;
	for (const baseCandidate of baseCandidates) {
		const amPmVariant = tryMacOSScreenshotPath(baseCandidate);
		if (amPmVariant !== baseCandidate) yield amPmVariant;
		const nfdVariant = tryNFDVariant(baseCandidate);
		if (nfdVariant !== baseCandidate) yield nfdVariant;
		const curlyVariant = tryCurlyQuoteVariant(baseCandidate);
		if (curlyVariant !== baseCandidate) yield curlyVariant;
		// French macOS screenshots ("Capture d'écran") need both.
		const nfdCurlyVariant = tryCurlyQuoteVariant(nfdVariant);
		if (nfdCurlyVariant !== baseCandidate) yield nfdCurlyVariant;
	}
}

/**
 * Resolve a read target against `cwd` to the first of its
 * {@link readPathCandidates} that exists, or to the plain resolved path when
 * none does.
 *
 * Probes are async so an unresponsive filesystem (a hard NFS mount whose
 * server died) stalls this call, not the event loop and the TUI's input.
 */
export async function resolveReadPath(filePath: string, cwd: string): Promise<string> {
	const resolved = resolveToCwd(filePath, cwd);
	for (const candidate of readPathCandidates(resolved)) {
		if (await fileExists(candidate)) return candidate;
	}
	return resolved;
}

/** {@link resolveReadPath} for callers that cannot await; blocks the event loop on every probe. */
export function resolveReadPathSync(filePath: string, cwd: string): string {
	const resolved = resolveToCwd(filePath, cwd);
	for (const candidate of readPathCandidates(resolved)) {
		if (fileExistsSync(candidate)) return candidate;
	}
	return resolved;
}

const WORKSPACE_SUFFIX_TIMEOUT_MS = 5000;

function escapeGlobMetachars(value: string): string {
	return value.replace(/[*?[{]/g, "[$&]");
}

async function findUniqueWorkspaceSuffixWithGlob(
	rawPath: string,
	cwd: string,
	signal: AbortSignal | undefined,
	globImpl: typeof glob,
): Promise<{ absolutePath: string; displayPath: string } | null | undefined> {
	const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
	if (!normalized) return null;

	const timeoutSignal = AbortSignal.timeout(WORKSPACE_SUFFIX_TIMEOUT_MS);
	const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

	let matches: string[];
	try {
		const result = await globImpl({
			pattern: `**/${escapeGlobMetachars(normalized)}`,
			path: cwd,
			hidden: true,
			signal: combinedSignal,
			timeoutMs: WORKSPACE_SUFFIX_TIMEOUT_MS,
		});
		if (signal?.aborted) throw new ToolAbortError();
		matches = result.matches.map(match => match.path);
	} catch {
		if (signal?.aborted) throw new ToolAbortError();
		return undefined;
	}

	if (matches.length !== 1) return null;
	return {
		absolutePath: path.resolve(cwd, matches[0]),
		displayPath: matches[0],
	};
}

/**
 * Find a unique workspace entry whose trailing path matches a missing authored path.
 * Returns `null` for no match or ambiguity, `undefined` when the search timed out or failed.
 */
export async function findUniqueWorkspaceSuffix(
	rawPath: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ absolutePath: string; displayPath: string } | null | undefined> {
	return findUniqueWorkspaceSuffixWithGlob(rawPath, cwd, signal, glob);
}

/** Exercise the post-native cancellation boundary without a real filesystem walk. */
export async function findUniqueWorkspaceSuffixWithGlobForTest(
	rawPath: string,
	cwd: string,
	signal: AbortSignal | undefined,
	globImpl: typeof glob,
): Promise<{ absolutePath: string; displayPath: string } | null | undefined> {
	return findUniqueWorkspaceSuffixWithGlob(rawPath, cwd, signal, globImpl);
}

// =============================================================================
// Tool-scope resolution (search/ast tools)
// =============================================================================

/** Local file materialized from a readable external URL for shared tool-scope resolution. */
export interface ResolvedExternalSearchUrl {
	/** Absolute path of the file to search. */
	sourcePath: string;
	/** What results call the page: its URL without credentials, query or fragment. */
	name: string;
}

export interface ToolScopeOptions {
	/**
	 * Scope entries, already split by {@link expandDelimitedPathEntries}. They are
	 * not split again: a part of a `;` list must stay whole, or a missing
	 * `notes/ a.md` would turn into `notes/` + `a.md` once both exist (issue #23568).
	 */
	rawPaths: string[];
	cwd: string;
	/** Verb used in the "Cannot {action} …" errors for unreachable internal URLs and external URLs. */
	internalUrlAction: string;
	/** Filesystem every scope path resolves through; the native search must get its `shellFilesystem()`. */
	filesystem: InternalUrlFilesystem;
	/** Refuse internal URLs whose files tools may not write ({@link InternalUrlRouter.fileWritable}); rewrite tools. */
	fileWritableOnly?: boolean;
	/** Honor `exactFilePaths` from {@link resolveExplicitSearchPaths} (search-only). */
	surfaceExactFilePaths?: boolean;
	/** Fan plain-file entries out into per-target scans instead of folding them
	 * into a directory walk's glob union (search-only: the caller must dedupe
	 * matches from overlapping targets). */
	fanOutFileTargets?: boolean;
	/** Extra hint appended to "Path not found" when stat fails and the user supplied multiple paths. */
	multipathStatHint?: string;
	/** Resolve recovery advice only after a local lookup fails. */
	missingPathHint?: (paths: readonly string[]) => string;
	/** Materialize readable external URLs to local text files before scope derivation. */
	resolveExternalUrl?: (rawPath: string) => Promise<ResolvedExternalSearchUrl | undefined>;
}

export interface ToolScopeResolution {
	searchPath: string;
	scopePath: string;
	globFilter: string | undefined;
	bareGlob: boolean;
	isDirectory: boolean;
	multiTargets?: ResolvedSearchTarget[];
	exactFilePaths?: string[];
	missingPaths: string[];
	/** File each external URL entry was saved to. */
	urlFiles: Map<string, string>;
	/** Name results show for each file in `urlFiles`; these files must not mint editable anchors. */
	pageNames: Map<string, string>;
}

/** Approval tier for a search tool's raw `path` (or legacy `paths`) input: the highest scheme read tier named anywhere in it. */
export function searchPathTier(args: unknown): ToolTier {
	const raw = isRecord(args) ? (args.path ?? args.paths) : undefined;
	// The tools decode JSON-encoded arrays (`["ssh:\/\/host"]`) the same way before resolving.
	const entries =
		typeof raw === "string"
			? toPathList(raw)
			: Array.isArray(raw)
				? raw.filter(entry => typeof entry === "string")
				: [];
	// Substring scan over the raw entries: delimited lists are only split after approval.
	return InternalUrlRouter.instance().readTier(entries.join("\n"));
}

/**
 * Shared path-input pipeline for `search`, `ast_grep`, and `ast_edit`:
 *  1. normalize + reject empty paths,
 *  2. materialize external URLs; internal URLs stay URLs for the native search's filesystem,
 *  3. partition existing vs missing when multiple paths are supplied,
 *  4. derive a single search base path / glob, or a multi-target list,
 *  5. stat the resolved base path through `filesystem` so callers can branch on directory vs file scope.
 */
export async function resolveToolSearchScope(opts: ToolScopeOptions): Promise<ToolScopeResolution> {
	const { rawPaths: inputs, cwd, internalUrlAction } = opts;
	const rawPaths = inputs.map(normalizePathLikeInput);
	if (rawPaths.some(rawPath => rawPath.length === 0)) {
		throw new ToolError("Search scope entries must be non-empty paths or globs");
	}
	// Strict external-URL schemes. `file://` is intentionally absent: it has
	// local-path semantics (expandPath strips it downstream), so it flows through
	// the ordinary filesystem pipeline instead of the external-URL resolver.
	const strictExternalUrlRe = /^(?:https?|ftp|ws|wss):\/\//i;
	const internalRouter = InternalUrlRouter.instance();
	const resolvedPathInputs: string[] = [];
	const urlFiles = new Map<string, string>();
	/** The distinct files behind each URL name. */
	const filesByName = new Map<string, Set<string>>();
	for (const rawPath of rawPaths) {
		let externalUrl = strictExternalUrlRe.test(rawPath);
		if (!externalUrl && isReadableUrlPath(rawPath) && !hasGlobPathChars(rawPath)) {
			// Fuzzy spelling the read parser accepts (`www.host/…`, collapsed
			// `https:/host/…`). An existing local path wins over URL
			// interpretation so a directory literally named `www.foo` stays
			// searchable; only a definitive ENOENT/ENOTDIR flips to URL handling
			// (any other stat error means the path exists — let the local
			// pipeline surface it).
			try {
				await fs.promises.stat(resolveToCwd(rawPath, cwd));
			} catch (err) {
				externalUrl = isEnoent(err) || isEnotdir(err);
			}
		}
		if (externalUrl) {
			// One URL can be listed once per line range; it is fetched once.
			const fetched = urlFiles.get(rawPath);
			if (fetched !== undefined) {
				resolvedPathInputs.push(fetched);
				continue;
			}
			const resolved = await opts.resolveExternalUrl?.(rawPath);
			if (resolved) {
				resolvedPathInputs.push(resolved.sourcePath);
				urlFiles.set(rawPath, resolved.sourcePath);
				const files = filesByName.get(resolved.name);
				if (files) files.add(resolved.sourcePath);
				else filesByName.set(resolved.name, new Set([resolved.sourcePath]));
				continue;
			}
			// Resolver missing or declined (e.g. ftp/ws/wss): fail explicitly
			// instead of letting the local-path fallthrough surface a confusing
			// "Path not found" for a URL-shaped input.
			throw new ToolError(
				`Cannot ${internalUrlAction} external URL: ${rawPath}. Use \`read\` to fetch web content, then search the returned text.`,
			);
		}
		const internalUrl = internalRouter.normalize(rawPath);
		if (!internalRouter.canHandle(internalUrl)) {
			resolvedPathInputs.push(rawPath);
			continue;
		}
		if (opts.fileWritableOnly && !internalRouter.fileWritable(internalUrl)) {
			throw new ToolError(
				`Cannot ${internalUrlAction} ${rawPath}: ${extractUriScheme(internalUrl)}:// URLs are not editable files`,
			);
		}
		resolvedPathInputs.push(internalUrl);
	}

	const pageNames = new Map<string, string>();
	for (const [urlName, files] of filesByName) {
		let position = 0;
		for (const file of files) {
			position++;
			// Names leave out the query, so pages that differ only there are told apart by their order in the list.
			const name = files.size > 1 ? `${urlName} [${position} of ${files.size}]` : urlName;
			// URLs that redirect to one page share its file, and its matches carry every name.
			const sharedWith = pageNames.get(file);
			pageNames.set(file, sharedWith === undefined ? name : `${sharedWith}, ${name}`);
		}
	}

	let missingPaths: string[] = [];
	let effectivePaths = resolvedPathInputs;
	if (resolvedPathInputs.length > 1) {
		const partition = await partitionExistingPaths(resolvedPathInputs, cwd, parseSearchPath, opts.filesystem);
		if (partition.valid.length === 0) {
			const hint = opts.missingPathHint?.(partition.missing) ?? "";
			throw new ToolError(`Path not found: ${partition.missing.join(", ")}${hint}`);
		}
		effectivePaths = partition.valid;
		missingPaths = partition.missing;
	}

	let searchPath: string;
	let scopePath: string;
	let globFilter: string | undefined;
	let bareGlob = false;
	let multiTargets: ResolvedSearchTarget[] | undefined;
	let exactFilePaths: string[] | undefined;
	if (effectivePaths.length === 1) {
		const parsedPath = await parseSearchPathPreferringLiteral(effectivePaths[0] ?? ".", cwd);
		searchPath = resolveSearchBase(parsedPath.basePath, cwd);
		globFilter = parsedPath.glob;
		bareGlob = isBareSearchGlob(effectivePaths[0]!, parsedPath);
		scopePath = searchResultName(pageNames, searchPath) ?? formatPathRelativeToCwd(searchPath, cwd);
	} else {
		const multiSearchPath = await resolveExplicitSearchPaths(
			effectivePaths,
			cwd,
			opts.filesystem,
			undefined,
			opts.fanOutFileTargets === true,
		);
		if (!multiSearchPath) {
			throw new ToolError("`paths` must contain at least one path or glob");
		}
		searchPath = multiSearchPath.basePath;
		multiTargets = multiSearchPath.targets;
		if (opts.surfaceExactFilePaths) {
			exactFilePaths = multiSearchPath.exactFilePaths;
			globFilter = exactFilePaths || multiTargets ? undefined : multiSearchPath.glob;
		} else {
			globFilter = multiTargets ? undefined : multiSearchPath.glob;
		}
		scopePath =
			pageNames.size > 0 ? toScopeDisplay([...new Set(effectivePaths)], cwd, pageNames) : multiSearchPath.scopePath;
	}
	// Fanned-out targets are the walk roots; otherwise the single base is (for a
	// multi-path union it is itself one of the requested scopes).
	assertNotFilesystemRoot(multiTargets ? multiTargets.map(target => target.basePath) : [searchPath]);

	let isDirectory: boolean;
	try {
		isDirectory = (await opts.filesystem.stat(searchPath)).type === "directory";
	} catch (error) {
		// A URL failure carries its handler's diagnosis (`Not found: reviewer_9`).
		if (internalRouter.canHandle(searchPath)) {
			throw new ToolError(
				`Cannot ${internalUrlAction} ${searchPath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const hint = opts.multipathStatHint && rawPaths.length > 1 ? opts.multipathStatHint : "";
		throw new ToolError(`Path not found: ${scopePath}${hint}${opts.missingPathHint?.(effectivePaths) ?? ""}`);
	}

	return {
		searchPath,
		scopePath,
		globFilter,
		bareGlob,
		isDirectory,
		multiTargets,
		exactFilePaths,
		missingPaths,
		urlFiles,
		pageNames,
	};
}
