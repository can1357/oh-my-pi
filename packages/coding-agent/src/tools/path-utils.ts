import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import { extractUriScheme } from "../internal-urls/parse";
import { type LineRange } from "./line-ranges";
import { splitPathAndSel, isReadableUrlPath } from "./details/read";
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
import { parseArchivePathCandidates } from "@oh-my-pi/pi-utils/ar";
import {
	expandTilde,
	hasFsCode,
	isEnoent,
	isEnotdir,
	isRecord,
	isWsl,
	prompt,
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
 *   map to native drive paths (`C:\...`).
 * - Under WSL, pasted Windows drive paths (`C:\...`, `C:/...`) map to their
 *   `/mnt/<drive>/...` mount so the file resolves on the Linux side instead of
 *   being `path.resolve`d into a nonexistent path under cwd (issue #10426).
 */
export function normalizeWindowsDriveAliasPath(
	filePath: string,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (platform === "win32") return windowsDriveAliasPath(filePath) ?? filePath;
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
export function probeLiteralPathExistsSync(filePath: string, cwd: string): "exists" | "missing" | "unknown" {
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
export function splitPathAndSelPreferringLiteralSync(rawPath: string, cwd: string): { path: string; sel?: string } {
	const strict = splitPathAndSel(rawPath);
	if (strict.sel === undefined) return strict;
	const probe = probeLiteralPathExistsSync(rawPath, cwd);
	if (probe === "exists" || (probe === "unknown" && process.platform !== "win32")) return { path: rawPath };
	const unfolded = splitPathAndSel(rawPath, { foldListColons: false });
	if (unfolded.path !== strict.path && probeLiteralPathExistsSync(unfolded.path, cwd) === "exists") return unfolded;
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

export function formatPathRelativeToCwd(
	filePath: string,
	cwd: string,
	options: { trailingSlash?: boolean } = {},
): string {
	const resolvedCwd = path.resolve(cwd);
	const normalized = InternalUrlRouter.instance().normalize(filePath);
	if (isInternalUrlPath(normalized)) {
		return options.trailingSlash && !normalized.endsWith("/") ? `${normalized}/` : normalized;
	}
	const expanded = expandPath(normalized);
	const resolvedPath = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
	const relative = path.relative(resolvedCwd, resolvedPath);
	const isWithinCwd = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
	let displayPath = normalizePosixPath(isWithinCwd ? relative || "." : resolvedPath);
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

/** Split `entry` into normalized candidate parts for `mode`, or null when it is not a plausible split. */
function splitDelimitedCandidates(entry: string, mode: DelimitedPathSplitMode): string[] | null {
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
	return parts;
}

async function tryDelimitedPathSplit(
	entry: string,
	cwd: string,
	splitter: PathEntrySplitter,
	mode: DelimitedPathSplitMode,
	requirement: DelimitedResolveRequirement,
): Promise<string[] | null> {
	const parts = splitDelimitedCandidates(entry, mode);
	if (!parts) return null;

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

const MISSING_OR_INVALID_PATH_CODES = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL"]);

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
		return !(err instanceof UrlFsError && MISSING_OR_INVALID_PATH_CODES.has(err.code));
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
 * Split `text` on top-level `;`. Nesting (`()`/`[]`/`{}`) and `"..."` quotes are only
 * tracked after a `?` in the current segment so `;` inside `?q=...` jq expressions
 * stays intact without hiding `;` after a plain filename containing `[` (e.g. `draft[old.md;README.md`).
 */
function splitTopLevelSemicolons(text: string): string[] {
	const parts: string[] = [];
	let inQuery = false;
	let depth = 0;
	let quoted = false;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (!inQuery) {
			if (ch === "\\") {
				i++;
			} else if (ch === "?") {
				inQuery = true;
			} else if (ch === ";") {
				parts.push(text.slice(start, i));
				start = i + 1;
			}
			continue;
		}
		if (quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') quoted = false;
		} else if (ch === "\\") {
			i++;
		} else if (ch === '"') {
			quoted = true;
		} else if (ch === "(" || ch === "[" || ch === "{") {
			depth++;
		} else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) {
			depth--;
		} else if (ch === ";" && depth === 0) {
			parts.push(text.slice(start, i));
			start = i + 1;
			inQuery = false;
		}
	}
	parts.push(text.slice(start));
	return parts.map(normalizePathLikeInput).filter(part => part.length > 0);
}

/**
 * Whether `candidate` names an existing filesystem path. Missing/invalid-path errors are `"missing"`; any other
 * failure (`EACCES`, `EPERM`, `ELOOP`) is `"unknown"`. Never throws, so approval-time probing cannot fail a read.
 * Routed URLs are never filesystem paths: they report `"missing"` without being resolved.
 */
function pathExistsSync(
	candidate: string,
	cwd: string,
	isRoutedUrl: (part: string) => boolean,
): "exists" | "missing" | "unknown" {
	if (isRoutedUrl(candidate)) return "missing";
	try {
		fs.statSync(resolveToCwd(candidate, cwd));
		return "exists";
	} catch (err) {
		for (const code of MISSING_OR_INVALID_PATH_CODES) {
			if (hasFsCode(err, code)) return "missing";
		}
		return "unknown";
	}
}

/** ZIP-container documents followed by a `:member` part (`doc.docx:word/document.xml`); bare reads convert to text. Global (`/g`) regex: use with `matchAll` only, never `test`/`exec`, to avoid shared `lastIndex` state. */
export const ZIP_DOCUMENT_MEMBER_RE = /\.(?:docx|docm|dotx|xlsx|xlsm|pptx|pptm|odt|ods|odp|epub)(?=:)/gi;

/**
 * Whether `entry` is `archive.ext:member` (or `doc.docx:member`) for a container file that exists on disk. The
 * member segment must not be only a line selector (`a.zip:1-5` is a selector read, not a member; `a.zip:x.txt:2`
 * is member `x.txt` with a selector).
 */
function isExistingArchiveMemberSync(entry: string, cwd: string, isRoutedUrl: (part: string) => boolean): boolean {
	const candidates = parseArchivePathCandidates(entry);
	const normalized = entry.replace(/\\/g, "/");
	for (const match of normalized.matchAll(ZIP_DOCUMENT_MEMBER_RE)) {
		const end = (match.index ?? 0) + match[0].length;
		candidates.push({ archivePath: entry.slice(0, end), subPath: normalized.slice(end + 1) });
	}
	for (const { archivePath, subPath } of candidates) {
		if (archivePath === entry || subPath.length === 0) continue;
		const firstSegment = subPath.split(";", 1)[0];
		if (splitPathAndSel(`x:${firstSegment}`).path === "x") continue;
		if (pathExistsSync(archivePath, cwd, isRoutedUrl) === "exists") return true;
	}
	return false;
}

/**
 * Synchronous counterpart to {@link splitDelimitedPathEntry} for upfront
 * approval tier and cache-target calculation. Evaluates every candidate part
 * whenever a delimited string does not name an existing literal file, so
 * multi-path reads cannot hide `exec`-tier URIs (e.g. `ssh://`) or restricted
 * folders behind a benign prefix.
 */
export function splitDelimitedPathEntrySync(
	entry: string,
	cwd: string,
	isUrl?: (part: string) => boolean,
): string[] | null {
	const normalizedEntry = normalizePathLikeInput(entry);
	if (nextPathSeparator(normalizedEntry, "mixed") < 0) return null;
	if (/^file:\/\//i.test(normalizedEntry)) return null;
	const isRoutedUrl = (s: string): boolean => isInternalUrlPath(s) || Boolean(isUrl?.(s));
	const stripQuerySuffix = (part: string): string => {
		const qIdx = part.indexOf("?");
		return qIdx > 0 ? part.slice(0, qIdx) : part;
	};
	const partResolvesSync = (part: string): boolean => {
		if (isRoutedUrl(part)) return true;
		const peeled = splitPathAndSel(stripQuerySuffix(part)).path;
		return pathExistsSync(parseSearchPath(peeled).basePath, cwd, isRoutedUrl) === "exists";
	};
	const routedEntry = isRoutedUrl(normalizedEntry);
	const peeledEntry = splitPathAndSel(normalizedEntry).path;
	if (!routedEntry) {
		if (probeLiteralPathExistsSync(normalizedEntry, cwd) !== "missing") return null;
		if (peeledEntry !== normalizedEntry && probeLiteralPathExistsSync(peeledEntry, cwd) !== "missing") return null;
		const unfoldedPath = splitPathAndSel(normalizedEntry, { foldListColons: false }).path;
		if (unfoldedPath !== peeledEntry && probeLiteralPathExistsSync(unfoldedPath, cwd) !== "missing") return null;
	}
	if (normalizedEntry.includes(";")) {
		const parts = splitTopLevelSemicolons(normalizedEntry);
		// `bundle.zip:reports/a;b.txt` names one archive member: keep it whole unless every part is itself an archive member.
		if (
			!routedEntry &&
			normalizedEntry.includes(":") &&
			isExistingArchiveMemberSync(normalizedEntry, cwd, isRoutedUrl) &&
			!(parts.length >= 2 && parts.every(part => isExistingArchiveMemberSync(part, cwd, isRoutedUrl)))
		) {
			return null;
		}
		if (parts.length >= 2) {
			// Protect `;` inside URLs (`https://host/x;v=1`) and `?q=` queries unless every
			// part resolves to a routed URL or an existing non-glob file. Non-URL `;` lists
			// without a leading query split unconditionally so `existing.txt;missing.txt` works.
			const hasLeadingQuery = parts.slice(0, -1).some(part => !isRoutedUrl(part) && part.includes("?"));
			if (!routedEntry && !hasLeadingQuery) return parts;
			const everyUrlOrExisting = parts.every(part => {
				if (isRoutedUrl(part)) return true;
				const partPath = splitPathAndSel(stripQuerySuffix(part)).path;
				return !hasGlobPathChars(partPath) && probeLiteralPathExistsSync(partPath, cwd) === "exists";
			});
			return everyUrlOrExisting ? parts : null;
		}
	}
	if (routedEntry) return null;
	const queryBase = splitPathAndSel(stripQuerySuffix(normalizedEntry)).path;
	if (queryBase !== normalizedEntry && probeLiteralPathExistsSync(queryBase, cwd) !== "missing") return null;
	// An unreadable path (`"unknown"`) cannot be proven absent, so it stays whole like an existing one.
	if (
		!hasGlobPathChars(peeledEntry) &&
		pathExistsSync(parseSearchPath(peeledEntry).basePath, cwd, isRoutedUrl) !== "missing"
	) {
		return null;
	}
	for (const [mode, requirement] of [
		["comma", normalizedEntry.includes("?") ? "all" : "some"],
		["whitespace", "all"],
		["mixed", "all"],
	] as const) {
		const parts = splitDelimitedCandidates(normalizedEntry, mode) ?? [];
		if (parts.length < 2) continue;
		const valid = requirement === "all" ? parts.every(partResolvesSync) : parts.some(partResolvesSync);
		if (valid) return parts;
	}
	return null;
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

function toScopeDisplay(items: string[], cwd: string): string {
	return items
		.map(item =>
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

/** {@link resolveReadPath} for {@link probeLiteralPathExistsSync}; blocks the event loop on every probe. */
function resolveReadPathSync(filePath: string, cwd: string): string {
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
): Promise<{ absolutePath: string; displayPath: string } | null> {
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
		return null;
	}

	if (matches.length !== 1) return null;
	return {
		absolutePath: path.resolve(cwd, matches[0]),
		displayPath: matches[0],
	};
}

/**
 * Find a unique workspace entry whose trailing path matches a missing authored path.
 * Returns `null` for no match, ambiguity, timeout, or scan failure.
 */
export async function findUniqueWorkspaceSuffix(
	rawPath: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ absolutePath: string; displayPath: string } | null> {
	return findUniqueWorkspaceSuffixWithGlob(rawPath, cwd, signal, glob);
}

/** Exercise the post-native cancellation boundary without a real filesystem walk. */
export async function findUniqueWorkspaceSuffixWithGlobForTest(
	rawPath: string,
	cwd: string,
	signal: AbortSignal | undefined,
	globImpl: typeof glob,
): Promise<{ absolutePath: string; displayPath: string } | null> {
	return findUniqueWorkspaceSuffixWithGlob(rawPath, cwd, signal, globImpl);
}

// =============================================================================
// Tool-scope resolution (search/ast tools)
// =============================================================================

/** Local file materialized from a readable external URL for shared tool-scope resolution. */
export interface ResolvedExternalSearchUrl {
	/** Absolute or cwd-relative file path to search. */
	sourcePath: string;
	/** True when the materialized file must not mint editable anchors. */
	immutable?: boolean;
}

export interface ToolScopeOptions {
	rawPaths: string[];
	cwd: string;
	/** Verb used in the "Cannot {action} …" errors for unreachable internal URLs and external URLs. */
	internalUrlAction: string;
	/** Filesystem every scope path resolves through; the native search must get its `shellFilesystem()`. */
	filesystem: InternalUrlFilesystem;
	/** Collect absolute paths of immutable external materializations. */
	trackImmutableSources?: boolean;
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
	immutableSourcePaths: Set<string>;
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
	const normalizedRawPaths = inputs.map(normalizePathLikeInput);
	if (normalizedRawPaths.some(rawPath => rawPath.length === 0)) {
		throw new ToolError("Search scope entries must be non-empty paths or globs");
	}
	const rawPaths = await expandDelimitedPathEntries(normalizedRawPaths, cwd);
	if (rawPaths.some(rawPath => rawPath.length === 0)) {
		throw new ToolError("Search scope entries must be non-empty paths or globs");
	}
	// Strict external-URL schemes. `file://` is intentionally absent: it has
	// local-path semantics (expandPath strips it downstream), so it flows through
	// the ordinary filesystem pipeline instead of the external-URL resolver.
	const strictExternalUrlRe = /^(?:https?|ftp|ws|wss):\/\//i;
	const internalRouter = InternalUrlRouter.instance();
	const resolvedPathInputs: string[] = [];
	const immutableSourcePaths = new Set<string>();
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
			const resolved = opts.resolveExternalUrl ? await opts.resolveExternalUrl(rawPath) : undefined;
			if (resolved) {
				resolvedPathInputs.push(resolved.sourcePath);
				if (opts.trackImmutableSources && resolved.immutable) {
					immutableSourcePaths.add(path.resolve(resolved.sourcePath));
				}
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

	let missingPaths: string[] = [];
	let effectivePaths = resolvedPathInputs;
	if (resolvedPathInputs.length > 1) {
		const partition = await partitionExistingPaths(resolvedPathInputs, cwd, parseSearchPath, opts.filesystem);
		if (partition.valid.length === 0) {
			throw new ToolError(`Path not found: ${partition.missing.join(", ")}`);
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
		scopePath = formatPathRelativeToCwd(searchPath, cwd);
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
		scopePath = multiSearchPath.scopePath;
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
		throw new ToolError(`Path not found: ${scopePath}${hint}`);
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
		immutableSourcePaths,
	};
}
