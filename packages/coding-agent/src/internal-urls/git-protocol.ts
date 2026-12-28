/**
 * Protocol handler for `git://` URLs backed by `@oh-my-pi/pi-natives/vcs`.
 *
 * URL shapes:
 * - `git://` — compact overview: HEAD state, working tree summary, local branches (capped at 20), worktrees, tags, and recent commits.
 * - `git://status` — structured working-tree status (`?untracked=no|normal|all`, `?path=<p>`).
 * - `git://log[/<rev>|<a..b>]` — commit history (`?limit=<n>`, `?path=<p>`, `?grep=<text>`).
 * - `git://commit/<rev>` — commit metadata, diff stats, and patch (`?stat=1`, `?path=<p>`; >64 KiB spills to `local://<N>.log`).
 * - `git://branch/<name>` — branch tip commit, ahead/behind vs default branch, and recent commits.
 * - `git://tag/<name>` — tag target commit details and co-located tags.
 * - `git://diff[/staged|/unstaged|<base>|<a..b>|<a...b>]` — stats and patch (`?stat=1`, `?path=<p>`; >64 KiB spills to `local://<N>.log`).
 * - `git://show/<rev>:<path>` — a file or directory as of `<rev>`, path from the repository root.
 * - `git://<rev>` — friendly fallback resolving any revision as a commit.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type ShellFsDirEntry,
	ShellFsFileType,
	type VcsCommitDetails,
	type VcsDiffOptions,
	type VcsGitRepo,
	type VcsHeadState,
	type VcsLogEntry,
	type VcsNumstatEntry,
	type VcsStatusOptions,
	VcsTreeNodeKind,
} from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { formatBytes, spillUrl } from "@oh-my-pi/pi-utils";
import { parsePositiveDecimalInt } from "../tools/gh-common";
import { decodeUtf8Text } from "../tools/read-format";
import { saveOutputArtifact } from "../tools/streaming-output";
import gitDoc from "../prompts/internal-urls/git.md" with { type: "text" };
import gitReferenceDoc from "../prompts/internal-urls/git-reference.md" with { type: "text" };
import { contentTypeForPath, formatDirectoryListing } from "./filesystem-resource";
import { resolveCwd } from "./forge-diff";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
} from "./types";

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const INLINE_PATCH_BYTES = 64 * 1024;
const MAX_RENDERED_PATCH_BYTES = 64 * 1024 * 1024;
const MAX_DIFF_INPUT_BYTES = 256 * 1024 * 1024;
const OVERVIEW_BRANCH_LIMIT = 20;
const OVERVIEW_TAG_LIMIT = 20;
const OVERVIEW_COMMIT_LIMIT = 15;
const BRANCH_COMMIT_LIMIT = 15;
const LOG_LIMIT_DEFAULT = 30;
const LOG_LIMIT_MAX = 200;
const COMPLETE_BRANCH_LIMIT = 50;
const COMPLETE_COMMIT_LIMIT = 20;
const COMPLETE_TAG_LIMIT = 30;
/** Largest blob `git://show` loads. */
const MAX_SHOW_BLOB_BYTES = 32 * 1024 * 1024;
/** A symlink blob holds only its target path; anything larger is not a target worth loading. */
const MAX_SYMLINK_TARGET_BYTES = 4096;

type ParsedGitUrl =
	| { kind: "overview" }
	| { kind: "status" }
	| { kind: "log"; target: string }
	| { kind: "commit"; rev: string }
	| { kind: "branch"; name: string }
	| { kind: "tag"; name: string }
	| { kind: "diff"; mode: GitDiffMode; base?: string; head?: string }
	| { kind: "show"; rev: string; path: string }
	| { kind: "rev"; rev: string };

/** What `git://diff[/…]` compares. */
type GitDiffMode = "uncommitted" | "staged" | "unstaged" | "branch" | "range" | "merge-base";
// Passing options to localeCompare on every comparison stalls the UI on large tag sets.
const compareTagVersions = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
const compareTagText = new Intl.Collator().compare;

function compareTagNames(a: string, b: string): number {
	return compareTagVersions(b, a) || compareTagText(b, a);
}

async function collectLooseTags(dir: string, prefix: string, out: Set<string>): Promise<boolean> {
	let entries;
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
	}
	for (const entry of entries) {
		if (entry.name.endsWith(".lock")) continue;
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			await collectLooseTags(fullPath, rel, out);
		} else if (entry.isFile() || entry.isSymbolicLink()) {
			out.add(rel);
		}
	}
	return true;
}

async function collectPackedTags(packedRefsPath: string, out: Set<string>): Promise<boolean> {
	let text: string;
	try {
		text = await fs.readFile(packedRefsPath, "utf8");
	} catch (err) {
		return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
	}
	const tagPrefix = "refs/tags/";
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
		const spaceIdx = trimmed.search(/\s+/);
		if (spaceIdx === -1) continue;
		const refName = trimmed.slice(spaceIdx).trim();
		if (refName.startsWith(tagPrefix)) {
			const tagName = refName.slice(tagPrefix.length);
			if (tagName) out.add(tagName);
		}
	}
	return true;
}

/**
 * List git tags directly from loose refs (`refs/tags`) and `packed-refs`,
 * falling back to `repo.tagsAt("HEAD")` for reftable repos or IO failures.
 */
export async function listGitTags(repo: VcsGitRepo): Promise<string[]> {
	try {
		const info = repo.info();
		if (!info.isReftable) {
			const tags = new Set<string>();
			const [looseOk, packedOk] = await Promise.all([
				collectLooseTags(path.join(info.commonDir, "refs", "tags"), "", tags),
				collectPackedTags(path.join(info.commonDir, "packed-refs"), tags),
			]);
			if (looseOk || packedOk) return [...tags].sort(compareTagNames);
		}
	} catch {
		// Still try the native lookup if repository metadata is unavailable.
	}
	try {
		return (await repo.tagsAt("HEAD")).sort(compareTagNames);
	} catch {
		return [];
	}
}

function decodeTargetPath(url: InternalUrl): string {
	const rawPath = url.rawPathname ?? url.pathname;
	const stripped = (rawPath.startsWith("/") ? rawPath.slice(1) : rawPath).replace(/\/+$/, "");
	if (!stripped) return "";
	const decodedSegments: string[] = [];
	for (const seg of stripped.split("/")) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(seg);
		} catch {
			throw new Error(`Invalid git:// URL: malformed percent-encoding in '${rawPath}'`);
		}
		if (decoded === "") {
			throw new Error(`Invalid git:// URL: empty path segment in '${rawPath}'`);
		}
		decodedSegments.push(decoded);
	}
	return decodedSegments.join("/");
}

function parseRangeSpec(spec: string): { kind: "range" | "merge-base"; base: string; head: string } | null {
	const threeIdx = spec.indexOf("...");
	if (threeIdx !== -1) {
		const base = spec.slice(0, threeIdx);
		const head = spec.slice(threeIdx + 3);
		if (!base || !head || base.includes("..") || head.includes("..")) {
			throw new Error(`Invalid git range '${spec}': expected <base>...<head>`);
		}
		return { kind: "merge-base", base, head };
	}
	const twoIdx = spec.indexOf("..");
	if (twoIdx !== -1) {
		const base = spec.slice(0, twoIdx);
		const head = spec.slice(twoIdx + 2);
		if (!base || !head || base.includes("..") || head.includes("..")) {
			throw new Error(`Invalid git range '${spec}': expected <base>..<head>`);
		}
		return { kind: "range", base, head };
	}
	const ellipsisIdx = spec.indexOf("\u2026");
	if (ellipsisIdx !== -1) {
		const base = spec.slice(0, ellipsisIdx);
		const head = spec.slice(ellipsisIdx + 1);
		if (!base || !head || head.includes("\u2026")) {
			throw new Error(`Invalid git range '${spec}': expected <base>...<head>`);
		}
		return { kind: "merge-base", base, head };
	}
	return null;
}

function parseDiffQuery(url: InternalUrl): { statOnly: boolean; files: string[] } {
	const statParam = url.searchParams.get("stat");
	let statOnly = false;
	if (statParam !== null) {
		const normalized = statParam.trim().toLowerCase();
		if (normalized === "1" || normalized === "true") {
			statOnly = true;
		} else if (normalized === "0" || normalized === "false") {
			statOnly = false;
		} else {
			throw new Error(`Invalid ?stat=${statParam}: expected 1, true, 0, or false`);
		}
	}
	const files = url.searchParams.getAll("path").filter(entry => entry.length > 0);
	return { statOnly, files };
}

function parseGitUrl(url: InternalUrl): ParsedGitUrl {
	const host = url.rawHost || url.hostname;
	const targetPath = decodeTargetPath(url);
	if (!host && !targetPath) {
		return { kind: "overview" };
	}
	const lowered = host.toLowerCase();
	if (lowered === "status") {
		if (targetPath) throw new Error("Invalid git:// URL: expected git://status");
		return { kind: "status" };
	}
	if (lowered === "log") {
		return { kind: "log", target: targetPath };
	}
	if (lowered === "commit") {
		if (!targetPath) throw new Error("Invalid git:// URL: expected git://commit/<rev>");
		return { kind: "commit", rev: targetPath };
	}
	if (lowered === "branch") {
		if (!targetPath) throw new Error("Invalid git:// URL: expected git://branch/<name>");
		return { kind: "branch", name: targetPath };
	}
	if (lowered === "tag") {
		if (!targetPath) throw new Error("Invalid git:// URL: expected git://tag/<name>");
		return { kind: "tag", name: targetPath };
	}
	if (lowered === "diff") {
		if (!targetPath) return { kind: "diff", mode: "uncommitted" };
		if (targetPath === "staged" || targetPath === "unstaged") return { kind: "diff", mode: targetPath };
		const range = parseRangeSpec(targetPath);
		if (range) return { kind: "diff", mode: range.kind, base: range.base, head: range.head };
		return { kind: "diff", mode: "branch", base: targetPath };
	}
	if (lowered === "show") {
		// Ref names cannot contain `:`, so the first one ends the revision, as in `git show <rev>:<path>`.
		const sep = targetPath.indexOf(":");
		const rev = sep === -1 ? targetPath : targetPath.slice(0, sep);
		if (!rev) throw new Error("Invalid git:// URL: expected git://show/<rev>:<path>");
		return { kind: "show", rev, path: sep === -1 ? "" : targetPath.slice(sep + 1) };
	}
	if (lowered === "tree") {
		throw new Error("git://tree/ is not supported. Use git://show/<rev>:<path> instead.");
	}
	const rev = host ? (targetPath ? `${host}/${targetPath}` : host) : targetPath;
	return { kind: "rev", rev };
}

function shortSha(sha: string): string {
	return sha.slice(0, 7);
}

function commitSubject(message: string): string {
	const firstLine = message.split(/\r?\n/, 1)[0] ?? "";
	return firstLine.trim();
}

function formatHeadLine(head: VcsHeadState): string {
	if (head.branch && head.commit) {
		return `- Branch: \`${head.branch}\` (\`${shortSha(head.commit)}\`)`;
	}
	if (head.branch) {
		return `- Branch: \`${head.branch}\` (unborn)`;
	}
	if (head.commit) {
		return `- Detached HEAD: \`${shortSha(head.commit)}\``;
	}
	return `- HEAD: ${head.kind}`;
}

function formatNumstat(entries: readonly VcsNumstatEntry[]): string[] {
	if (entries.length === 0) return [];
	let totalAdded = 0;
	let totalRemoved = 0;
	const lines: string[] = [];
	for (const entry of entries) {
		if (entry.skipped) {
			lines.push(`- \`${entry.path}\` (skipped: exceeds diff input limit)`);
		} else if (entry.added === undefined && entry.removed === undefined) {
			lines.push(`- \`${entry.path}\` (binary)`);
		} else {
			const added = entry.added ?? 0;
			const removed = entry.removed ?? 0;
			totalAdded += added;
			totalRemoved += removed;
			lines.push(`- \`${entry.path}\` (+${added} -${removed})`);
		}
	}
	lines.unshift(`Files changed: ${entries.length} (+${totalAdded} -${totalRemoved})`, "");
	return lines;
}

function formatCommitMetadata(details: VcsCommitDetails): string[] {
	const lines: string[] = [
		`- Commit: \`${details.sha}\``,
		`- Author: ${details.author.name} <${details.author.email}>`,
	];
	if (details.author.date) {
		lines.push(`- Date: ${details.author.date}`);
	}
	if (details.parents.length > 0) {
		lines.push(`- Parents: ${details.parents.map(parent => `\`${shortSha(parent)}\``).join(", ")}`);
	}
	lines.push("", details.message.trimEnd());
	return lines;
}

function buildResource(
	url: InternalUrl,
	content: string,
	options?: { immutable?: boolean; notes?: string[] },
): InternalResource {
	const normalized = content.endsWith("\n") ? content : `${content}\n`;
	const resource: InternalResource = {
		url: url.rawHref ?? url.href,
		content: normalized,
		contentType: "text/markdown",
		size: Buffer.byteLength(normalized, "utf-8"),
	};
	if (options?.immutable !== undefined) resource.immutable = options.immutable;
	if (options?.notes && options.notes.length > 0) resource.notes = options.notes;
	return resource;
}

async function resolveOverview(
	repo: VcsGitRepo,
	url: InternalUrl,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	const [head, branches, tags, recentCommits, statusSummary, operationKind, worktrees] = await Promise.all([
		repo.head(signal),
		repo.listBranches(false, signal),
		listGitTags(repo),
		repo.logOnelines(OVERVIEW_COMMIT_LIMIT, signal).catch(() => [] as string[]),
		repo.statusSummary(signal).catch(() => null),
		repo.operationKind(signal).catch(() => null),
		repo.worktrees(signal).catch(() => []),
	]);

	const lines: string[] = ["# Git Repository", "", "## HEAD", formatHeadLine(head), ""];

	lines.push("## Working Tree");
	if (statusSummary) {
		const dirty = statusSummary.staged > 0 || statusSummary.unstaged > 0 || statusSummary.untracked > 0;
		if (dirty) {
			lines.push(
				`- Status: ${statusSummary.staged} staged, ${statusSummary.unstaged} unstaged, ${statusSummary.untracked} untracked`,
			);
		} else {
			lines.push("- Status: clean");
		}
		if (operationKind) {
			lines.push(`- Operation: ${operationKind}`);
		}
		lines.push(dirty ? "- Details: `git://status`, `git://diff`" : "- Details: `git://status`");
	} else {
		if (operationKind) {
			lines.push(`- Operation: ${operationKind}`);
		}
		lines.push("- Details: `git://status`");
	}
	lines.push("");

	lines.push(`## Local Branches (${branches.length})`);
	if (branches.length === 0) {
		lines.push("- (none)");
	} else {
		let visibleBranches: string[];
		if (branches.length <= OVERVIEW_BRANCH_LIMIT) {
			visibleBranches = branches;
		} else if (head.branch && branches.includes(head.branch)) {
			const headIdx = branches.indexOf(head.branch);
			visibleBranches =
				headIdx < OVERVIEW_BRANCH_LIMIT
					? branches.slice(0, OVERVIEW_BRANCH_LIMIT)
					: [...branches.slice(0, OVERVIEW_BRANCH_LIMIT - 1), head.branch];
		} else {
			visibleBranches = branches.slice(0, OVERVIEW_BRANCH_LIMIT);
		}
		for (const branch of visibleBranches) {
			const marker = head.branch === branch ? " *(HEAD)*" : "";
			lines.push(`- \`${branch}\`${marker}`);
		}
		if (branches.length > visibleBranches.length) {
			lines.push(`- … (+${branches.length - visibleBranches.length} more)`);
		}
	}
	lines.push("");

	if (worktrees.length > 1) {
		lines.push(`## Worktrees (${worktrees.length})`);
		for (const wt of worktrees) {
			const refLabel = wt.branch
				? wt.branch.replace(/^refs\/heads\//, "")
				: wt.head
					? shortSha(wt.head)
					: "detached";
			lines.push(`- \`${wt.path}\` (\`${refLabel}\`)`);
		}
		lines.push("");
	}

	lines.push(`## Tags (${tags.length})`);
	if (tags.length === 0) {
		lines.push("- (none)");
	} else {
		const visible = tags.slice(0, OVERVIEW_TAG_LIMIT);
		for (const tag of visible) {
			lines.push(`- \`${tag}\``);
		}
		if (tags.length > visible.length) {
			lines.push(`- … (+${tags.length - visible.length} more)`);
		}
	}
	lines.push("");

	lines.push(`## Recent Commits (${recentCommits.length})`);
	if (recentCommits.length === 0) {
		lines.push("- (none)");
	} else {
		for (const entry of recentCommits) {
			const spaceIdx = entry.indexOf(" ");
			if (spaceIdx === -1) {
				lines.push(`- \`${entry}\``);
			} else {
				lines.push(`- \`${entry.slice(0, spaceIdx)}\` ${entry.slice(spaceIdx + 1)}`);
			}
		}
	}

	return buildResource(url, lines.join("\n"), { immutable: false });
}

async function renderPatchSection(
	repo: VcsGitRepo,
	diffOptions: VcsDiffOptions,
	context: ResolveContext | undefined,
	signal: AbortSignal | undefined,
): Promise<{ lines: string[]; notes: string[] }> {
	const canSpill = Boolean(context?.session?.allocateOutputArtifact);
	const maxBytes = canSpill ? MAX_RENDERED_PATCH_BYTES : INLINE_PATCH_BYTES;
	try {
		const rawPatch = await repo.diffText(
			{
				...diffOptions,
				maxBytes,
				maxInputBytes: MAX_DIFF_INPUT_BYTES,
				skipLargeFiles: true,
			},
			signal,
		);
		const patch = rawPatch.trimEnd();
		if (!patch) return { lines: [], notes: [] };
		const patchBytes = Buffer.byteLength(patch, "utf8");
		if (patchBytes > INLINE_PATCH_BYTES) {
			if (canSpill && context?.session) {
				const artifactId = await saveOutputArtifact(context.session, rawPatch);
				if (artifactId) {
					const url = spillUrl(artifactId);
					let lineCount = 1;
					for (let i = 0; i < patch.length; i++) {
						if (patch.charCodeAt(i) === 10) lineCount++;
					}
					return {
						lines: [
							"",
							"## Patch",
							`Full patch (${formatBytes(patchBytes)}, ${lineCount} lines) saved to \`${url}\`.`,
							"- Scope to a file/dir: append `?path=<path>` to this `git://` URL",
						],
						notes: [`Full patch saved to ${url}`],
					};
				}
			}
			if (canSpill) {
				return {
					lines: [
						"",
						`[Patch (${formatBytes(patchBytes)}) exceeds the 64 KiB inline limit and could not be saved to an artifact; stats only. Append ?path=<path> to scope.]`,
					],
					notes: ["Patch omitted: larger than 64 KiB and the artifact could not be saved"],
				};
			}
			return {
				lines: ["", "[Patch exceeds 64 KiB; stats only. Append ?path=<path> to scope.]"],
				notes: ["Patch omitted: larger than 64 KiB"],
			};
		}
		return {
			lines: ["", "## Patch", "```diff", patch, "```"],
			notes: [],
		};
	} catch (err) {
		if (!vcs.isVcsError(err) || err.code !== "OutputTooLarge") throw err;
		const limitLabel = canSpill ? "64 MiB" : "64 KiB";
		return {
			lines: [
				"",
				canSpill
					? "[Patch exceeds 64 MiB; stats only.]"
					: "[Patch exceeds 64 KiB; stats only. Append ?path=<path> to scope.]",
				...(canSpill ? ["- Scope to a file/dir: append `?path=<path>` to this `git://` URL"] : []),
			],
			notes: [`Patch omitted: larger than ${limitLabel}`],
		};
	}
}

const STATS_TOO_LARGE = "[Stats unavailable: diff exceeds limits.]";

/**
 * Per-file stats, or `undefined` when they exceed the backend's capture limit
 * (the `git diff --numstat` subprocess used for reftable repositories).
 */
async function loadNumstat(
	repo: VcsGitRepo,
	options: VcsDiffOptions,
	signal: AbortSignal | undefined,
): Promise<VcsNumstatEntry[] | undefined> {
	try {
		return await repo.numstat(options, signal);
	} catch (err) {
		if (!vcs.isVcsError(err) || err.code !== "OutputTooLarge") throw err;
		return undefined;
	}
}

async function resolveCommit(
	repo: VcsGitRepo,
	rev: string,
	url: InternalUrl,
	context: ResolveContext | undefined,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	let details: VcsCommitDetails;
	try {
		details = await repo.commitDetails(rev, signal);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Git commit '${rev}' could not be resolved: ${message}.`);
	}

	const { statOnly, files } = parseDiffQuery(url);
	const diffBase = details.parents[0];
	const diffOptions: VcsDiffOptions = {
		base: diffBase,
		head: details.sha,
		maxInputBytes: MAX_DIFF_INPUT_BYTES,
		skipLargeFiles: true,
		...(files.length > 0 ? { files } : {}),
	};
	const [statsResult, patchResult] = await Promise.all([
		loadNumstat(repo, diffOptions, signal).then(
			stats => ({ ok: true as const, stats }),
			err => ({ ok: false as const, err }),
		),
		statOnly
			? Promise.resolve({ ok: true as const, section: { lines: [] as string[], notes: [] as string[] } })
			: renderPatchSection(repo, diffOptions, context, signal).then(
					section => ({ ok: true as const, section }),
					err => ({ ok: false as const, err }),
				),
	]);

	// A commit at a shallow-clone boundary has parents that were never fetched, so
	// its diff cannot be computed; every other failure is real and propagates.
	const failure = !statsResult.ok ? statsResult.err : !patchResult.ok ? patchResult.err : undefined;
	const shallowBoundary =
		failure !== undefined &&
		!signal?.aborted &&
		details.parents.length > 0 &&
		(await isShallowBoundary(repo, details.sha));
	if (failure !== undefined && !shallowBoundary) throw failure;
	const unavailable = "unavailable: shallow clone boundary, parent commit not fetched";

	const subject = commitSubject(details.message);
	const heading = subject
		? `# Commit \`${shortSha(details.sha)}\`: ${subject}`
		: `# Commit \`${shortSha(details.sha)}\``;
	const lines: string[] = [heading, "", ...formatCommitMetadata(details)];

	const notes: string[] = [];
	if (!statsResult.ok) {
		lines.push("", "## Stats", `[Stats ${unavailable}.]`);
		notes.push(`Stats ${unavailable}`);
	} else if (statsResult.stats === undefined) {
		lines.push("", "## Stats", STATS_TOO_LARGE);
	} else {
		const statLines = formatNumstat(statsResult.stats);
		if (statLines.length > 0) {
			lines.push("", "## Stats", ...statLines);
		} else if (files.length > 0) {
			lines.push("", `No changes matching path filter: ${files.map(file => `\`${file}\``).join(", ")}.`);
		}
	}

	if (patchResult.ok) {
		notes.push(...patchResult.section.notes);
		lines.push(...patchResult.section.lines);
	} else {
		lines.push("", "## Patch", `[Patch ${unavailable}.]`);
		notes.push(`Patch ${unavailable}`);
	}

	return buildResource(url, lines.join("\n"), {
		immutable: FULL_SHA_RE.test(rev) && !shallowBoundary,
		notes,
	});
}

/** Whether `sha` is listed in the repository's `shallow` file (a shallow-clone boundary). */
async function isShallowBoundary(repo: VcsGitRepo, sha: string): Promise<boolean> {
	let text: string;
	try {
		text = await fs.readFile(path.join(repo.info().commonDir, "shallow"), "utf8");
	} catch (err) {
		if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
	return text.split("\n").some(line => line.trim() === sha);
}

async function resolveDiff(
	repo: VcsGitRepo,
	mode: GitDiffMode,
	base: string | undefined,
	head: string | undefined,
	url: InternalUrl,
	context: ResolveContext | undefined,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	const { statOnly, files } = parseDiffQuery(url);
	let options: VcsDiffOptions;
	let heading: string;
	let immutable = false;
	switch (mode) {
		case "uncommitted": {
			// An unborn HEAD has no tree; everything tracked is new relative to the empty tree.
			const headCommit = (await repo.head(signal)).commit;
			options = { base: headCommit ?? EMPTY_TREE };
			heading = headCommit
				? "Uncommitted changes (HEAD → working tree)"
				: "Uncommitted changes (unborn HEAD → working tree)";
			break;
		}
		case "staged":
			options = { cached: true };
			heading = "Staged changes (HEAD → index)";
			break;
		case "unstaged":
			options = {};
			heading = "Unstaged changes (index → working tree)";
			break;
		case "branch": {
			const target = base ?? "HEAD";
			const mergeBase = await repo.mergeBase(target, "HEAD", signal).catch(() => null);
			if (!mergeBase) throw new Error(`git://diff/${target}: no merge base between '${target}' and HEAD`);
			options = { base: mergeBase, head: "HEAD" };
			heading = `Changes on HEAD since \`${target}\` (merge base \`${shortSha(mergeBase)}\` → HEAD)`;
			break;
		}
		case "range": {
			if (!base || !head) throw new Error("Invalid git://diff/<base>..<head> range");
			options = { base, head };
			heading = `Diff: \`${base}\` → \`${head}\``;
			immutable = FULL_SHA_RE.test(base) && FULL_SHA_RE.test(head);
			break;
		}
		case "merge-base": {
			if (!base || !head) throw new Error("Invalid git://diff/<base>...<head> range");
			const mergeBase = await repo.mergeBase(base, head, signal).catch(() => null);
			if (!mergeBase) throw new Error(`git://diff/${base}...${head}: no merge base between '${base}' and '${head}'`);
			options = { base: mergeBase, head };
			heading = `Changes on \`${head}\` since \`${base}\` (merge base \`${shortSha(mergeBase)}\` → \`${head}\`)`;
			break;
		}
	}
	if (files.length > 0) {
		options.files = files;
	}

	const stats = await loadNumstat(
		repo,
		{ ...options, maxInputBytes: MAX_DIFF_INPUT_BYTES, skipLargeFiles: true },
		signal,
	);
	const lines: string[] = [`# ${heading}`, ""];
	if (stats === undefined) {
		lines.push(STATS_TOO_LARGE);
	} else if (stats.length === 0) {
		lines.push("No changes.");
		return buildResource(url, lines.join("\n"), { immutable });
	} else {
		lines.push(...formatNumstat(stats));
	}
	if (statOnly) {
		return buildResource(url, lines.join("\n"), { immutable });
	}

	const patchSection = await renderPatchSection(repo, options, context, signal);
	lines.push(...patchSection.lines);
	return buildResource(url, lines.join("\n"), { immutable, notes: patchSection.notes });
}

async function resolveUpstreamStatus(
	repo: VcsGitRepo,
	head: VcsHeadState,
	signal: AbortSignal | undefined,
): Promise<{ label: string; ahead: number; behind: number } | null> {
	if (!head.branch || !head.commit) return null;
	const [remote, merge] = await Promise.all([
		repo.configGet(`branch.${head.branch}.remote`, signal).catch(() => null),
		repo.configGet(`branch.${head.branch}.merge`, signal).catch(() => null),
	]);
	if (!remote || !merge) return null;
	const mergeShort = merge.replace(/^refs\/heads\//, "");
	const trackingRef = remote === "." ? merge : `refs/remotes/${remote}/${mergeShort}`;
	const label = remote === "." ? mergeShort : `${remote}/${mergeShort}`;
	const upstreamSha = await repo.resolveRef(trackingRef, signal).catch(() => null);
	if (!upstreamSha) return null;
	try {
		const [aheadList, behindList] = await Promise.all([
			repo.revListRange(upstreamSha, head.commit, signal),
			repo.revListRange(head.commit, upstreamSha, signal),
		]);
		return { label, ahead: aheadList.length, behind: behindList.length };
	} catch {
		return null;
	}
}

async function resolveStatus(
	repo: VcsGitRepo,
	url: InternalUrl,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	const untrackedRaw = url.searchParams.get("untracked");
	let untracked: VcsStatusOptions["untracked"] = "normal";
	if (untrackedRaw !== null) {
		const lowered = untrackedRaw.trim().toLowerCase();
		if (lowered !== "no" && lowered !== "normal" && lowered !== "all") {
			throw new Error(`Invalid ?untracked=${untrackedRaw}: expected no, normal, or all`);
		}
		untracked = lowered;
	}
	const pathspecs = url.searchParams.getAll("path").filter(entry => entry.length > 0);

	const [head, operationKind, porcelain] = await Promise.all([
		repo.head(signal),
		repo.operationKind(signal).catch(() => null),
		repo.statusPorcelain(
			{
				untracked,
				nulTerminated: true,
				...(pathspecs.length > 0 ? { pathspecs } : {}),
			},
			signal,
		),
	]);
	const upstream = await resolveUpstreamStatus(repo, head, signal);

	const unmerged: string[] = [];
	const staged: string[] = [];
	const unstaged: string[] = [];
	const untrackedPaths: string[] = [];

	const tokens = porcelain.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i];
		if (!entry || entry.length < 4) continue;
		const x = entry[0]!;
		const y = entry[1]!;
		const xy = entry.slice(0, 2);
		const filePath = entry.slice(3);
		let origPath: string | undefined;
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			origPath = tokens[++i];
		}
		if (xy === "??") {
			untrackedPaths.push(filePath);
			continue;
		}
		if (xy === "!!") continue;
		if (x === "U" || y === "U" || xy === "AA" || xy === "DD") {
			unmerged.push(`- \`${xy}\` \`${filePath}\``);
			continue;
		}
		if (x !== " ") {
			const label = origPath && (x === "R" || x === "C") ? `\`${origPath}\` → \`${filePath}\`` : `\`${filePath}\``;
			staged.push(`- \`${x}\` ${label}`);
		}
		if (y !== " ") {
			const label = origPath && (y === "R" || y === "C") ? `\`${origPath}\` → \`${filePath}\`` : `\`${filePath}\``;
			unstaged.push(`- \`${y}\` ${label}`);
		}
	}

	const lines: string[] = ["# Git Status", "", "## HEAD", formatHeadLine(head)];
	if (upstream) {
		lines.push(`- Upstream: \`${upstream.label}\` (${upstream.ahead} ahead, ${upstream.behind} behind)`);
	}
	if (operationKind) {
		lines.push(`- Operation: ${operationKind}`);
	}
	lines.push("");

	if (unmerged.length === 0 && staged.length === 0 && unstaged.length === 0 && untrackedPaths.length === 0) {
		lines.push(pathspecs.length > 0 ? "No matching changes." : "Clean working tree.");
		return buildResource(url, lines.join("\n"), { immutable: false });
	}

	if (unmerged.length > 0) {
		lines.push(`## Unmerged (${unmerged.length})`, ...unmerged, "");
	}
	if (staged.length > 0) {
		lines.push(`## Staged (${staged.length})`, ...staged, "");
	}
	if (unstaged.length > 0) {
		lines.push(`## Unstaged (${unstaged.length})`, ...unstaged, "");
	}
	if (untrackedPaths.length > 0) {
		lines.push(`## Untracked (${untrackedPaths.length})`, ...untrackedPaths.map(p => `- \`${p}\``), "");
	}
	lines.push("## Diffs");
	if (staged.length > 0) lines.push("- Staged: `git://diff/staged`");
	if (unstaged.length > 0) lines.push("- Unstaged: `git://diff/unstaged`");
	lines.push("- All uncommitted: `git://diff`");
	return buildResource(url, lines.join("\n"), { immutable: false });
}

async function resolveLog(
	repo: VcsGitRepo,
	target: string,
	url: InternalUrl,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	const limitParam = url.searchParams.get("limit");
	let limit = LOG_LIMIT_DEFAULT;
	if (limitParam !== null) {
		const parsedLimit = parsePositiveDecimalInt(limitParam.trim());
		if (!parsedLimit) {
			throw new Error(`Invalid ?limit=${limitParam}: expected positive integer`);
		}
		limit = Math.min(parsedLimit, LOG_LIMIT_MAX);
	}
	const pathParams = url.searchParams.getAll("path").filter(entry => entry.length > 0);
	if (pathParams.length > 1) {
		throw new Error("git://log supports a single ?path=<p> filter");
	}
	const pathFilter = pathParams[0];
	const grep = url.searchParams.get("grep") || undefined;

	let rev: string | undefined;
	let base: string | undefined;
	let headingTarget = "HEAD";
	if (target) {
		headingTarget = target;
		const range = parseRangeSpec(target);
		if (range?.kind === "range") {
			base = range.base;
			rev = range.head;
		} else if (range?.kind === "merge-base") {
			throw new Error(
				`git://log/${target}: symmetric-difference '...' is not supported; use 'git://log/${range.base}..${range.head}' instead`,
			);
		} else {
			rev = target;
		}
	}

	const entries: VcsLogEntry[] = await repo.logCommits(
		{
			...(rev !== undefined ? { rev } : {}),
			...(base !== undefined ? { base } : {}),
			...(pathFilter !== undefined ? { path: pathFilter } : {}),
			...(grep !== undefined ? { grep } : {}),
			limit,
		},
		signal,
	);

	const lines: string[] = [`# Git Log: \`${headingTarget}\``, ""];
	if (entries.length === 0) {
		lines.push("No commits matched.");
	} else {
		for (const entry of entries) {
			const dateOnly = entry.date.slice(0, 10) || entry.date;
			const subject = entry.subject ? ` ${entry.subject}` : "";
			lines.push(`- \`${entry.shortSha}\` (${dateOnly}, ${entry.authorName})${subject}`);
		}
	}
	return buildResource(url, lines.join("\n"), { immutable: false });
}

async function resolveDefaultBaseRef(
	repo: VcsGitRepo,
	branchName: string,
	signal: AbortSignal | undefined,
): Promise<{ label: string; sha: string } | null> {
	const defaultName = await repo.defaultBranch(signal).catch(() => null);
	if (!defaultName || defaultName === branchName) return null;
	const localSha = await repo.resolveRef(`refs/heads/${defaultName}`, signal).catch(() => null);
	if (localSha) return { label: defaultName, sha: localSha };
	const fallbackSha =
		(await repo.resolveRef(defaultName, signal).catch(() => null)) ??
		(await repo.resolveRef(`origin/${defaultName}`, signal).catch(() => null));
	return fallbackSha ? { label: defaultName, sha: fallbackSha } : null;
}

async function resolveBranch(
	repo: VcsGitRepo,
	name: string,
	url: InternalUrl,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	const resolved =
		(await repo.resolveRef(`refs/heads/${name}`, signal).catch(() => null)) ??
		(await repo.resolveRef(name, signal).catch(() => null));
	if (!resolved) {
		throw new Error(`Git branch not found: ${name}`);
	}

	const [details, head, baseRef] = await Promise.all([
		repo.commitDetails(resolved, signal),
		repo.head(signal),
		resolveDefaultBaseRef(repo, name, signal),
	]);

	const lines: string[] = [`# Branch \`${name}\``, ""];
	if (head.branch === name) {
		lines.push("- Status: current HEAD branch");
	}
	if (baseRef) {
		const [aheadList, behindList] = await Promise.all([
			repo.revListRange(baseRef.sha, resolved, signal).catch(() => [] as string[]),
			repo.revListRange(resolved, baseRef.sha, signal).catch(() => [] as string[]),
		]);
		lines.push(`- Compared to \`${baseRef.label}\`: ${aheadList.length} ahead, ${behindList.length} behind`);
	}

	lines.push("", "## Tip Commit", ...formatCommitMetadata(details));

	const commitLines: string[] = [];
	if (head.commit && head.commit === resolved) {
		const onelines = await repo.logOnelines(BRANCH_COMMIT_LIMIT, signal).catch(() => [] as string[]);
		for (const entry of onelines) {
			const spaceIdx = entry.indexOf(" ");
			if (spaceIdx === -1) {
				commitLines.push(`- \`${entry}\``);
			} else {
				commitLines.push(`- \`${entry.slice(0, spaceIdx)}\` ${entry.slice(spaceIdx + 1)}`);
			}
		}
	} else {
		const rangeBase = baseRef?.sha ?? head.commit;
		if (rangeBase && rangeBase !== resolved) {
			const rangeShas = await repo.revListRange(rangeBase, resolved, signal).catch(() => [] as string[]);
			const recentShas = rangeShas.slice(-BRANCH_COMMIT_LIMIT).reverse();
			const recentDetails = await Promise.all(
				recentShas.map(sha => repo.commitDetails(sha, signal).catch(() => null)),
			);
			for (const item of recentDetails) {
				if (!item) continue;
				const subject = commitSubject(item.message);
				commitLines.push(`- \`${shortSha(item.sha)}\`${subject ? ` ${subject}` : ""}`);
			}
		}
	}

	if (commitLines.length > 0) {
		lines.push("", `## Recent Commits (${commitLines.length})`, ...commitLines);
	}

	return buildResource(url, lines.join("\n"), { immutable: false });
}

async function resolveTag(
	repo: VcsGitRepo,
	name: string,
	url: InternalUrl,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	const resolved =
		(await repo.resolveRef(`refs/tags/${name}`, signal).catch(() => null)) ??
		(await repo.resolveRef(name, signal).catch(() => null));
	if (!resolved) {
		throw new Error(`Git tag not found: ${name}`);
	}

	let details: VcsCommitDetails;
	try {
		details = await repo.commitDetails(resolved, signal);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Git tag '${name}' does not resolve to a commit: ${message}`);
	}

	const tagsAtCommit = await repo.tagsAt(details.sha, signal).catch(() => [] as string[]);
	const lines: string[] = [`# Tag \`${name}\``, ""];
	if (resolved !== details.sha) {
		lines.push(`- Tag Object: \`${resolved}\``);
	}
	if (tagsAtCommit.length > 0) {
		lines.push(`- Tags at Commit: ${tagsAtCommit.map(tag => `\`${tag}\``).join(", ")}`);
	}
	lines.push(
		"",
		"## Target Commit",
		...formatCommitMetadata(details),
		"",
		`Full diff: \`git://commit/${details.sha}\``,
	);

	return buildResource(url, lines.join("\n"), { immutable: false });
}

interface ShowRepoCache {
	readonly repo: VcsGitRepo;
	readonly revs: Map<string, Promise<string>>;
}

function resolveShowRev(cache: ShowRepoCache, rev: string, signal: AbortSignal | undefined): Promise<string> {
	// Reftable repositories resolve through `git rev-parse`, where a leading `-` reads as an option.
	if (rev.startsWith("-")) throw new Error(`Invalid git revision: ${rev}`);
	const cached = cache.revs.get(rev);
	if (cached) return cached;
	const promise = cache.repo.resolveRef(rev, signal).then(sha => {
		if (!sha) throw new Error(`Git revision not found: ${rev}`);
		return sha;
	});
	cache.revs.set(rev, promise);
	void promise.catch(() => {
		if (cache.revs.get(rev) === promise) cache.revs.delete(rev);
	});
	return promise;
}

/**
 * Resolves `git://show/<rev>:<path>`: one tree entry as of `<rev>`, without checking it out. UTF-8 files
 * resolve to text; other blobs (and every PDF) resolve to bytes, which `read` decodes like a local file.
 * Directories list their entries; symlinks and submodules describe themselves.
 *
 * Throws when `<rev>` does not resolve, `<path>` is missing at `<rev>`, or the blob exceeds 32 MiB.
 */
async function resolveShow(
	cache: ShowRepoCache,
	rev: string,
	entryPath: string,
	url: InternalUrl,
	context: ResolveContext | undefined,
): Promise<InternalResource<string | Buffer>> {
	const { repo } = cache;
	const signal = context?.signal;
	const sha = await resolveShowRev(cache, rev, signal);
	const shown = entryPath || ".";
	const entry = await repo.treeEntryInfo(sha, entryPath, signal);
	if (!entry) throw new Error(`Path not found at git revision ${rev}: ${shown}`);

	const resource = (content: string | Buffer, contentType: string): InternalResource<string | Buffer> => ({
		url: url.rawHref ?? url.href,
		content,
		contentType,
		size: typeof content === "string" ? Buffer.byteLength(content, "utf-8") : content.length,
		// No edit path reaches a revision's tree, so reads never mint hashline anchors.
		immutable: true,
		...(context?.snapshot === true ? { cacheable: true } : {}),
	});
	switch (entry.kind) {
		case VcsTreeNodeKind.Tree: {
			let listing = "";
			if (!context?.skipDirectoryListing) {
				const entries = await repo.readTreeDir(sha, entryPath, signal);
				listing = formatDirectoryListing(
					entries.map(item => ({ name: item.name, isDirectory: item.kind === VcsTreeNodeKind.Tree })),
				);
			}
			const directory = resource(listing, "text/plain");
			directory.isDirectory = true;
			return directory;
		}
		case VcsTreeNodeKind.Submodule:
			return resource(`Submodule (gitlink) at ${shown} (${rev})`, "text/plain");
		case VcsTreeNodeKind.Symlink: {
			if (entry.size > MAX_SYMLINK_TARGET_BYTES) {
				throw new Error(
					`Symlink '${shown}' at git revision ${rev} has a ${formatBytes(entry.size)} target, exceeding the ${formatBytes(MAX_SYMLINK_TARGET_BYTES)} limit.`,
				);
			}
			const { data } = await repo.readTreeBlob(sha, entryPath, MAX_SYMLINK_TARGET_BYTES, signal);
			return resource(`Symlink at ${shown} (${rev}) -> ${data.toString("utf8")}`, "text/plain");
		}
		case VcsTreeNodeKind.Blob: {
			if (entry.size > MAX_SHOW_BLOB_BYTES) {
				throw new Error(
					`File '${shown}' at git revision ${rev} is ${formatBytes(entry.size)}, exceeding the ${formatBytes(MAX_SHOW_BLOB_BYTES)} read limit.`,
				);
			}
			const { data } = await repo.readTreeBlob(sha, entryPath, MAX_SHOW_BLOB_BYTES, signal);
			// A PDF can be plain ASCII; as bytes, `read` still converts it.
			const text = path.extname(entryPath).toLowerCase() === ".pdf" ? null : decodeUtf8Text(data);
			return text === null
				? resource(data, "application/octet-stream")
				: resource(text, contentTypeForPath(entryPath));
		}
	}
}

/**
 * Handler for `git://` URLs: repository overview, commits, branches, tags, and files at a revision.
 */
export class GitProtocolHandler implements ProtocolHandler {
	readonly scheme = "git";
	readonly spec: SchemeSpec = { backing: "virtual", selectors: "lines", immutable: false };
	readonly #showCaches = new WeakMap<ResolveContext, Map<string, ShowRepoCache>>();

	#showRepo(cwd: string, context: ResolveContext | undefined): ShowRepoCache {
		let caches = context?.snapshot === true ? this.#showCaches.get(context) : undefined;
		const cached = caches?.get(cwd);
		if (cached) return cached;
		const repo = vcs.git(cwd);
		if (!repo) throw new Error(`git:// requires a git repository (not found from '${cwd}')`);
		const cache: ShowRepoCache = { repo, revs: new Map() };
		if (context?.snapshot === true) {
			if (!caches) {
				caches = new Map();
				this.#showCaches.set(context, caches);
			}
			caches.set(cwd, cache);
		}
		return cache;
	}

	promptDoc(): string {
		return gitDoc.trim();
	}

	promptReference(): string {
		return gitReferenceDoc.trim();
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource<string | Buffer>> {
		const parsed = parseGitUrl(url);
		const cwd = resolveCwd(context);
		if (parsed.kind === "show") {
			return resolveShow(this.#showRepo(cwd, context), parsed.rev, parsed.path, url, context);
		}
		const repo = vcs.git(cwd);
		if (!repo) {
			throw new Error(`git:// requires a git repository (not found from '${cwd}')`);
		}
		const signal = context?.signal;
		switch (parsed.kind) {
			case "overview":
				return resolveOverview(repo, url, signal);
			case "status":
				return resolveStatus(repo, url, signal);
			case "log":
				return resolveLog(repo, parsed.target, url, signal);
			case "commit":
			case "rev":
				return resolveCommit(repo, parsed.rev, url, context, signal);
			case "branch":
				return resolveBranch(repo, parsed.name, url, signal);
			case "tag":
				return resolveTag(repo, parsed.name, url, signal);
			case "diff":
				return resolveDiff(repo, parsed.mode, parsed.base, parsed.head, url, context, signal);
		}
	}

	/** Lists a `git://show/<rev>:<dir>` tree for shell traversal; symlinks and submodules read as files. */
	async readDirectory(url: InternalUrl, context?: ResolveContext): Promise<ShellFsDirEntry[]> {
		const parsed = parseGitUrl(url);
		if (parsed.kind !== "show") throw new Error(`Not a directory: ${url.rawHref ?? url.href}`);
		const cwd = resolveCwd(context);
		const cache = this.#showRepo(cwd, context);
		const signal = context?.signal;
		const sha = await resolveShowRev(cache, parsed.rev, signal);
		const entries = await cache.repo.readTreeDir(sha, parsed.path, signal);
		return entries.map(item => ({
			name: item.name,
			fileType: item.kind === VcsTreeNodeKind.Tree ? ShellFsFileType.Dir : ShellFsFileType.File,
		}));
	}

	async complete(query = "", context?: ResolveContext): Promise<UrlCompletion[]> {
		try {
			const repo = vcs.git(resolveCwd(context));
			if (!repo) return [];
			const signal = context?.signal;
			const [branches, commits, tags] = await Promise.all([
				repo.listBranches(false, signal).catch(() => [] as string[]),
				repo.logOnelines(COMPLETE_COMMIT_LIMIT, signal).catch(() => [] as string[]),
				listGitTags(repo).catch(() => [] as string[]),
			]);

			const candidates: UrlCompletion[] = [
				{ value: "status", label: "status", description: "working-tree status" },
				{ value: "log", label: "log", description: "commit history" },
				{ value: "diff", label: "diff", description: "uncommitted changes" },
				{ value: "diff/staged", label: "diff/staged", description: "staged changes" },
				{ value: "diff/unstaged", label: "diff/unstaged", description: "unstaged changes" },
			];
			for (const branch of branches.slice(0, COMPLETE_BRANCH_LIMIT)) {
				candidates.push({
					value: `branch/${branch}`,
					label: branch,
					description: "branch",
				});
			}
			for (const entry of commits) {
				const spaceIdx = entry.indexOf(" ");
				const sha = spaceIdx === -1 ? entry : entry.slice(0, spaceIdx);
				const subject = spaceIdx === -1 ? "" : entry.slice(spaceIdx + 1);
				if (!sha) continue;
				candidates.push({
					value: `commit/${sha}`,
					label: sha,
					description: subject || "commit",
				});
			}
			for (const tag of tags.slice(0, COMPLETE_TAG_LIMIT)) {
				candidates.push({
					value: `tag/${tag}`,
					label: tag,
					description: "tag",
				});
			}

			const normalizedQuery = query.trim().toLowerCase();
			if (!normalizedQuery) return candidates;
			return candidates.filter(candidate =>
				[candidate.value, candidate.label ?? "", candidate.description ?? ""].some(part =>
					part.toLowerCase().includes(normalizedQuery),
				),
			);
		} catch {
			return [];
		}
	}
}
