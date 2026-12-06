/** `always-ask-cached` keys for search tools, so a search cannot leak what a `read` of the same path prompts for. */
import { isReadableUrlPath } from "./details/read";
import * as fs from "node:fs";
import { InternalUrlRouter } from "../internal-urls/router";
import { approvalDirectoryKey } from "./approval-cache";
import {
	approvalTargetKey,
	approvalTargetResolution,
	approvalTreeSearchKey,
	isApprovalPublicUrl,
} from "./approval-targets";
import type { UnresolvableEquivalentPath } from "@oh-my-pi/pi-utils";
import { normalizePathLikeInput, resolveToCwd } from "./path-utils";

/** List delimiters the execution-side path parser splits a root on. */
export const APPROVAL_ROOT_DELIMITERS = /[;,\s]+/;

/** Roots to key for one raw entry: itself plus the list parts execution fans `a;b`, `a,b`, `a b` out to. */
export function approvalRootCandidates(rawRoot: string): string[] {
	const parts = rawRoot.split(APPROVAL_ROOT_DELIMITERS).filter(part => part.length > 0);
	return parts.length <= 1 ? [rawRoot] : [rawRoot, ...parts];
}

/**
 * Keys for one search call (no roots means the cwd), or `undefined` when none resolves: a file's
 * key, a folder's key, or for `isRecursive` roots its tree key. `splitBase` maps a glob root to the walked folder.
 */
export function searchApprovalCacheTargets(
	roots: readonly string[],
	cwd: string,
	splitBase: (root: string) => string,
	isRecursive: (root: string) => boolean = () => true,
	skipCandidate?: (candidate: string, wholeList: boolean) => boolean,
): readonly (string | UnresolvableEquivalentPath)[] | undefined {
	const keys: (string | UnresolvableEquivalentPath)[] = [];
	const seen = new Set<string | UnresolvableEquivalentPath>();
	for (const rawRoot of roots.length > 0 ? roots : ["."]) {
		const root = normalizePathLikeInput(rawRoot);
		if (root.length === 0) continue;
		const candidates = approvalRootCandidates(root);
		for (const [index, candidate] of candidates.entries()) {
			// A caller's own list syntax (grep's `!glob` exclusions) names parts that search nothing.
			if (skipCandidate?.(candidate, candidates.length > 1 && index === 0)) continue;
			const key = searchRootApprovalKey(normalizePathLikeInput(splitBase(candidate)), cwd, isRecursive(candidate));
			if (key !== undefined && !seen.has(key)) {
				seen.add(key);
				keys.push(key);
			}
		}
	}
	return keys.length > 0 ? keys : undefined;
}

function searchRootApprovalKey(
	root: string,
	cwd: string,
	recursive: boolean,
): string | UnresolvableEquivalentPath | undefined {
	if (root.length === 0) return undefined;
	// A public page is ungated like a public read; a private host is gated like a file.
	if (isReadableUrlPath(root)) return isApprovalPublicUrl(root) ? undefined : approvalTargetKey(cwd, root);
	const router = InternalUrlRouter.instance();
	if (router.canHandle(router.normalize(root))) return approvalTargetKey(cwd, root);
	try {
		const absolute = resolveToCwd(root, cwd);
		if (!fs.statSync(absolute).isDirectory()) return approvalTargetResolution(cwd, root);
		const directoryKey = approvalDirectoryKey(absolute);
		return recursive ? approvalTreeSearchKey(directoryKey) : directoryKey;
	} catch {
		// Unknown URL schemes and missing paths have no filesystem target worth remembering.
		return undefined;
	}
}
