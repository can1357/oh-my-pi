/**
 * Read-only Git questions about one worktree, on this machine through the native VCS layer or on an
 * SSH host through its `git`. Nothing here fetches or takes a lock.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type VcsDiffOptions, type VcsGitRepo, VcsTreeNodeKind } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorMessage, isEacces, isEnoent, isEnotdir, ptree } from "@oh-my-pi/pi-utils";
import { formatTextPatch } from "../../commit/selective/patch";
import { EMPTY_TREE } from "../../internal-urls/git-protocol";
import type { SSHConnectionTarget } from "../../ssh/connection-manager";
import { runRemoteCommand } from "../../ssh/file-transfer";
import { parseGitDiffSectionPaths, splitPatchSections } from "../../utils/git-diff-paths";
import { quotePosixArgument } from "../../utils/shell-quote";
import type { ChangedFile, ChangeScope, SessionCommit } from "./types";

/** Files with more bytes, on this machine counting both sides together, are listed without content. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/**
 * Context that keeps both whole sides of a file in its diff: each line takes at least one byte. The
 * change journal keeps no longer contents either.
 */
export const WHOLE_FILE_CONTEXT = MAX_FILE_BYTES;
/** One listing or diff may not render more than this. */
const MAX_PATCH_BYTES = 64 * 1024 * 1024;
/** Commits looked at, newest first. */
const MAX_COMMITS = 1000;
/** Commits listed on a host, and for a branch that no remote default branch bounds. */
const UNBOUNDED_COMMITS = 100;
const REMOTE_TIMEOUT_MS = 30_000;
/** {@link EMPTY_TREE} of a repository with SHA-256 ids. */
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
/** Remote exit statuses the scripts below reserve (sysexits range). */
const NO_DEFAULT_BRANCH_EXIT = 64;

/**
 * Where the default branch of a remote is looked up; the first that exists counts. After the remote
 * renamed that branch, `HEAD` still names the old one.
 */
const DEFAULT_BRANCHES = ["origin/HEAD", "upstream/HEAD", "origin/main", "origin/master"];
const NOT_A_REPOSITORY_EXIT = 65;
const MISSING_DIRECTORY_EXIT = 66;
const NO_COMMON_COMMIT_EXIT = 67;
const NO_DEFAULT_BRANCH =
	"No default branch of a remote is known here, so there is nothing to compare the branch with.";
const NO_COMMON_COMMIT =
	"The branch and the remote's default branch have no commit in common here, as in a shallow clone, so there is nothing to compare the branch with.";

const UNREADABLE_NAME = "The name of this file is not valid UTF-8, so its text cannot be looked up.";
const MISSING_OBJECTS =
	"This repository lacks Git objects needed here, as a partial clone does, and this view does not fetch them.";

/** How Git and the native diff report a clean filter that fails; a missing `process` program only hangs up. */
const FILTER_FAILURE =
	/^git diff filter: |Failed to convert new resource|Could not convert worktree file to Git format|: clean filter '.+' failed$|the remote end hung up unexpectedly$|^fatal: protocol error: /m;

/** How the native diff reports a tracked path it cannot reach, as below a folder without permission to enter it. */
const UNREACHABLE_FAILURE =
	/Could not read metadata for worktree path|Could not access worktree path|Could not determine status for submodule at|Failed to obtain attributes for/;

/** Files compared at once when the diff of all fails or is too large. */
const COMPARED_AT_ONCE = 500;

/** How this view compares on this machine, whatever the user's settings are. */
const COMPARISON: VcsDiffOptions = {
	literalPaths: true,
	fixedRenames: true,
	maxInputBytes: MAX_FILE_BYTES,
	skipLargeFiles: true,
};

const isFilterFailure = (error: unknown): boolean => FILTER_FAILURE.test(errorMessage(error));
const isUnreachableFailure = (error: unknown): boolean => UNREACHABLE_FAILURE.test(errorMessage(error));
/** Whether a comparison failed over single files, so that it succeeds without them. */
const isFileFailure = (error: unknown): boolean => isFilterFailure(error) || isUnreachableFailure(error);
const isTooLarge = (error: unknown): boolean => vcs.isVcsError(error) && error.code === "OutputTooLarge";

/** Options that keep Git from running `drivers`. */
function withoutFilters(drivers: Iterable<string>): string {
	return Array.from(drivers, driver =>
		["clean=", "process=", "required=false"].map(off => `-c ${quoteName(`filter.${driver}.${off}`)}`).join(" "),
	).join(" ");
}

export type GitScope = Exclude<ChangeScope, "session">;

/** Names `scope` among the scopes of one worktree. */
export function scopeKey(scope: GitScope): string {
	return typeof scope === "string" ? scope : scope.commit;
}

export interface GitListing {
	files: ChangedFile[];
	/** Paths whose patch does not come from Git's diff of the scope: untracked ones and those it cannot show. */
	direct: Set<string>;
}

export interface GitHistory {
	/** Newest first. */
	commits: SessionCommit[];
	/** Commits since the branch left the remote's default branch; absent where that was not asked. */
	branch?: Set<string>;
}

export interface GitSource {
	list(scope: GitScope, signal: AbortSignal): Promise<GitListing>;
	/** Whole-context patch of a file `list` returned. */
	patch(scope: GitScope, file: ChangedFile, direct: boolean, signal: AbortSignal): Promise<string>;
	history(signal: AbortSignal): Promise<GitHistory>;
}

/** Added and removed lines of a one-file patch. */
export function countPatchLines(patch: string): { added: number; removed: number } {
	const counts = { added: 0, removed: 0 };
	// File headers come before the first hunk; inside hunks every content line has its prefix.
	let at = patch.startsWith("@@") ? 0 : patch.indexOf("\n@@") + 1 || -1;
	while (at !== -1 && at < patch.length) {
		if (patch[at] === "+") counts.added++;
		else if (patch[at] === "-") counts.removed++;
		at = patch.indexOf("\n", at) + 1 || -1;
	}
	return counts;
}

function parsePatch(patch: string): ChangedFile[] {
	const files = new Map<string, ChangedFile>();
	for (const section of splitPatchSections(patch)) {
		const { oldPath, newPath } = parseGitDiffSectionPaths(section);
		const file = newPath ?? oldPath;
		if (file === undefined) continue;
		const renamed = oldPath !== undefined && newPath !== undefined && oldPath !== newPath;
		// Without a hunk, the section itself says why.
		const [, binary, large] = section.includes("\n@@")
			? []
			: (/^(?:(Binary files )|(File .* exceeds input diff limit))/m.exec(section) ?? []);
		const contentMissing = binary ? "binary" : large ? "too large" : undefined;
		const counts = countPatchLines(section);
		const known = files.get(file);
		if (known) {
			// Git splits a file that became a link or a submodule, or the reverse, into a removal and an addition.
			known.status = "modified";
			known.added += counts.added;
			known.removed += counts.removed;
			if (contentMissing) known.contentMissing ??= contentMissing;
			// Nor does Git count the lines of the other side then.
			if (known.contentMissing) known.added = known.removed = 0;
			continue;
		}
		files.set(file, {
			path: file,
			...(renamed ? { oldPath } : {}),
			status: renamed ? "renamed" : oldPath === undefined ? "added" : newPath === undefined ? "deleted" : "modified",
			...counts,
			agents: [],
			...(contentMissing ? { contentMissing } : {}),
		});
	}
	return [...files.values()];
}

/** The sections of `patch` that change `file`. */
function sectionsOf(patch: string, file: string): string {
	return splitPatchSections(patch)
		.filter(section => {
			const { oldPath, newPath } = parseGitDiffSectionPaths(section);
			return (newPath ?? oldPath) === file;
		})
		.join("");
}

function commitId(scope: { commit: string }): string {
	if (!/^[0-9a-f]{7,64}$/.test(scope.commit)) throw new Error(`Not a commit id: ${scope.commit}`);
	return scope.commit;
}

interface StatusEntry {
	/** Two letters as `git status --porcelain` prints them: the index, then the worktree. */
	code: string;
	path: string;
	/** Path before a rename. */
	oldPath?: string;
}

const isUnmerged = (code: string): boolean => code.includes("U") || code === "AA" || code === "DD";

/** Entries of `git status --porcelain -z`. */
function parseStatus(status: string): StatusEntry[] {
	const fields = status.split("\0");
	const entries: StatusEntry[] = [];
	for (let at = 0; at < fields.length; at++) {
		const field = fields[at];
		if (field === "") continue;
		const code = field.slice(0, 2);
		entries.push({ code, path: field.slice(3), ...(/[RC]/.test(code) ? { oldPath: fields[++at] } : {}) });
	}
	return entries;
}

/** Where Git sees a file: what is ignored, or stands below another file or a link, is not on disk for it. */
interface PathState {
	atHead: boolean;
	inIndex: boolean;
	/** Whether a file is there now, or a link or nested repository; a folder is not. */
	onDisk: boolean;
	/** Status letters of a tracked path. */
	code?: string;
	/** Path before a rename. */
	oldPath?: string;
}

function pathStates(entries: readonly StatusEntry[]): Map<string, PathState> {
	const states = new Map<string, PathState>();
	const stateOf = (file: string): PathState => {
		const known = states.get(file);
		if (known) return known;
		const state = { atHead: false, inIndex: false, onDisk: false };
		states.set(file, state);
		return state;
	};
	for (const { code, path: file, oldPath } of entries) {
		const state = stateOf(file);
		if (code === "??") {
			state.onDisk = true;
			continue;
		}
		const unmerged = isUnmerged(code);
		Object.assign(state, { code, oldPath });
		// A file removed from the index can be announced to it again, which Git may also pair as a rename.
		state.inIndex = unmerged || code[0] !== "D" || /[ARC]/.test(code[1]);
		state.atHead ||= unmerged || !/^(?:[ARC]| [ARC])/.test(code);
		state.onDisk ||= state.inIndex && (unmerged || code[1] !== "D");
	}
	for (const { code, oldPath } of entries) {
		if (oldPath === undefined || code.includes("C")) continue;
		const known = states.has(oldPath);
		const state = stateOf(oldPath);
		if (code[0] === "R") state.atHead = true;
		else {
			// The rename is not staged: the index still has the old name.
			if (!known) state.atHead = true;
			Object.assign(state, { inIndex: true, onDisk: false });
		}
	}
	return states;
}

/** Whether Git no longer tracks a file of HEAD that is still there: it is compared with HEAD as it is on disk. */
const isReleased = ({ atHead, inIndex, onDisk }: PathState): boolean => atHead && !inIndex && onDisk;

const namesOf = ({ path: file, oldPath }: Pick<StatusEntry, "path" | "oldPath">): string[] =>
	oldPath === undefined ? [file] : [file, oldPath];

/** Entries that name a path in common, as a rename and a new file under the old name do, belong together. */
function joined(entries: readonly StatusEntry[]): StatusEntry[][] {
	const groups = new Set<StatusEntry[]>();
	const groupOf = new Map<string, StatusEntry[]>();
	for (const entry of entries) {
		const known = new Set(namesOf(entry).flatMap(name => (groupOf.has(name) ? [groupOf.get(name)!] : [])));
		const group = [...known].flat();
		group.push(entry);
		for (const part of known) groups.delete(part);
		groups.add(group);
		for (const name of group.flatMap(namesOf)) groupOf.set(name, group);
	}
	return [...groups];
}

function hasParentIn(file: string, paths: ReadonlySet<string>): boolean {
	for (let at = file.indexOf("/"); at !== -1; at = file.indexOf("/", at + 1))
		if (paths.has(file.slice(0, at))) return true;
	return false;
}

function nestedPaths(files: readonly string[]): string[] {
	const paths = new Set(files);
	return [...paths].filter(file => hasParentIn(file, paths));
}

/** Those of `nested` that Git also compares when asked for `files`, as a path stands for all below it too. */
function below(files: readonly string[], nested: readonly string[]): string[] {
	const asked = new Set(files);
	return nested.filter(file => !asked.has(file) && hasParentIn(file, asked));
}

/** One side of a file: its text, why that cannot be shown, or `null` without a file. */
type Side = { text: string } | NonNullable<ChangedFile["contentMissing"]> | null;

function sideOf(bytes: Uint8Array): Side {
	const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
	return text.includes("\0") ? "binary" : { text };
}

const isText = (side: Side): side is { text: string } => side !== null && typeof side === "object";

/** Whole-file patch between two sides; empty when nothing differs or a side cannot be shown. */
function directPatch(file: string, oldPath: string | undefined, before: Side, after: Side): string {
	if (typeof before === "string" || typeof after === "string") return "";
	const state = (side: { text: string } | null) => side && { text: side.text, mode: "100644" as const };
	return formatTextPatch(file, state(before), state(after), {
		oldPath: before && after ? oldPath : undefined,
		context: WHOLE_FILE_CONTEXT,
	});
}

export class LocalGit implements GitSource {
	readonly #repo: VcsGitRepo;
	readonly #root: string;
	/** By scope, changed files below a path that is itself changed, as when a folder took the place of a file. */
	readonly #nested = new Map<string, readonly string[]>();

	constructor(repo: VcsGitRepo) {
		this.#repo = repo;
		this.#root = repo.info().repoRoot;
	}

	async list(scope: GitScope, signal: AbortSignal): Promise<GitListing> {
		const range = await this.#range(scope, signal);
		if (scope !== "uncommitted") {
			const { files } = await this.#compare({ ...range, context: 0 }, () => this.#changed(range, signal), signal);
			this.#nested.set(scopeKey(scope), nestedPaths(files.flatMap(namesOf)));
			return { files, direct: new Set() };
		}
		// The native diff leaves out conflicts and changed submodules, and fails on a
		// file it cannot read, so the status says which paths there are.
		const entries = await this.#status(signal);
		this.#nested.set(scope, nestedPaths(entries.filter(entry => entry.code !== "??").flatMap(namesOf)));
		const states = pathStates(entries);
		const avoided = new Set<string>();
		for (const [file, state] of states) {
			signal.throwIfAborted();
			const { code, oldPath } = state;
			if (code === undefined || (!isUnmerged(code) && (await this.#isDiffable(code, file)))) continue;
			avoided.add(file);
			if (oldPath !== undefined) avoided.add(oldPath);
		}
		// Leaving out a path leaves out all below it.
		for (let known = -1; known !== avoided.size;) {
			known = avoided.size;
			for (const entry of entries) {
				const names = namesOf(entry);
				if (entry.code !== "??" && names.some(file => avoided.has(file) || hasParentIn(file, avoided)))
					for (const file of names) avoided.add(file);
			}
		}
		const compared = await this.#compare(
			{ ...range, exclude: [...avoided], context: 0 },
			async () => entries,
			signal,
			states,
		);
		const { failed, unreachable } = compared;
		for (const file of unreachable) avoided.add(file);
		// The native diff takes a file that Git no longer tracks for a deleted one.
		const files = compared.files.filter(file => {
			const state = states.get(file.path);
			return state === undefined || !isReleased(state);
		});
		for (const file of files) {
			// The native layer looks for the damaged name on disk, and takes the file for an empty one.
			if (file.status === "deleted" || !file.path.includes("\ufffd")) continue;
			if ((await this.#diskSide(file.path)) === "unreadable")
				Object.assign(file, { added: 0, removed: 0, contentMissing: "unreadable" });
		}
		const listed = new Set(files.map(file => file.path));
		// Old names of files that are there under the new one, for the status or only for the diff.
		const moved = new Set(
			[...states.values(), ...files].map(entry => ("onDisk" in entry && !entry.onDisk ? undefined : entry.oldPath)),
		);
		const direct = new Set<string>();
		for (const [file, state] of states) {
			const { atHead, onDisk } = state;
			if (listed.has(file) || (!onDisk && moved.has(file))) continue;
			// What was renamed and then deleted is the deletion of the old name, which has its own state.
			const oldPath = onDisk ? state.oldPath : undefined;
			signal.throwIfAborted();
			if (failed.has(file)) {
				files.push({
					path: file,
					...(oldPath !== undefined ? { oldPath } : {}),
					status: oldPath !== undefined ? "renamed" : atHead ? "modified" : "added",
					added: 0,
					removed: 0,
					agents: [],
					contentMissing: "unreadable",
				});
				continue;
			}
			const deleted = atHead && !onDisk;
			if (state.inIndex && !deleted && !avoided.has(file)) {
				// Without a diff it is a changed submodule, or was undone since it was staged.
				if (await this.#isFolder(file))
					files.push({
						path: file,
						status: "modified",
						added: 0,
						removed: 0,
						agents: [],
						contentMissing: "not a file",
					});
				continue;
			}
			const { before, after } = await this.#sides(file, oldPath, !onDisk, signal);
			if (before === null && after === null && !(state.code !== undefined && isUnmerged(state.code))) continue;
			const patch = directPatch(file, oldPath, before, after);
			direct.add(file);
			const contentMissing = [before, after].find(side => typeof side === "string");
			files.push({
				path: file,
				...(oldPath !== undefined && before !== null && after !== null ? { oldPath } : {}),
				status:
					before === null && after !== null
						? "added"
						: before !== null && after === null
							? "deleted"
							: oldPath !== undefined
								? "renamed"
								: "modified",
				...countPatchLines(patch),
				agents: [],
				...(contentMissing ? { contentMissing } : {}),
			});
		}
		return { files, direct };
	}

	async patch(scope: GitScope, file: ChangedFile, direct: boolean, signal: AbortSignal): Promise<string> {
		if (direct) {
			const { before, after } = await this.#sides(file.path, file.oldPath, file.status === "deleted", signal);
			return directPatch(file.path, file.oldPath, before, after);
		}
		const files = namesOf(file);
		const range = await this.#range(scope, signal);
		const exclude = below(files, this.#nested.get(scopeKey(scope)) ?? []);
		const options = { ...range, files, exclude, context: WHOLE_FILE_CONTEXT };
		const patch = sectionsOf(await this.#diff(options, signal), file.path);
		// The native layer replaces what is not UTF-8 in a name, which then names no file.
		if (patch === "" && file.path.includes("\ufffd")) throw new Error(UNREADABLE_NAME);
		return patch;
	}

	async history(signal: AbortSignal): Promise<GitHistory> {
		const { base } = await this.#branchBase(signal);
		const [log, branch] = await Promise.all([
			this.#repo.logCommits({ limit: MAX_COMMITS }, signal),
			base ? this.#repo.revListRange(base, "HEAD", signal) : undefined,
		]);
		return {
			commits: log.map(({ sha, subject, date }) => ({ id: sha, subject, time: Date.parse(date) })),
			branch: new Set(branch ?? log.slice(0, UNBOUNDED_COMMITS).map(entry => entry.sha)),
		};
	}

	/** What `git status` names. Where a filter fails, also files under others that were only touched. */
	async #status(signal: AbortSignal): Promise<StatusEntry[]> {
		const options = { untracked: "all", nulTerminated: true, fixedRenames: true };
		try {
			return parseStatus(await this.#repo.statusPorcelain(options, signal));
		} catch (error) {
			if (!isFilterFailure(error)) throw error;
			return parseStatus(await this.#repo.statusPorcelain({ ...options, withoutFilters: true }, signal));
		}
	}

	/** Paths that differ between the two commits of `range`; their lines are not counted. */
	async #changed(range: VcsDiffOptions, signal: AbortSignal): Promise<StatusEntry[]> {
		const changed = await this.#repo.numstat({ ...COMPARISON, ...range, maxInputBytes: 0 }, signal);
		return changed.map(({ path: file, oldPath }) => ({ code: "M ", path: file, oldPath }));
	}

	/**
	 * The files that differ, and those of `entries` the diff cannot compare, as their filter fails
	 * (`failed`) or a path of theirs is out of reach. `entries` is asked only when one diff cannot show
	 * all files, or shows one that `named` lacks: the status leaves out what it cannot reach, which
	 * Git's diff takes for deleted.
	 */
	async #compare(
		options: VcsDiffOptions,
		entries: () => Promise<readonly StatusEntry[]>,
		signal: AbortSignal,
		named?: ReadonlyMap<string, unknown>,
	): Promise<{ files: ChangedFile[]; failed: Set<string>; unreachable: Set<string> }> {
		const failed = new Set<string>();
		const unreachable = new Set<string>();
		try {
			const files = parsePatch(await this.#diff(options, signal));
			if (!named || files.flatMap(namesOf).every(name => named.has(name))) return { files, failed, unreachable };
		} catch (error) {
			if (!isFileFailure(error) && !isTooLarge(error)) throw error;
		}
		const avoided = new Set(options.exclude);
		const compared = (await entries()).filter(entry => entry.code !== "??" && !avoided.has(entry.path));
		const nested = nestedPaths(compared.flatMap(namesOf));
		// The native layer replaces what is not UTF-8 in a name, which then cannot be asked for.
		const [damaged, intact] = [true, false].map(wanted =>
			compared.filter(entry => namesOf(entry).some(name => name.includes("\ufffd")) === wanted),
		);
		const files: ChangedFile[] = [];
		const compare = async (part: readonly StatusEntry[][], context = options.context): Promise<void> => {
			const names = part.flat().flatMap(namesOf);
			const exclude = [...avoided, ...below(names, nested)];
			try {
				files.push(...parsePatch(await this.#diff({ ...options, files: names, exclude, context }, signal)));
			} catch (error) {
				const tooLarge = isTooLarge(error);
				if (!tooLarge && !isFileFailure(error)) throw error;
				if (part.length > 1) {
					const middle = part.length >> 1;
					await compare(part.slice(0, middle), context);
					await compare(part.slice(middle), context);
				} else if (tooLarge && context !== WHOLE_FILE_CONTEXT) {
					// The headers of many small hunks can take more than the text; in one hunk a file fits.
					await compare(part, WHOLE_FILE_CONTEXT);
				} else if (part[0].length > 1) {
					// Only what it fails on is lost, not a file that shares a name with it.
					for (const { code, path: file } of part[0]) await compare([[{ code, path: file }]], context);
				} else if (tooLarge) throw error;
				else (isUnreachableFailure(error) ? unreachable : failed).add(part[0][0].path);
			}
		};
		const tracked = joined(intact);
		for (let at = 0; at < tracked.length; at += COMPARED_AT_ONCE)
			await compare(tracked.slice(at, at + COMPARED_AT_ONCE));
		if (damaged.length > 0) {
			// Leaving out a path would leave out a damaged one below it too.
			const others = new Set(intact.flatMap(namesOf));
			for (const name of damaged.flatMap(namesOf))
				for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1))
					others.delete(name.slice(0, at));
			const rest = { ...options, exclude: [...avoided, ...others] };
			try {
				const patch = await this.#diff(rest, signal).catch(error => {
					if (!isTooLarge(error)) throw error;
					// They cannot be split up: without their text they are all listed.
					return this.#diff({ ...rest, maxInputBytes: 0 }, signal);
				});
				files.push(...parsePatch(patch).filter(file => namesOf(file).some(name => name.includes("\ufffd"))));
			} catch (error) {
				if (!isFileFailure(error)) throw error;
				for (const entry of damaged) failed.add(entry.path);
			}
		}
		return { files, failed, unreachable };
	}

	async #diff(options: VcsDiffOptions, signal: AbortSignal): Promise<string> {
		try {
			return await this.#repo.diffText({ ...COMPARISON, ...options, maxBytes: MAX_PATCH_BYTES }, signal);
		} catch (error) {
			// The new side is a stored object only between two revisions, else a file on disk.
			const side = options.head === undefined ? "old" : "(?:old|new)";
			if (!new RegExp(`Failed to convert ${side} resource`).test(errorMessage(error))) throw error;
			throw new Error(MISSING_OBJECTS, { cause: error });
		}
	}

	async #range(scope: GitScope, signal: AbortSignal): Promise<VcsDiffOptions> {
		if (scope === "uncommitted") {
			if (await this.#repo.headSha(signal)) return { base: "HEAD" };
			// Before the first commit everything tracked is new.
			const format = await this.#repo.configGet("extensions.objectFormat", signal);
			return { base: format === "sha256" ? EMPTY_TREE_SHA256 : EMPTY_TREE };
		}
		if (scope === "branch") {
			const { defaultBranch, base } = await this.#branchBase(signal);
			if (!base) throw new Error(defaultBranch ? NO_COMMON_COMMIT : NO_DEFAULT_BRANCH);
			return { base, head: "HEAD" };
		}
		const head = commitId(scope);
		const { sha, parents } = await this.#repo.commitDetails(head, signal);
		return { base: (await this.#isCutOff(sha)) ? undefined : parents[0], head };
	}

	/** Whether a shallow clone ends at `commit`, whose parents Git then does not have. */
	async #isCutOff(commit: string): Promise<boolean> {
		try {
			return (await Bun.file(path.join(this.#repo.info().commonDir, "shallow")).text()).split("\n").includes(commit);
		} catch (error) {
			if (isEnoent(error)) return false;
			throw error;
		}
	}

	/** The remote's default branch, and its merge base with HEAD; either can be missing. */
	async #branchBase(signal: AbortSignal): Promise<{ defaultBranch?: string; base?: string }> {
		for (const candidate of DEFAULT_BRANCHES) {
			const defaultBranch = `refs/remotes/${candidate}`;
			if (!(await this.#repo.refExists(defaultBranch, signal))) continue;
			// Before its first commit a branch shares none.
			if (!(await this.#repo.headSha(signal))) return { defaultBranch };
			const base = await this.#repo.mergeBase(defaultBranch, "HEAD", signal);
			return { defaultBranch, base: base ?? undefined };
		}
		return {};
	}

	/** Whether the native diff can read what `code` says is in the worktree; one path it cannot fails it. */
	async #isDiffable(code: string, file: string): Promise<boolean> {
		if (code === "D ") return true;
		const absolute = path.join(this.#root, file);
		try {
			const stat = await fs.lstat(absolute);
			if (code[1] === " ") return true;
			// A folder, or a path through a linked one, stands where the file was.
			if (code[1] === "D") return false;
			if (stat.isFile()) await fs.access(absolute, fs.constants.R_OK);
			// A directory is a submodule, unless it stands where a file was.
			return stat.isFile() || stat.isSymbolicLink() || (stat.isDirectory() && code[1] !== "T");
		} catch (error) {
			// What was staged before its folder was locked is out of reach, though the status names no change on disk.
			return code[1] === " " ? !isEacces(error) : isEnoent(error);
		}
	}

	async #isFolder(file: string): Promise<boolean> {
		const stat = await fs.lstat(path.join(this.#root, file)).catch(() => undefined);
		return stat?.isDirectory() ?? false;
	}

	/** `file` at HEAD and on disk; `gone` says that whatever is there now is another file. */
	async #sides(
		file: string,
		oldPath: string | undefined,
		gone: boolean,
		signal: AbortSignal,
	): Promise<{ before: Side; after: Side }> {
		const before = await this.#headSide(oldPath ?? file, signal);
		const after = gone ? null : await this.#diskSide(file);
		// Git stores LF where it checks out CRLF.
		if (isText(before) && isText(after) && after.text.includes("\r\n") && !before.text.includes("\r\n")) {
			const convert = await this.#repo.configGet("core.autocrlf", signal);
			if (convert === "true" || convert === "input")
				return { before, after: { text: after.text.replaceAll("\r\n", "\n") } };
		}
		return { before, after };
	}

	async #headSide(file: string, signal: AbortSignal): Promise<Side> {
		// Git ends the name of an untracked repository with a slash.
		if (file.endsWith("/") || !(await this.#repo.headSha(signal))) return null;
		const entry = await this.#repo.treeEntryInfo("HEAD", file, signal);
		if (!entry || entry.kind === VcsTreeNodeKind.Tree) return null;
		if (entry.kind !== VcsTreeNodeKind.Blob) return "not a file";
		if (entry.size > MAX_FILE_BYTES) return "too large";
		return sideOf((await this.#repo.readTreeBlob("HEAD", file, undefined, signal)).data);
	}

	async #diskSide(file: string): Promise<Side> {
		const absolute = path.join(this.#root, file);
		try {
			const stat = await fs.lstat(absolute);
			if (!stat.isFile()) return "not a file";
			return stat.size > MAX_FILE_BYTES ? "too large" : sideOf(await fs.readFile(absolute));
		} catch (error) {
			const absent = isEnoent(error) || isEnotdir(error);
			// A name that is not UTF-8 arrives damaged: the file is there, but not under this name.
			return absent && !file.includes("\ufffd") ? null : "unreadable";
		}
	}
}

// With `autoRefreshIndex` it rewrites the index and runs a hook; without, it lists files that were only touched.
const REMOTE_DIFF =
	`git -c core.quotePath=false -c core.fsmonitor=false -c diff.autoRefreshIndex=false -c core.bigFileThreshold=${MAX_FILE_BYTES} diff ` +
	"--no-color --no-ext-diff --no-textconv --submodule=short --ignore-submodules=none -M --src-prefix=a/ --dst-prefix=b/";
/** Lists changes without their content: how and between which objects each path changed, then its line counts. */
const LISTED = "--raw --no-abbrev --numstat -z";
/** Prints `size id` of the files in the raw diff on its stdin. */
const REMOTE_BLOB_SIZES =
	"tr '\\000' '\\n' | grep -E '^:(000|100|120)[0-7]{3} (000|100|120)[0-7]{3} ' | cut -d ' ' -f 3,4 | tr ' ' '\\n' | " +
	"git cat-file --batch-check='%(objectsize) %(objectname)'";
/** Lists the files that `$b` lacks. Not looking for renames, Git gives those it would read from disk a null id. */
const REMOTE_ADDED = `${REMOTE_DIFF} --no-renames --diff-filter=A --ignore-submodules=all --raw --no-abbrev -z "$b" --`;
/** Prints the names of files on disk, untracked or not as in `$b`, that are too large to compare. */
const REMOTE_LARGE_FILES =
	`{ ${REMOTE_DIFF} --name-only --no-renames -z "$b" --; ` +
	"git -c core.fsmonitor=false ls-files -o --exclude-standard -z; } | " +
	`xargs -0 -n 200 sh -c 'for f do shift; set -- "$@" "./$f"; done; [ $# -eq 0 ] || ` +
	`find "$@" -prune -type f -size +${MAX_FILE_BYTES}c -print0 2>/dev/null' sh`;
/**
 * Prints the status, then the tracked files Git cannot compare, each after `r` (unreadable) or `o`
 * (neither a file, a link nor a folder); each list ends with a NUL. The diff fails over them, or takes
 * them for deleted. Those below a folder that cannot be entered follow it, which comes after `d`.
 */
const REMOTE_STATUS =
	`git -c core.fsmonitor=false -c status.renames=false status --porcelain -z --untracked-files=all || exit; printf '\\000'; ` +
	`git -c core.fsmonitor=false ls-files -m -z | xargs -0 sh -c 'for f do if [ -h "$f" ] || [ -d "$f" ]; then continue; fi; ` +
	`if [ -f "$f" ]; then [ -r "$f" ] || printf "r%s\\000" "$f"; elif [ -e "$f" ]; then printf "o%s\\000" "$f"; ` +
	`else p=$f; while [ "$p" != "\${p%/*}" ]; do p=\${p%/*}; if [ -e "$p" ] || [ -h "$p" ]; then ` +
	`[ ! -d "$p" ] || [ -x "$p" ] || printf "%s\\000" "d$p" "r$f"; break; fi; done; fi; done' sh; printf '\\000'`;
const REMOTE_UNTRACKED = "git -c core.fsmonitor=false ls-files -z --others --exclude-standard";
/**
 * Prints the names of all untracked files; of those without lines to count, each after `e` (empty),
 * `r` (unreadable) or `o` (a link, a nested repository or another special file); and `name NUL lines LF`
 * for the others, without the binary ones and those too large to compare. The three lists end with a
 * NUL, the last one only when the lines were counted. Git counts them, as not every `grep` can end a
 * name with a NUL, but it loads each file whole.
 */
const REMOTE_UNTRACKED_LINES =
	`${REMOTE_UNTRACKED} || exit; printf '\\000'; ` +
	`${REMOTE_UNTRACKED} | xargs -0 sh -c 'for f do if [ -h "$f" ] || [ ! -f "$f" ]; then printf "o%s\\000" "$f"; ` +
	`elif [ ! -r "$f" ]; then printf "r%s\\000" "$f"; elif [ ! -s "$f" ]; then printf "e%s\\000" "$f"; fi; done' sh; printf '\\000'; ` +
	`${REMOTE_UNTRACKED} | xargs -0 sh -c 'for f do if [ ! -h "$f" ] && [ -f "$f" ] && [ -r "$f" ] && [ -s "$f" ]; ` +
	`then printf "./%s\\000" "$f"; fi; done' sh | ` +
	`xargs -0 sh -c '[ $# -eq 0 ] || find "$@" -prune -type f ! -size +${MAX_FILE_BYTES}c -print0 2>/dev/null' sh | ` +
	`xargs -0 sh -c '[ $# -eq 0 ] || git --literal-pathspecs -c submodule.recurse=false ` +
	`grep --no-index --no-color -FIcz -e "" -- "$@"; [ $? -le 1 ]' sh && printf '\\000' || :`;
/** Sets `$b` to the remote's default branch, or fails. */
const REMOTE_DEFAULT_BRANCH =
	`b=; for r in ${DEFAULT_BRANCHES.join(" ")}; do ` +
	'b=$(git rev-parse -q --verify "refs/remotes/$r") && break; done; ';

/** One UTF-8 sequence of more than one byte, or a byte that is in none, in text decoded as Latin-1. */
const UTF8_SEQUENCE =
	/[\xc2-\xdf][\x80-\xbf]|\xe0[\xa0-\xbf][\x80-\xbf]|\xed[\x80-\x9f][\x80-\xbf]|[\xe1-\xec\xee\xef][\x80-\xbf]{2}|\xf0[\x90-\xbf][\x80-\xbf]{2}|[\xf1-\xf3][\x80-\xbf]{3}|\xf4[\x80-\x8f][\x80-\xbf]{2}|[\x80-\xff]/g;

/**
 * Decodes file names so that {@link quoteName} can give the host the same bytes back: each byte that
 * is not UTF-8 becomes a lone surrogate, U+DC00 and the byte.
 */
function decodeNames(bytes: Uint8Array): string {
	const text = decodeText(bytes);
	if (!text.includes("\ufffd")) return text;
	return Buffer.from(bytes)
		.toString("latin1")
		.replace(UTF8_SEQUENCE, part =>
			part.length === 1
				? String.fromCharCode(0xdc00 + part.charCodeAt(0))
				: Buffer.from(part, "latin1").toString("utf8"),
		);
}

const decodeText = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

/** A name from {@link decodeNames} as one shell word. */
function quoteName(name: string): string {
	return quotePosixArgument(name).replace(/[\udc80-\udcff]+/gu, run => {
		const octal = Array.from(run, unit => `\\${(unit.charCodeAt(0) - 0xdc00).toString(8)}`).join("");
		return `'"$(printf '${octal}')"'`;
	});
}

/** A pathspec, as one shell word, that matches `name` but none of the other paths in `changed`. */
function quoteExact(name: string, changed: readonly string[], exclude = false): string {
	const top = exclude ? "top,exclude" : "top";
	// A literal one also matches all below it, which is there when a file and a folder replaced each other.
	if (!changed.some(file => file.startsWith(`${name}/`))) return quoteName(`:(${top},literal)${name}`);
	// A glob has to match the whole name, but one without a wildcard or backslash is literal too.
	const chars = Array.from(name, char => (/[\\*?[]/.test(char) ? `\\${char}` : char));
	const patterns = chars.flatMap((char, at) =>
		char === "/" ? [] : chars.with(at, char.startsWith("\\") ? char : `\\${char}`).join(""),
	);
	// Git also takes a glob for the name it spells, which another file may have.
	const free = patterns.find(pattern => !changed.some(file => file === pattern || file.startsWith(`${pattern}/`)));
	return quoteName(`:(${top},glob)${free ?? patterns[0]}`);
}

/** Reads lists of names off `output`: each name ends with a NUL, and so does each list. */
function nameLists(output: string): { next(): string[]; rest(): string } {
	let rest = output;
	return {
		next() {
			const end = rest.startsWith("\0") ? 0 : rest.indexOf("\0\0") + 1;
			const names = rest.slice(0, end).split("\0").filter(Boolean);
			rest = rest.slice(end + 1);
			return names;
		},
		rest: () => rest,
	};
}

/** Files one command compares by {@link remoteReleasedDiff}. */
const RELEASED_AT_ONCE = 200;

/** Compares `file` at HEAD with the one on disk, though Git no longer tracks it. */
function remoteReleasedDiff(format: string, file: string): string {
	return `${REMOTE_DIFF} ${format} ${quoteName(`HEAD:${file}`)} -- ${quoteName(`./${file}`)}`;
}

/** Line counts of each path in the fields of `git diff --numstat -z`; `null` for a binary file. */
function parseCounts(fields: readonly string[]): Map<string, { added: number; removed: number } | null> {
	const counts = new Map<string, { added: number; removed: number } | null>();
	for (let at = 0; at < fields.length; at++) {
		const [, added, removed, name] = /^(\d+|-)\t(\d+|-)\t([^]*)$/.exec(fields[at]) ?? [];
		if (name === undefined) continue;
		// The two names of a rename follow on their own.
		const file = name || fields[(at += 2)];
		counts.set(file, added === "-" ? null : { added: Number(added), removed: Number(removed) });
	}
	return counts;
}

/** A file of a {@link LISTED} diff. */
interface ListedChange {
	file: ChangedFile;
	/** Its new side is the file on disk. */
	onDisk: boolean;
	/** Git compared no lines, so the file may have been touched only. */
	uncompared: boolean;
	submodule: boolean;
}

const NULL_ID = /^0+$/;

/** The paths in the fields of a {@link REMOTE_ADDED} diff whose content is the file on disk. */
function parseAddedOnDisk(fields: readonly string[]): Set<string> {
	const files = new Set<string>();
	for (let at = 0; at + 1 < fields.length; at += 2)
		if (NULL_ID.test(fields[at].split(" ")[3])) files.add(fields[at + 1]);
	return files;
}

/**
 * The files in the fields of a {@link LISTED} diff; `isLarge` tells for an object id, or a path on
 * disk. `addedOnDisk` are those of {@link parseAddedOnDisk}.
 */
function parseListed(
	fields: readonly string[],
	isLarge: (idOrPath: string) => boolean,
	addedOnDisk: ReadonlySet<string>,
): ListedChange[] {
	const changes: {
		path: string;
		oldPath: string;
		status: string;
		submodule: boolean;
		large: boolean;
		onDisk: boolean;
		sameMode: boolean;
	}[] = [];
	let at = 0;
	while (fields[at]?.startsWith(":")) {
		const [oldMode, newMode, oldId, newId, status] = fields[at++].slice(1).split(" ");
		const oldPath = fields[at++];
		const file = status.startsWith("R") ? fields[at++] : oldPath;
		// Looking for renames, Git gives an added file on disk an id that names no stored object.
		const onDisk = status !== "D" && (NULL_ID.test(newId) || addedOnDisk.has(file));
		changes.push({
			path: file,
			oldPath,
			status,
			submodule: oldMode === "160000" && newMode === "160000",
			large: isLarge(oldId) || isLarge(newId) || (onDisk && isLarge(file)),
			onDisk,
			sameMode: oldMode === newMode,
		});
	}
	const counts = parseCounts(fields.slice(at));
	return changes.flatMap(({ path: file, oldPath, status, submodule, large, onDisk, sameMode }) => {
		const lines = counts.get(file);
		const uncompared = status === "M" && onDisk && sameMode;
		// Only touched, or changed back after it was staged.
		if (uncompared && !submodule && !large && lines !== null && !(lines && lines.added + lines.removed)) return [];
		// What was only renamed has nothing to compare.
		const contentMissing =
			status === "R100" ? undefined : large ? "too large" : lines === null ? "binary" : undefined;
		const listed: ChangedFile = {
			path: file,
			...(status.startsWith("R") ? { oldPath } : {}),
			status: status.startsWith("R")
				? "renamed"
				: status === "A"
					? "added"
					: status === "D"
						? "deleted"
						: "modified",
			// Git counts no lines for a submodule with changed files, though its diff has one on each side.
			...(submodule && status === "M" ? { added: 1, removed: 1 } : (!large && lines) || { added: 0, removed: 0 }),
			agents: [],
			...(contentMissing ? { contentMissing } : {}),
		};
		return { file: listed, onDisk, uncompared: uncompared && (submodule || large || lines === null), submodule };
	});
}

/** The commits `scope` compares: `range` for `git diff`, after `setup` has run. */
function remoteRange(scope: GitScope): { setup: string; range: string } {
	// `hash-object` names the empty tree, the parent of a first commit.
	const empty = "git hash-object -t tree /dev/null";
	if (scope === "uncommitted") return { setup: `b=$(git rev-parse -q --verify HEAD || ${empty}); `, range: '"$b"' };
	if (scope === "branch") {
		// Before its first commit a branch shares none; `merge-base` exits with 1 if it finds none.
		const merged =
			`[ -n "$b" ] || exit ${NO_DEFAULT_BRANCH_EXIT}; ` +
			`git rev-parse -q --verify HEAD >/dev/null || exit ${NO_COMMON_COMMIT_EXIT}; ` +
			`b=$(git merge-base "$b" HEAD) || exit $(($? == 1 ? ${NO_COMMON_COMMIT_EXIT} : $?)); `;
		return { setup: `${REMOTE_DEFAULT_BRANCH}${merged}`, range: '"$b" HEAD' };
	}
	const id = commitId(scope);
	return { setup: `b=$(git rev-parse -q --verify ${id}^ || ${empty}); `, range: `"$b" ${id}` };
}

/** `dir` as one shell word; `~` stays the account's home. */
function quoteDirectory(dir: string): string {
	if (!dir.startsWith("~")) return quotePosixArgument(dir);
	return `"$HOME"${dir.length > 2 ? `/${quotePosixArgument(dir.slice(2))}` : ""}`;
}

/**
 * Run `script` in `dir` on `target` and return its output. Git must not fetch what a partial clone
 * lacks; one before 2.45 only obeys the empty protocol list.
 */
async function runIn(
	target: SSHConnectionTarget,
	dir: string,
	script: string,
	signal: AbortSignal,
): Promise<Uint8Array> {
	return runRemoteCommand(
		target,
		`export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= LC_ALL=C; ` +
			`cd -- ${quoteDirectory(dir)} 2>/dev/null || exit ${MISSING_DIRECTORY_EXIT}; ${script}`,
		{ maxBytes: MAX_PATCH_BYTES, signal, timeoutMs: REMOTE_TIMEOUT_MS },
	);
}

export interface RemoteWorktree {
	root: string;
	/** Where the folder that was asked for is, without symbolic links. */
	dir: string;
	/** Common Git directory, shared by all worktrees of the repository. */
	commonDir: string;
	branch?: string;
	home: string;
	bare: boolean;
}

/** Look up the worktree holding `dir` on `target`. */
export async function openRemoteWorktree(
	target: SSHConnectionTarget,
	dir: string,
	signal: AbortSignal,
): Promise<RemoteWorktree> {
	const output = await runIn(
		target,
		dir,
		`c=$(git rev-parse --git-common-dir) && c=$(cd -- "$c" && pwd -P) || exit ${NOT_A_REPOSITORY_EXIT}; ` +
			`t=$(git rev-parse --show-toplevel 2>/dev/null); ` +
			`printf '%s\\000' "$t" "$c" "$(git symbolic-ref --short -q HEAD)" "$HOME" "$(pwd -P)"`,
		signal,
	);
	const [root, commonDir, branch, home, physical] = decodeText(output).split("\0");
	return { root: root || commonDir, dir: physical, commonDir, branch: branch || undefined, home, bare: !root };
}

export class RemoteGit implements GitSource {
	readonly #target: SSHConnectionTarget;
	readonly #worktree: RemoteWorktree;
	/** Filters the last listing of uncommitted changes had to do without. */
	#failedFilters: ReadonlySet<string> = new Set();
	/** By scope, the paths Git names. */
	readonly #changed = new Map<string, readonly string[]>();

	constructor(target: SSHConnectionTarget, worktree: RemoteWorktree) {
		this.#target = target;
		this.#worktree = worktree;
	}

	async list(scope: GitScope, signal: AbortSignal): Promise<GitListing> {
		if (scope === "uncommitted" && this.#worktree.bare) return { files: [], direct: new Set() };
		const failedFilters = new Set<string>();
		// The diff leaves out conflicts, and names what was only touched and submodules the configuration
		// ignores, so the status says which paths there are.
		const status = nameLists(scope === "uncommitted" ? await this.#names(REMOTE_STATUS, signal, failedFilters) : "");
		const states = pathStates(parseStatus(status.next().join("\0")));
		const codeOf = (file: string): string => states.get(file)?.code ?? "??";
		const unmerged = [...states.keys()].filter(file => isUnmerged(codeOf(file)));
		const named = [...states.keys()];
		const incomparable = new Map<string, "not a file" | "unreadable">();
		const locked = new Set<string>();
		for (const entry of status.next()) {
			const file = entry.slice(1);
			if (entry.startsWith("d")) locked.add(file);
			// Git takes a file that is only there through a link in its path for a deleted one.
			else if (states.get(file)?.onDisk !== false)
				incomparable.set(file, entry.startsWith("o") ? "not a file" : "unreadable");
		}
		// One pathspec stands for all files in a locked folder, unless the status names one there.
		for (const dir of locked) if (named.some(file => file.startsWith(`${dir}/`))) locked.delete(dir);
		const left = [...locked, ...[...incomparable.keys()].filter(file => !hasParentIn(file, locked))];
		const comparable = left.map(file => quoteExact(file, named, true)).join(" ");
		const { setup, range } = remoteRange(scope);
		const [changes, others] = await Promise.all([
			this.#names(
				`${setup}${REMOTE_DIFF} ${LISTED} ${range} -- ${comparable} || exit; printf '\\000'; ` +
					`${scope === "uncommitted" ? `${REMOTE_ADDED} ${comparable} || exit` : ":"}; printf '\\000'; ` +
					`${scope === "uncommitted" ? REMOTE_LARGE_FILES : ":"}; printf '\\000'; ` +
					`${REMOTE_DIFF} --no-renames --raw --no-abbrev -z ${range} -- ${comparable} | ${REMOTE_BLOB_SIZES} || :`,
				signal,
				failedFilters,
			),
			scope === "uncommitted" ? this.#names(REMOTE_UNTRACKED_LINES, signal, failedFilters) : "",
		]);
		const listed = nameLists(changes);
		const fields = listed.next();
		const addedOnDisk = parseAddedOnDisk(listed.next());
		const large = new Set(listed.next().map(file => file.replace(/^\.\//, "")));
		for (const [, size, id] of listed.rest().matchAll(/^(\d+) ([0-9a-f]+)$/gm))
			if (Number(size) > MAX_FILE_BYTES) large.add(id);
		let changed = parseListed(fields, idOrPath => large.has(idOrPath), addedOnDisk);
		if (scope === "uncommitted") {
			changed = changed.filter(({ file }) => states.has(file.path));
			// The status compares with the index: only what was staged can be as it is at HEAD again.
			const doubted = changed.flatMap(({ file, uncompared }) => {
				const code = codeOf(file.path);
				return uncompared && code[0] !== " " && !isUnmerged(code) ? file.path : [];
			});
			const undone = new Set(doubted.length > 0 ? await this.#undone(doubted, signal, failedFilters) : []);
			changed = changed.filter(({ file }) => !undone.has(file.path));
			const onDisk = changed.flatMap(({ file, onDisk }) => (onDisk && codeOf(file.path)[1] !== " " ? file : []));
			for (const file of await this.#unfiltered(onDisk, failedFilters, signal))
				Object.assign(file, { added: 0, removed: 0, contentMissing: "unreadable" });
		}
		const files = changed.map(change => change.file);
		// A conflict left as it is at HEAD has no diff.
		for (const file of new Set([...unmerged, ...incomparable.keys()])) {
			// The status does not name what is as it was before its folder was locked.
			if (!states.has(file)) continue;
			// An announced file that was deleted has the code of a conflict too, but can be the source of a rename.
			if (files.some(entry => namesOf(entry).includes(file))) continue;
			const contentMissing = incomparable.get(file);
			const status = states.get(file)?.atHead === false ? "added" : "modified";
			files.push({
				path: file,
				status,
				added: 0,
				removed: 0,
				agents: [],
				...(contentMissing ? { contentMissing } : {}),
			});
		}
		const lists = nameLists(others);
		const untracked = new Set(lists.next());
		const special = new Set(lists.next());
		const counted = lists.rest().endsWith("\0");
		const lines = new Map<string, number>();
		for (const [, name, count] of lists.rest().matchAll(/([^\0]+)\0(\d+)\n/g)) lines.set(name, Number(count));
		const released = new Set(
			[...untracked].filter(file => {
				const state = states.get(file);
				return state !== undefined && isReleased(state);
			}),
		);
		const asked = [...released];
		const compared = new Map<string, { added: number; removed: number } | null>();
		const failed = new Set<string>();
		for (let at = 0; at < asked.length; at += RELEASED_AT_ONCE) {
			const script = asked
				.slice(at, at + RELEASED_AT_ONCE)
				.map(file => `${remoteReleasedDiff("--numstat -z", file)} || printf '!%s\\000' ${quoteName(file)}`)
				.join("; ");
			const fields = (await this.#names(script, signal)).split("\0");
			for (const [file, count] of parseCounts(fields)) compared.set(file, count);
			for (const field of fields) if (field.startsWith("!")) failed.add(field.slice(1));
		}
		for (const file of untracked) {
			const added = lines.get(file);
			const contentMissing = special.has(`o${file}`)
				? "not a file"
				: special.has(`r${file}`)
					? "unreadable"
					: large.has(file)
						? "too large"
						: counted && added === undefined && !special.has(`e${file}`)
							? "binary"
							: undefined;
			const row: ChangedFile = {
				path: file,
				status: "added",
				added: contentMissing ? 0 : (added ?? 0),
				removed: 0,
				agents: [],
				...(contentMissing ? { contentMissing } : {}),
			};
			if (released.has(file)) {
				const deleted = files.findIndex(entry => entry.path === file);
				const [before] = deleted >= 0 ? files.splice(deleted, 1) : [];
				const lines = compared.get(file);
				if (before?.contentMissing === "too large") row.contentMissing ??= "too large";
				else if (lines === null) row.contentMissing ??= "binary";
				else if (failed.has(file)) row.contentMissing ??= "unreadable";
				const { added: more, removed } = (!row.contentMissing && lines) || { added: 0, removed: 0 };
				Object.assign(row, { status: "modified", added: more, removed });
			}
			files.push(row);
		}
		this.#changed.set(scopeKey(scope), scope === "uncommitted" ? named : files.flatMap(namesOf));
		if (scope === "uncommitted") {
			this.#failedFilters = failedFilters;
			// Only the patch tells whether such a submodule also has changed files.
			for (const { file, submodule } of changed)
				if (submodule && (file.status === "renamed" || isUnmerged(codeOf(file.path))))
					Object.assign(file, countPatchLines(await this.patch(scope, file, false, signal)));
		}
		return { files, direct: untracked };
	}

	async patch(scope: GitScope, file: ChangedFile, direct: boolean, signal: AbortSignal): Promise<string> {
		const context = `-U${WHOLE_FILE_CONTEXT}`;
		if (direct && file.status === "modified") return this.#run(remoteReleasedDiff(context, file.path), signal);
		if (direct) {
			// Git takes a bare `-` for its stdin; status 1 only says that the sides differ.
			return this.#run(
				`${REMOTE_DIFF} --no-index ${context} -- /dev/null ${quoteName(`./${file.path}`)}; [ $? -le 1 ]`,
				signal,
			);
		}
		// With what is below a path, Git could pair the file with another one, or fail on one it cannot read.
		const changed = this.#changed.get(scopeKey(scope)) ?? [];
		const paths = namesOf(file)
			.map(name => quoteExact(name, changed))
			.join(" ");
		const { setup, range } = remoteRange(scope);
		// Git also compares the files in a submodule, whose filter may be one that fails.
		const filters = scope === "uncommitted" ? new Set(this.#failedFilters) : undefined;
		const patch = await this.#run(`${setup}${REMOTE_DIFF} ${context} ${range} -- ${paths}`, signal, filters);
		// Decoded as text, the patch no longer has a name that is not UTF-8.
		return file.path.isWellFormed() ? sectionsOf(patch, file.path) : patch;
	}

	async history(signal: AbortSignal): Promise<GitHistory> {
		const log = await this.#run(
			`git rev-parse -q --verify HEAD >/dev/null || exit 0; ` +
				`git log --no-show-signature --max-count=${UNBOUNDED_COMMITS} --format='%H%x00%at%x00%s%x00'`,
			signal,
		);
		const fields = log.split("\0");
		const commits: SessionCommit[] = [];
		for (let index = 0; index + 2 < fields.length; index += 3) {
			commits.push({ id: fields[index].trim(), time: Number(fields[index + 1]) * 1000, subject: fields[index + 2] });
		}
		return { commits };
	}

	/** Those of `files` whose content on disk is as it is at HEAD. */
	async #undone(files: readonly string[], signal: AbortSignal, failedFilters: Set<string>): Promise<string[]> {
		const { setup, range } = remoteRange("uncommitted");
		const names = files.map(quoteName).join(" ");
		const output = await this.#names(
			`${setup}for f in ${names}; do o=$(${REMOTE_DIFF} ${range} -- ":(top,literal)$f") || exit; ` +
				`[ -n "$o" ] || printf '%s\\000' "$f"; done`,
			signal,
			failedFilters,
		);
		return output.split("\0").filter(Boolean);
	}

	/** Those of `files` that need one of `failedFilters`. */
	async #unfiltered(
		files: readonly ChangedFile[],
		failedFilters: ReadonlySet<string>,
		signal: AbortSignal,
	): Promise<ChangedFile[]> {
		if (failedFilters.size === 0 || files.length === 0) return [];
		const names = files.map(file => quoteName(file.path)).join(" ");
		const fields = (await this.#names(`printf '%s\\000' ${names} | git check-attr -z --stdin filter`, signal)).split(
			"\0",
		);
		// Three fields for each file, in the same order: its name, the attribute and the value.
		return files.filter((_, index) => failedFilters.has(fields[index * 3 + 2]));
	}

	async #run(script: string, signal: AbortSignal, failedFilters?: Set<string>): Promise<string> {
		return decodeText(await this.#bytes(script, signal, failedFilters));
	}

	/** Output of a `script` that lists file names. */
	async #names(script: string, signal: AbortSignal, failedFilters?: Set<string>): Promise<string> {
		return decodeNames(await this.#bytes(script, signal, failedFilters));
	}

	/** Output of `script`, run without `failedFilters`; filters that fail now join them. */
	async #bytes(script: string, signal: AbortSignal, failedFilters?: Set<string>): Promise<Uint8Array> {
		const run = () => {
			const git = failedFilters?.size ? `git() { command git ${withoutFilters(failedFilters)} "$@"; }; ` : "";
			return runIn(this.#target, this.#worktree.root, git + script, signal);
		};
		try {
			try {
				return await run();
			} catch (error) {
				if (!failedFilters || !isFilterFailure(error)) throw error;
				const inside = errorMessage(error).includes("failed in submodule");
				for (const driver of await this.#failingFilters(".", inside, signal)) failedFilters.add(driver);
				return await run();
			}
		} catch (error) {
			signal.throwIfAborted();
			throw new Error(remoteFailure(this.#target.name, error), { cause: error });
		}
	}

	/** Filters that fail on a file changed in `dir`, and in its submodules with `inside`. Git does not always name one. */
	async #failingFilters(dir: string, inside: boolean, signal: AbortSignal): Promise<Set<string>> {
		const ask = async (script: string): Promise<string[]> => {
			const bytes = await runIn(
				this.#target,
				this.#worktree.root,
				`cd -- ${quoteName(dir)} || exit; ${script}`,
				signal,
			);
			return decodeNames(bytes).split("\0");
		};
		const settings = await ask(`git config -z --name-only --get-regexp '^filter[.].*[.](clean|process)$' || :`);
		const drivers = new Set(settings.filter(Boolean).map(key => key.slice("filter.".length, key.lastIndexOf("."))));
		const failing = new Set<string>();
		if (drivers.size > 0) {
			const fields = await ask(
				`git ${withoutFilters(drivers)} -c core.fsmonitor=false -c diff.autoRefreshIndex=false ` +
					`diff --name-only --no-renames --ignore-submodules=all --diff-filter=d -z | git check-attr -z --stdin filter`,
			);
			const byDriver = new Map<string, string[]>();
			for (let at = 0; at + 2 < fields.length; at += 3) {
				const [file, , driver] = fields.slice(at, at + 3);
				if (drivers.has(driver)) byDriver.set(driver, [...(byDriver.get(driver) ?? []), file]);
			}
			// `hash-object` cleans a file as the diff does, and without `-w` stores nothing.
			const tries = Array.from(
				byDriver,
				([driver, files]) =>
					`for f in ${files.map(quoteName).join(" ")}; do ` +
					`if [ ! -h "$f" ] && [ -f "$f" ] && [ -r "$f" ]; then printf '%s\\000' "$f"; fi; done | ` +
					`xargs -0 sh -c '[ $# -eq 0 ] || git hash-object -- "$@"' sh >/dev/null 2>&1 || printf '%s\\000' ${quoteName(driver)}`,
			);
			for (const driver of tries.length > 0 ? await ask(tries.join("; ")) : []) if (driver) failing.add(driver);
		}
		if (inside) {
			for (const entry of await ask("git ls-files -s -z")) {
				if (!entry.startsWith("160000 ")) continue;
				const submodule = path.posix.join(dir, entry.slice(entry.indexOf("\t") + 1));
				const [found] = await ask(
					`[ ! -e ${quoteName(`${entry.slice(entry.indexOf("\t") + 1)}/.git`)} ] || printf y`,
				);
				if (!found) continue;
				for (const driver of await this.#failingFilters(submodule, true, signal)) failing.add(driver);
			}
		}
		return failing;
	}
}

/** Why reading from `host` failed, for the user. */
export function remoteFailure(host: string, error: unknown): string {
	const exitCode = error instanceof ptree.NonZeroExitError ? error.exitCode : undefined;
	if (exitCode === MISSING_DIRECTORY_EXIT)
		return `This folder does not exist on ${host}, or this account may not open it.`;
	if (exitCode === NO_DEFAULT_BRANCH_EXIT) return NO_DEFAULT_BRANCH;
	if (exitCode === NO_COMMON_COMMIT_EXIT) return NO_COMMON_COMMIT;
	if (error instanceof ptree.AbortError) return `${host} did not answer in time.`;
	const message = errorMessage(error).trim();
	// Git also fails on a repository it does not trust, and where it is not installed.
	if (exitCode === NOT_A_REPOSITORY_EXIT && /not a git repository/i.test(message))
		return `This folder is not in a Git repository on ${host}.`;
	if (exitCode !== undefined && message.includes("from promisor remote")) return MISSING_OBJECTS;
	// Git explains itself from its `fatal:` line on; elsewhere the last line says most.
	const fatal = message.lastIndexOf("\nfatal: ");
	const reason = message.slice((fatal < 0 ? message.lastIndexOf("\n") : fatal) + 1);
	return `Could not read from ${host}: ${reason.replace(/\s+/g, " ")}`;
}
