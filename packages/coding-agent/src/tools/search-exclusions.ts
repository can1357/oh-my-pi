import * as path from "node:path";
import { InternalUrlRouter } from "../internal-urls/router";
import {
	normalizePathLikeInput,
	probeLiteralPathExistsSync,
	resolveToCwd,
	splitPathAndSelPreferringLiteralSync,
} from "./path-utils";
import {
	APPROVAL_ROOT_DELIMITERS,
	approvalRootCandidates,
	searchApprovalCacheTargets,
} from "./search-approval-targets";

/**
 * Whether a path entry is a `!glob` exclusion rather than a path to search: it
 * starts with `!` and is confirmed missing on disk once a `:selector` is split
 * off the way `read` splits it, so `!notes.txt:1-2` still reads a real
 * `!notes.txt`, and a dangling `!link` or an inconclusive probe stays a path
 * whose error the search reports. Approval and execution both classify entries
 * through this.
 */
export function isExclusionEntry(entry: string, cwd: string): boolean {
	if (!entry.startsWith("!")) return false;
	return probeLiteralPathExistsSync(splitPathAndSelPreferringLiteralSync(entry, cwd).path, cwd) === "missing";
}

/**
 * Where an anchored exclusion points: one with a `/` that does not start with
 * `**`, resolved against cwd like any tool path. `undefined` for a pattern that
 * matches at any depth, `null` for one that resolves to no filesystem path.
 */
function anchoredExclusionPath(pattern: string, cwd: string): string | null | undefined {
	if (!pattern.includes("/") || pattern.startsWith("**")) return undefined;
	try {
		return resolveToCwd(pattern, cwd);
	} catch {
		return null;
	}
}

/** `target` relative to `root` with `/` separators, or `undefined` unless it lies strictly inside `root`. */
function relativeInside(root: string, target: string): string | undefined {
	const relative = path.relative(root, target);
	// Across Windows drives `path.relative` returns an absolute path.
	if (relative === "" || path.isAbsolute(relative)) return undefined;
	const posix = relative.split(path.sep).join("/");
	return posix === ".." || posix.startsWith("../") ? undefined : posix;
}

/**
 * Rebase `!glob` exclusions, written relative to cwd, onto one search root for
 * the native walk, which matches them against root-relative paths. A pattern with
 * no `/` (or starting with `**`) matches at any depth and passes through; any
 * other is anchored to the root with a leading `/` (`!./gen` must not drop
 * `sub/gen`); one naming a place outside this root has nothing to exclude there.
 */
export function exclusionsForRoot(patterns: readonly string[], cwd: string, root: string): string[] | undefined {
	const rebased: string[] = [];
	const internalRoot = InternalUrlRouter.instance().canHandle(root);
	for (const raw of patterns) {
		// Windows separators and trailing separators normalized away.
		const pattern = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
		if (!pattern) continue;
		const target = anchoredExclusionPath(pattern, cwd);
		if (target === undefined) {
			rebased.push(pattern);
			continue;
		}
		if (internalRoot || target === null) continue;
		const relative = relativeInside(root, target);
		if (relative !== undefined) rebased.push(`/${relative}`);
	}
	return rebased.length > 0 ? rebased : undefined;
}

/**
 * {@link searchApprovalCacheTargets} for a tool whose path list accepts `!glob`
 * exclusions (searching cwd when every entry is one).
 */
export function exclusionAwareApprovalCacheTargets(
	roots: readonly string[],
	cwd: string,
	splitBase: (root: string) => string,
	isRecursive?: (root: string) => boolean,
	guardedCwd?: string,
): readonly string[] | undefined {
	// `!glob` exclusions search nothing and key nothing. A whole list holding one keys itself only when
	// it is a real path (execution then searches it literally); its other parts key as usual.
	const skipCandidate = (candidate: string, wholeList: boolean) =>
		wholeList
			? approvalRootCandidates(candidate)
					.slice(1)
					.some(part => isExclusionEntry(part, cwd)) &&
				probeLiteralPathExistsSync(
					splitPathAndSelPreferringLiteralSync(candidate, cwd, guardedCwd).path,
					cwd,
					guardedCwd,
				) === "missing"
			: isExclusionEntry(candidate, cwd);
	// Execution searches cwd when every entry it splits out is an exclusion, and how it splits a list
	// depends on its own parser (braces, empty fields, which parts resolve). Rather than re-derive that,
	// any exclusion in a list keys cwd too: over-keying only adds a prompt, under-keying auto-allows a
	// recursive cwd read.
	const hasExclusion = roots.some(root => {
		const list = normalizePathLikeInput(root);
		return (
			isExclusionEntry(list, cwd) ||
			list.split(APPROVAL_ROOT_DELIMITERS).some(part => part.length > 0 && isExclusionEntry(part, cwd))
		);
	});
	return searchApprovalCacheTargets(
		hasExclusion ? [...roots, "."] : roots,
		cwd,
		splitBase,
		isRecursive,
		skipCandidate,
		guardedCwd,
	);
}
