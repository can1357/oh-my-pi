/** `always-ask-cached` keys for search tools, so a search cannot leak what a `read` of the same path prompts for. */
import { isReadableUrlPath } from "./details/read";
import * as fs from "node:fs";
import * as path from "node:path";
import { InternalUrlRouter } from "../internal-urls/router";
import { shortenPath } from "../utils/render-utils";
import { truncateForPrompt } from "./approval";
import { approvalDirectoryKey } from "./approval-cache";
import { approvalRevKey, approvalTargetKey, approvalTreeSearchKey, isApprovalPublicUrl } from "./approval-targets";
import { resolveHistoricalApprovalTargetSync } from "./git-rev";
import { normalizePathLikeInput, resolveToCwd } from "./path-utils";

/** List delimiters the execution-side path parser splits a root on. */
export const APPROVAL_ROOT_DELIMITERS = /[;,\s]+/;

/** Roots to key for one raw entry: itself plus the list parts execution fans `a;b`, `a,b`, `a b` out to. */
export function approvalRootCandidates(rawRoot: string): string[] {
	const parts = rawRoot.split(APPROVAL_ROOT_DELIMITERS).filter(part => part.length > 0);
	return parts.length <= 1 ? [rawRoot] : [rawRoot, ...parts];
}

/**
 * Approval prompt rows for a search call: `match` (what it looks for, e.g. the grep pattern) when the
 * tool takes one, then the roots it searches as given — the cwd when none are — so the prompt names
 * what an approval covers.
 */
export function searchApprovalDetails(
	cwd: string,
	roots: readonly string[],
	match?: { label: string; value: unknown },
	rev?: string,
): string[] {
	const given = roots.map(root => root.trim()).filter(root => root.length > 0);
	const where = `Path: ${truncateForPrompt(given.length > 0 ? given.join("; ") : shortenPath(cwd))}`;
	const rows = match
		? [`${match.label}: ${typeof match.value === "string" ? truncateForPrompt(match.value) : "(missing)"}`, where]
		: [where];
	const trimmedRev = rev?.trim();
	if (trimmedRev) {
		rows.push(`Revision: ${truncateForPrompt(trimmedRev)}`);
	}
	return rows;
}

/**
 * Keys for one search call (no roots means the cwd), or `undefined` when none resolves: a file's
 * key, a folder's key, or for `isRecursive` roots its tree key. `splitBase` maps a glob root to the walked folder.
 */
export interface SearchApprovalCacheOptions {
	isRecursive?: (root: string) => boolean;
	skipCandidate?: (candidate: string, wholeList: boolean) => boolean;
	rev?: string;
}

export function searchApprovalCacheTargets(
	roots: readonly string[],
	cwd: string,
	splitBase: (root: string) => string,
	options: SearchApprovalCacheOptions = {},
): readonly string[] | undefined {
	const { isRecursive = () => true, skipCandidate, rev } = options;
	const keys = new Set<string>();
	for (const rawRoot of roots.length > 0 ? roots : ["."]) {
		const root = normalizePathLikeInput(rawRoot);
		if (root.length === 0) continue;
		const candidates = approvalRootCandidates(root);
		for (const [index, candidate] of candidates.entries()) {
			// A caller's own list syntax (grep's `!glob` exclusions) names parts that search nothing.
			if (skipCandidate?.(candidate, candidates.length > 1 && index === 0)) continue;
			const key = searchRootApprovalKey(
				normalizePathLikeInput(splitBase(candidate)),
				cwd,
				isRecursive(candidate),
				rev,
			);
			if (key !== undefined) keys.add(key);
		}
	}
	return keys.size > 0 ? [...keys] : undefined;
}

function searchRootApprovalKey(root: string, cwd: string, recursive: boolean, rev?: string): string | undefined {
	if (root.length === 0) return undefined;
	// A public page is ungated like a public read; a private host is gated like a file.
	if (isReadableUrlPath(root)) return isApprovalPublicUrl(root) ? undefined : approvalTargetKey(cwd, root);
	const router = InternalUrlRouter.instance();
	if (router.canHandle(router.normalize(root))) return approvalTargetKey(cwd, root);
	if (rev !== undefined) {
		const resolved = resolveHistoricalApprovalTargetSync(cwd, rev, root, { followFinal: true });
		if (!resolved) return undefined;
		if (resolved.kind === "file") {
			return approvalRevKey(rev, resolved.key);
		}
		const directoryKey = resolved.key.endsWith(path.sep) ? resolved.key : `${resolved.key}${path.sep}`;
		const baseKey = recursive ? approvalTreeSearchKey(directoryKey) : directoryKey;
		return approvalRevKey(rev, baseKey);
	}
	try {
		const absolute = resolveToCwd(root, cwd);
		if (!fs.statSync(absolute).isDirectory()) return approvalTargetKey(cwd, root);
		const directoryKey = approvalDirectoryKey(absolute);
		return recursive ? approvalTreeSearchKey(directoryKey) : directoryKey;
	} catch {
		// Unknown URL schemes and missing paths have no filesystem target worth remembering.
		return undefined;
	}
}
