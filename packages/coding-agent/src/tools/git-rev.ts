import * as path from "node:path";
import { type GitTreeTarget, type VcsGitRepo, VcsTreeNodeKind } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";
import { UrlFsError } from "../internal-urls/url-filesystem";
import type { ToolSession } from ".";
import { isReadableUrlPath } from "./details/read";
import { resolveToCwd, type SearchScopeStatFs } from "./path-utils";
import { ToolError } from "./tool-errors";

export interface ResolvedGitRev {
	repo: VcsGitRepo;
	repoRoot: string;
	rev: string;
	commitSha: string;
	gitTree: GitTreeTarget;
	scopeFs: SearchScopeStatFs;
}

export interface HistoricalApprovalTarget {
	key: string;
	kind: "file" | "directory" | "unknown";
}

/**
 * Resolve `target` at `rev` synchronously for `always-ask-cached` and
 * `tools.restrictedFolders`, following committed historical symlinks without
 * canonicalizing worktree symlinks inside the repository.
 */
export function resolveHistoricalApprovalTargetSync(
	cwd: string,
	rev: string,
	target: string,
	options: { followFinal: boolean },
): HistoricalApprovalTarget | undefined {
	const trimmedTarget = target.trim();
	if (trimmedTarget.length === 0) return undefined;
	const router = InternalUrlRouter.instance();
	const normalizedUrl = router.normalize(trimmedTarget);
	if (router.canHandle(normalizedUrl)) return { key: normalizedUrl, kind: "unknown" };
	if (isReadableUrlPath(trimmedTarget)) return { key: trimmedTarget, kind: "unknown" };
	let abs: string;
	try {
		abs = resolveToCwd(target, cwd);
	} catch {
		return { key: target, kind: "unknown" };
	}
	let resolvedAbs = path.resolve(abs);
	let kind: HistoricalApprovalTarget["kind"] = "unknown";
	const repo = vcs.git(cwd);
	if (repo) {
		const repoRoot = repo.info().repoRoot;
		try {
			const rel = toRepoRelPath(repoRoot, abs);
			const canonicalRoot = resolveEquivalentPath(repoRoot, { throughMissing: true });
			const trimmedRev = rev.trim();
			let resolved: { path: string; kind: VcsTreeNodeKind } | null = null;
			if (trimmedRev.length > 0 && !trimmedRev.startsWith("-")) {
				try {
					resolved = repo.resolveTreePathSync(trimmedRev, rel, options.followFinal) ?? null;
				} catch {
					resolved = null;
				}
			}
			const effectiveRel = resolved ? resolved.path : rel;
			resolvedAbs = effectiveRel ? path.join(canonicalRoot, ...effectiveRel.split("/")) : canonicalRoot;
			kind = resolved === null ? "unknown" : resolved.kind === VcsTreeNodeKind.Tree ? "directory" : "file";
		} catch {
			// Path escapes repoRoot; keep lexical path without worktree leaf canonicalization.
		}
	}
	return { key: process.platform === "win32" ? resolvedAbs.toLowerCase() : resolvedAbs, kind };
}

/** Resolve `rev` against the session's git repository once, failing cleanly if missing. */
export async function resolveGitRev(session: ToolSession, rev: string, signal?: AbortSignal): Promise<ResolvedGitRev> {
	const trimmed = rev.trim();
	if (!trimmed) {
		throw new ToolError("Git revision `rev` must be non-empty.");
	}
	if (trimmed.startsWith("-")) {
		throw new ToolError(`Invalid git revision \`rev\`: ${trimmed}`);
	}
	const cwd = session.cwd;
	const repo = vcs.git(cwd);
	if (!repo) {
		throw new ToolError(`\`rev\` requires a git repository (not found from '${cwd}')`);
	}
	const commitSha = await repo.resolveRef(trimmed, signal);
	if (!commitSha) {
		throw new ToolError(`Git revision not found: ${trimmed}`);
	}
	const repoRoot = repo.info().repoRoot;
	const scopeFs: SearchScopeStatFs = {
		async stat(target: string): Promise<{ type: "file" | "directory" | "other"; size: number }> {
			const absTarget = path.resolve(cwd, target);
			const rel = toRepoRelPath(repoRoot, absTarget);
			const resolved = await repo.resolveTreePath(commitSha, rel, true, signal);
			if (!resolved) {
				throw new UrlFsError("ENOENT", `Path not found at git revision ${trimmed}: ${rel || "."}`);
			}
			const type =
				resolved.kind === VcsTreeNodeKind.Tree
					? "directory"
					: resolved.kind === VcsTreeNodeKind.Blob
						? "file"
						: "other";
			return { type, size: resolved.size };
		},
	};
	return {
		repo,
		repoRoot,
		rev: trimmed,
		commitSha,
		gitTree: { repoRoot, rev: commitSha },
		scopeFs,
	};
}

/** Compute a POSIX repo-relative path for `absPath`, rejecting escapes outside `repoRoot`. */
export function toRepoRelPath(repoRoot: string, absPath: string): string {
	const resolvedRoot = path.resolve(repoRoot);
	const resolvedTarget = path.resolve(absPath);
	const lexicalRel = path.relative(resolvedRoot, resolvedTarget);
	if (lexicalRel === "" || lexicalRel === ".") return "";
	if (lexicalRel !== ".." && !lexicalRel.startsWith(`..${path.sep}`) && !path.isAbsolute(lexicalRel)) {
		return lexicalRel.split(path.sep).join("/");
	}

	// Reconcile root aliases (e.g. macOS /var -> /private/var, Windows 8.3/extended prefixes)
	// via resolveEquivalentPath on the root and strict ancestors of `resolvedTarget`, never
	// canonicalizing the target leaf itself (which could follow an unrelated worktree symlink
	// when the historical tree has a regular file).
	const realRoot = resolveEquivalentPath(resolvedRoot, { throughMissing: true });
	const tail: string[] = [path.basename(resolvedTarget)];
	let cur = path.dirname(resolvedTarget);
	while (true) {
		const realCur = resolveEquivalentPath(cur);
		if (realCur === realRoot) {
			return tail.join("/");
		}
		const subRel = path.relative(realRoot, realCur);
		if (subRel !== "" && subRel !== ".." && !subRel.startsWith(`..${path.sep}`) && !path.isAbsolute(subRel)) {
			return [...subRel.split(path.sep), ...tail].join("/");
		}
		if (tail.length === 1 && path.join(realCur, tail[0]) === realRoot) {
			return "";
		}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		tail.unshift(path.basename(cur));
		cur = parent;
	}

	throw new ToolError(`Path escapes repository root '${resolvedRoot}': ${absPath}`);
}

/** Reject internal/external URLs when `rev` is provided. */
export function rejectNonLocalPathsForRev(paths: readonly string[]): void {
	const router = InternalUrlRouter.instance();
	for (const entry of paths) {
		const trimmed = entry.trim();
		if (!trimmed) continue;
		if (/^(?:https?|ftp|ws|wss):\/\//i.test(trimmed) || isReadableUrlPath(trimmed)) {
			throw new ToolError(`Cannot combine \`rev\` with URL: ${trimmed}`);
		}
		const normalized = router.normalize(trimmed);
		if (router.canHandle(normalized)) {
			throw new ToolError(`Cannot combine \`rev\` with internal URL: ${trimmed}`);
		}
	}
}
