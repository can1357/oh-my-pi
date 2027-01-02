/**
 * How far one `@@` or magic edit payload reaches: every file it opens is in the repository of the first.
 *
 * The payload mixes its headers with file text in one string, so text the model copies out of an image, or
 * was talked into spelling, can hold a header the parser reads as another file to edit. The first
 * header precedes all file text and is the model's own choice; keeping the rest beside it stops such a row
 * from reaching the user's home or another project. Edits across repositories take one call each.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { resolveToCwd } from "../tools/path-utils";
import { ToolError } from "../tools/tool-errors";

const URL_TARGET = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(\/?)/i;

/**
 * `file` as the filesystem names it, as far as it exists: symlinks resolved, and on Windows the other
 * spellings of a name too (`GIT~1`, `.git.`, `.git::$INDEX_ALLOCATION`), which only the native call sees through.
 */
function realPath(file: string): string {
	try {
		return fs.realpathSync.native(file);
	} catch {
		const parent = path.dirname(file);
		return parent === file ? file : path.join(realPath(parent), path.basename(file));
	}
}

/**
 * Whether a path segment names a git directory. Windows APIs disagree on which other spellings reach it
 * (trailing dots and spaces, streams, short names), so there each counts.
 */
function namesGitDir(segment: string): boolean {
	const name = segment.toLowerCase();
	if (process.platform !== "win32") return name === ".git";
	return /^(?:\.git|git~\d+)[. ]*(?::.*)?$/.test(name);
}

/** The git directory `file` is in or names, if any. */
function gitDirOf(file: string): string | undefined {
	const segments = file.split(path.sep);
	const at = segments.findIndex(namesGitDir);
	return at === -1 ? undefined : segments.slice(0, at + 1).join(path.sep);
}

/**
 * Where `target` lives: its repository (one place with its linked worktrees), else `cwd` or its own
 * directory. A git directory is a place of its own, as its hooks run. A URL's place is its host, or its
 * scheme when it names a file alone (`local://a.md`).
 */
function placeOf(target: string, cwd: string): string {
	const url = URL_TARGET.exec(target);
	if (url) return url[3] ? url[1] + url[2] : url[1]!;
	const written = path.normalize(resolveToCwd(target, cwd));
	const file = realPath(written);
	const gitDir = gitDirOf(file) ?? gitDirOf(written);
	if (gitDir !== undefined) return gitDir;
	let dir = path.dirname(file);
	while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
	const root = vcs.repo(dir)?.primaryRoot();
	if (root) return realPath(root);
	const base = realPath(cwd);
	return file.startsWith(base + path.sep) ? base : path.dirname(file);
}

/**
 * Checks that all `targets` of one payload, in payload order, are in the same place as the first.
 * `header` names what opens a file in the payload, and `escape` how to write one as text.
 *
 * @throws ToolError naming those that are not.
 */
export function requireOnePlace(targets: readonly string[], cwd: string, header: string, escape: string): void {
	if (targets.length < 2) return;
	const place = placeOf(targets[0]!, cwd);
	const outside = targets.filter(target => placeOf(target, cwd) !== place);
	if (outside.length === 0) return;
	const names = outside.map(target => `\`${target}\``).join(", ");
	throw new ToolError(
		`Nothing was edited: ${names} ${outside.length === 1 ? "is" : "are"} outside the repository of \`${targets[0]}\`, the first file of this call. If you meant to edit ${outside.length === 1 ? "it" : "them"}, use a separate edit call. If a ${header} is file text you are writing, not a file to edit, ${escape}.`,
	);
}
