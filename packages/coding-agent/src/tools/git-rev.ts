import * as fs from "node:fs";
import * as path from "node:path";
import { type GitTreeTarget, type VcsGitRepo, type VcsTreeEntryInfo, VcsTreeNodeKind } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { InternalUrlRouter } from "../internal-urls";
import { UrlFsError } from "../internal-urls/url-filesystem";
import type { ToolSession } from ".";
import { isReadableUrlPath } from "./details/read";
import type { SearchScopeStatFs } from "./path-utils";
import { ToolError } from "./tool-errors";

export interface ResolvedGitRev {
	repo: VcsGitRepo;
	repoRoot: string;
	rev: string;
	commitSha: string;
	gitTree: GitTreeTarget;
	scopeFs: SearchScopeStatFs;
	resolveTreePath(rel: string): Promise<{ rel: string; info: VcsTreeEntryInfo }>;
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
	const MAX_SYMLINK_HOPS = 40;
	const resolveTreePath = async (rel: string): Promise<{ rel: string; info: VcsTreeEntryInfo }> => {
		const normalized = rel.split("/").filter(Boolean).join("/");
		if (normalized === "") {
			const info = (await repo.treeEntryInfo(commitSha, "", signal)) ?? undefined;
			if (!info) {
				throw new UrlFsError("ENOENT", `Path not found at git revision ${trimmed}: .`);
			}
			return { rel: "", info };
		}
		const pending = normalized.split("/");
		const curParts: string[] = [];
		let hops = 0;
		let resolvedInfo: VcsTreeEntryInfo | undefined;
		while (pending.length > 0) {
			const seg = pending.shift()!;
			curParts.push(seg);
			const curPath = curParts.join("/");
			const info = await repo.treeEntryInfo(commitSha, curPath, signal);
			if (!info) {
				throw new UrlFsError("ENOENT", `Path not found at git revision ${trimmed}: ${normalized}`);
			}
			if (info.kind === VcsTreeNodeKind.Symlink) {
				hops += 1;
				if (hops > MAX_SYMLINK_HOPS) {
					throw new UrlFsError("ENOENT", `Too many symlink hops at git revision ${trimmed}: ${normalized}`);
				}
				const linkBlob = await repo.readTreeBlob(commitSha, curPath, 4096, signal);
				const targetStr = linkBlob.data.toString("utf8");
				curParts.pop();
				const parentAbs = curParts.length > 0 ? path.join(repoRoot, ...curParts) : repoRoot;
				const joinedAbs = path.isAbsolute(targetStr) ? targetStr : path.resolve(parentAbs, targetStr);
				const targetRel = toRepoRelPath(repoRoot, joinedAbs);
				curParts.length = 0;
				if (targetRel) {
					pending.unshift(...targetRel.split("/").filter(Boolean));
				}
				resolvedInfo = undefined;
				continue;
			}
			resolvedInfo = info;
		}
		if (!resolvedInfo) {
			const rootInfo = (await repo.treeEntryInfo(commitSha, "", signal)) ?? undefined;
			if (!rootInfo) {
				throw new UrlFsError("ENOENT", `Path not found at git revision ${trimmed}: .`);
			}
			return { rel: "", info: rootInfo };
		}
		return { rel: curParts.join("/"), info: resolvedInfo };
	};
	const scopeFs: SearchScopeStatFs = {
		async stat(target: string): Promise<{ type: "file" | "directory" | "other"; size: number }> {
			const absTarget = path.resolve(cwd, target);
			const rel = toRepoRelPath(repoRoot, absTarget);
			const { info: resolvedInfo } = await resolveTreePath(rel);
			const type =
				resolvedInfo.kind === VcsTreeNodeKind.Tree
					? "directory"
					: resolvedInfo.kind === VcsTreeNodeKind.Blob
						? "file"
						: "other";
			return { type, size: resolvedInfo.size };
		},
	};
	return {
		repo,
		repoRoot,
		rev: trimmed,
		commitSha,
		gitTree: { repoRoot, rev: commitSha },
		scopeFs,
		resolveTreePath,
	};
}

function canonicalizeWithMissingTail(targetPath: string): string {
	const missingSegments: string[] = [];
	let current = path.resolve(targetPath);
	while (true) {
		try {
			const real = fs.realpathSync(current);
			return missingSegments.length === 0 ? real : path.join(real, ...missingSegments.reverse());
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return path.resolve(targetPath);
			missingSegments.push(path.basename(current));
			current = parent;
		}
	}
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

	// Reconcile root aliases (e.g. macOS /var -> /private/var) by canonicalizing
	// `repoRoot` and walking existing strict ancestors of `resolvedTarget`, never
	// calling `realpathSync` on the target leaf itself (which could follow an
	// unrelated worktree symlink when the historical tree has a regular file).
	const realRoot = canonicalizeWithMissingTail(resolvedRoot);
	const tail: string[] = [path.basename(resolvedTarget)];
	let cur = path.dirname(resolvedTarget);
	while (true) {
		try {
			const realCur = fs.realpathSync(cur);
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
		} catch {
			// Ancestor does not exist in worktree; continue walking up.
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
