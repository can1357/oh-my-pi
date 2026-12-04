/** `always-ask-cached` grant keys shared by every path-based tool: one approved target, one key. */
import { isReadableUrlPath } from "./details/read";
import * as fs from "node:fs";
import { InternalUrlRouter } from "../internal-urls/router";
import type { UnresolvableEquivalentPath } from "@oh-my-pi/pi-utils";
import { approvalCacheKeyForPath, isRememberableApprovalPath } from "./approval-cache";
import { resolveToCwd } from "./path-utils";

/** Key prefix for a recursive search of a tree: opaque, so no folder or file grant matches it. */
const APPROVAL_TREE_SEARCH_PREFIX = "tree\0";

/** Private IPv4 ranges as `[first octet, second octet low, high]`; 224+ (multicast, reserved) is private too. */
const PRIVATE_IPV4: readonly (readonly [number, number, number])[] = [
	[0, 0, 255],
	[10, 0, 255],
	[127, 0, 255],
	[192, 168, 168],
	[172, 16, 31],
	[169, 254, 254],
	[100, 64, 127],
];

/** Entries a listing scans before it stops: the counts become lower bounds, and huge folders cannot stall a prompt. */
const APPROVAL_FOLDER_SCAN_LIMIT = 200;

/**
 * Cache key for a recursive search: it reads below subfolders, so only a grant for that same tree covers it.
 * A string directory key is a string tree key. Only an unresolvable directory comes back as the object,
 * so a caller that already narrowed to a real directory keeps a grant key it can record as text.
 */
export function approvalTreeSearchKey(directoryKey: string): string;
export function approvalTreeSearchKey(directoryKey: UnresolvableEquivalentPath): UnresolvableEquivalentPath;
export function approvalTreeSearchKey(
	directoryKey: string | UnresolvableEquivalentPath,
): string | UnresolvableEquivalentPath;
export function approvalTreeSearchKey(
	directoryKey: string | UnresolvableEquivalentPath,
): string | UnresolvableEquivalentPath {
	// An unresolvable directory stays the object. Prefixing its text would mint a fresh string that
	// the sentinel check does not recognize, and every such directory would share that one grant key.
	if (!isRememberableApprovalPath(directoryKey)) return directoryKey;
	return `${APPROVAL_TREE_SEARCH_PREFIX}${directoryKey}`;
}

/** The folder key a tree key was minted from, or `undefined` when the key is not a tree key. */
export function approvalTreeSearchFolderKey(key: string): string | undefined {
	return key.startsWith(APPROVAL_TREE_SEARCH_PREFIX) ? key.slice(APPROVAL_TREE_SEARCH_PREFIX.length) : undefined;
}

/** Whether a readable URL's host is public, so Ask and remember can leave it ungated. */
export function isApprovalPublicUrl(url: string): boolean {
	let host: string;
	try {
		// A readable URL may be written without a scheme (`www.example.com/docs`).
		host = URL.canParse(url) ? new URL(url).hostname : new URL(`https://${url}`).hostname;
	} catch {
		return false;
	}
	// Brackets wrap IPv6 literals; a trailing dot (`localhost.`) names the same host.
	host = host
		.toLowerCase()
		.replace(/^\[(.*)\]$/, "$1")
		.replace(/\.+$/, "");
	// Intranet names: a single label, or a reserved local suffix.
	if (!host.includes(".") || /\.(local|localhost|internal)$/.test(host)) return false;
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (v4) {
		const a = Number(v4[1]);
		const b = Number(v4[2]);
		return a < 224 && !PRIVATE_IPV4.some(([first, low, high]) => a === first && b >= low && b <= high);
	}
	// IPv6 literals: loopback, link-local, unique-local and v4-mapped ranges are private.
	return !host.includes(":") || !(host === "::1" || /^(fe80:|fc|fd|::ffff:)/.test(host));
}

/** Whether a grant target names a file (a missing path counts) rather than a directory, tree key, or URL. */
export function approvalTargetNamesFile(target: string): boolean {
	if (target.startsWith(APPROVAL_TREE_SEARCH_PREFIX)) return false;
	const router = InternalUrlRouter.instance();
	if (router.canHandle(router.normalize(target)) || isReadableUrlPath(target)) return false;
	try {
		return !fs.statSync(target).isDirectory();
	} catch {
		return true;
	}
}

/**
 * One tool argument's approval-cache key, or `undefined` when blank or when the path has no physical
 * destination. An unresolved path is omitted rather than returned as text: that text would be one
 * shared grant key for every such target, and passing it to `path.resolve` would cancel its `..`
 * segments into a real path. Callers that must still prompt for it use {@link approvalTargetResolution}.
 */
export function approvalTargetKey(cwd: string, target: string): string | undefined {
	const resolved = approvalTargetResolution(cwd, target);
	return isRememberableApprovalPath(resolved) ? resolved : undefined;
}

/**
 * {@link approvalTargetKey}, except a path with no physical destination returns the
 * {@link UnresolvableEquivalentPath} object itself. Its text is not a key and must not be resolved.
 */
export function approvalTargetResolution(cwd: string, target: string): string | UnresolvableEquivalentPath | undefined {
	// Trimming only tests for blank input: surrounding spaces are real filename bytes.
	const trimmed = target.trim();
	if (trimmed.length === 0) return undefined;
	const router = InternalUrlRouter.instance();
	const normalized = router.normalize(trimmed);
	if (router.canHandle(normalized)) return normalized;
	if (isReadableUrlPath(trimmed)) return trimmed;
	try {
		return approvalCacheKeyForPath(resolveToCwd(target, cwd));
	} catch {
		return target;
	}
}

/** What a folder grant on a directory reaches: its own entries, `limit` of them named. */
export interface ApprovalFolderListing {
	/** Sorted names, folders with a trailing slash; `rest` more are counted but not named. */
	readonly entries: readonly string[];
	readonly rest: number;
	readonly folders: number;
	readonly files: number;
	readonly total: number;
	/** The scan stopped at its bound, so the counts are lower bounds. */
	readonly truncated: boolean;
}

/** The entries one level inside `directory` for the approval prompt, or `undefined` when it is unreadable. */
export async function approvalFolderListing(
	directory: string,
	limit: number,
): Promise<ApprovalFolderListing | undefined> {
	let handle: fs.Dir;
	try {
		handle = await fs.promises.opendir(directory);
	} catch {
		return undefined;
	}
	const scanned: string[] = [];
	let folders = 0;
	let truncated = false;
	try {
		for await (const entry of handle) {
			if (scanned.length >= APPROVAL_FOLDER_SCAN_LIMIT) {
				truncated = true;
				break;
			}
			if (entry.isDirectory()) folders++;
			scanned.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
		}
	} catch {
		// Show whatever a folder that fails midway managed to list.
	} finally {
		await handle.close().catch(() => {});
	}
	scanned.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const total = scanned.length;
	const entries = scanned.slice(0, limit);
	return { entries, rest: total - entries.length, folders, files: total - folders, total, truncated };
}
