/**
 * Shared helpers for internal-url protocol handlers that resolve IDs against
 * registered agent sessions.
 */

import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry, agentTranscriptStorage } from "../registry/agent-registry";
import { ensurePersistedRoster, isSessionTreeRef } from "../registry/persisted-agents";
import { CHANGE_JOURNAL_FILE } from "../session/artifacts-dir-entries";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { listSubSessionFiles } from "../session/sub-sessions";
import type { ResolveContext } from "./types";

const extraArtifactsDirs = new Set<string>();
/** Deepest nesting `sessionFilesFromDisk` descends below an artifacts dir. */
const MAX_SCAN_DEPTH = 8;

export function registerArtifactsDir(dir: string): () => void {
	extraArtifactsDirs.add(dir);
	return () => {
		extraArtifactsDirs.delete(dir);
	};
}

export function resetRegisteredArtifactDirsForTests(): void {
	extraArtifactsDirs.clear();
}

/**
 * Snapshot of artifacts dirs for every registered session, deduped.
 *
 * Collects TWO candidate dirs per ref, because a subagent reads from its
 * adopted (root-wide) `ArtifactManager.dir` but its own children are written
 * one level deeper, under `sessionFile.slice(0, -6)` (`task/index.ts`). A
 * depth-2+ subagent's output therefore lives in the write-time dir, not the
 * adopted one, so `agent://` must scan both or it 404s a live nested peer.
 * `addDir` dedup collapses the depth-0 case (both formulas agree) back to a
 * single entry.
 *
 * When `options.preferredDir` is supplied — the caller root's canonical
 * artifact directory, derived from the caller's session file — it is inserted
 * FIRST, ahead of every registry-derived dir. Under A/B same-id conflicts the
 * caller's own root must win even when the process-global registry's single
 * `Main` ref belongs to another root (or the caller's session is not
 * registered at all). Absent a preferred dir, the pre-existing process-global
 * ordering is preserved unchanged.
 */
export function artifactsDirsFromRegistry(options?: {
	preferredDir?: string;
	diskTranscriptsOnly?: boolean;
}): string[] {
	const dirs: string[] = [];
	const addDir = (dir: string | null | undefined) => {
		if (!dir) return;
		if (!dirs.includes(dir)) dirs.push(dir);
	};
	if (options?.preferredDir) addDir(options.preferredDir);
	for (const ref of AgentRegistry.global().list()) {
		if (options?.diskTranscriptsOnly && agentTranscriptStorage(ref)) continue;
		addDir(ref.session?.sessionManager?.getArtifactsDir());
		if (ref.sessionFile) addDir(ref.sessionFile.slice(0, -6));
	}
	for (const dir of extraArtifactsDirs) addDir(dir);
	return dirs;
}

/**
 * Recursively scan artifacts dirs for agent session transcripts, keyed by
 * agent id (the `.jsonl` basename). Used by `history://` so transcripts of
 * agents no longer in the registry (unregistered one-shot helpers, released
 * agents, or any agent after session resume) remain reachable — mirroring how
 * `agent://` reads `.md` outputs straight off disk.
 *
 * Layout follows `task/index.ts`: a subagent's transcript is
 * `<artifactsDir>/<AgentId>.jsonl`, and its own children nest one level deeper
 * under `<artifactsDir>/<AgentId>/<AgentId>.<ChildId>.jsonl`. Advisor
 * transcripts (`__advisor*.jsonl`) are observability-only and excluded;
 * EPERM-rewrite backups (`.bak`) are skipped. When the same id appears in
 * multiple dirs, the first hit wins (registry dirs are scanned first; a
 * `preferredDir` from the caller root is scanned before them). Directory
 * listings are prefetched in parallel; the walk itself stays a sequential
 * depth-first pass so first-hit order is unaffected.
 * `preserveDuplicates` retains every candidate path per id for ambiguity checks.
 */
export function sessionFilesFromDisk(
	preferredDir: string | undefined,
	options: { preserveDuplicates: true },
): Promise<Map<string, string[]>>;
export function sessionFilesFromDisk(
	preferredDir?: string,
	options?: { preserveDuplicates?: false },
): Promise<Map<string, string>>;
export async function sessionFilesFromDisk(
	preferredDir?: string,
	options?: { preserveDuplicates?: boolean },
): Promise<Map<string, string> | Map<string, string[]>> {
	const dirs = artifactsDirsFromRegistry({ diskTranscriptsOnly: true });
	if (preferredDir) dirs.unshift(preferredDir);
	const listings = new Map<string, Promise<Dirent[] | null>>();
	const list = (dir: string, depth: number): Promise<Dirent[] | null> => {
		let listing = listings.get(dir);
		if (listing) return listing;
		listing = readDirEntries(dir);
		listings.set(dir, listing);
		// Fan out to subdirectories as soon as this listing lands. Rejections
		// are surfaced (in walk order) by the awaiting scan below.
		listing.then(
			entries => {
				if (!entries || depth >= MAX_SCAN_DEPTH) return;
				for (const entry of entries) {
					if (entry.isDirectory()) list(path.join(dir, entry.name), depth + 1);
				}
			},
			() => {},
		);
		return listing;
	};
	for (const dir of dirs) list(dir, 0);

	const found = options?.preserveDuplicates ? new Map<string, string[]>() : new Map<string, string>();
	const seenDirs = new Set<string>();
	const recordFile = (dir: string, entry: Dirent): void => {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return;
		if (entry.name === CHANGE_JOURNAL_FILE || entry.name.startsWith("__advisor")) return;
		const id = entry.name.slice(0, -".jsonl".length);
		const file = path.join(dir, entry.name);
		if (options?.preserveDuplicates) {
			const files = found as Map<string, string[]>;
			const candidates = files.get(id);
			if (candidates) candidates.push(file);
			else files.set(id, [file]);
		} else {
			const files = found as Map<string, string>;
			if (!files.has(id)) files.set(id, file);
		}
	};
	const scan = async (dir: string, depth: number): Promise<void> => {
		if (depth > MAX_SCAN_DEPTH || seenDirs.has(dir)) return;
		seenDirs.add(dir);
		const entries = await list(dir, depth);
		if (!entries) return;
		for (const entry of entries) {
			if (entry.isDirectory()) {
				await scan(path.join(dir, entry.name), depth + 1);
				continue;
			}
			recordFile(dir, entry);
		}
	};
	for (const dir of dirs) await scan(dir, 0);
	return found;
}

/** What a caller can read without a registry ref. Custom stores never fall back to disk. */
export async function transcriptFiles(
	root: string | undefined,
	storage: SessionStorage | undefined,
): Promise<Map<string, string>> {
	if (!storage) return sessionFilesFromDisk(root?.slice(0, -6));
	const files = new Map<string, string>();
	if (root) {
		for (const { agentId, file } of await listSubSessionFiles(root, { storage })) {
			if (!files.has(agentId)) files.set(agentId, file);
		}
	}
	return files;
}

/**
 * Custom backend of the caller's saved transcript tree. An unsaved caller has no tree, so it reads like a
 * disk-backed one; its in-memory store holds no child transcripts.
 */
export function callerTranscriptStorage(
	context: Pick<ResolveContext, "sessionFile" | "sessionStorage" | "session"> | undefined,
): SessionStorage | undefined {
	if (!context?.sessionFile) return undefined;
	return customSessionStorage(context.sessionStorage ?? context.session?.sessionManager?.getStorage?.());
}

/** A registry ref must use the caller's backend, and custom lookups are limited to the caller's tree. */
export function isTranscriptRefInScope(
	ref: AgentRef,
	root: string | undefined,
	storage: SessionStorage | undefined,
): boolean {
	return agentTranscriptStorage(ref) === storage && (!storage || (root !== undefined && isSessionTreeRef(ref, root)));
}

/** Directory entries of `dir`, or null when it is missing or not a directory. */
async function readDirEntries(dir: string): Promise<Dirent[] | null> {
	try {
		return await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err) || (err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
		throw err;
	}
}

/**
 * Availability half of the `history://` resolution semantics: true when a
 * transcript for `agentId` can be served from a registered ref's live session
 * or a retained transcript in the caller's backend. Hint surfaces use this
 * so they only advertise `history://<agentId>` links that can actually resolve.
 * A retained key is checked in its own backend, and probing never throws.
 */
export async function hasResolvableTranscript(
	agentId: string,
	context?: Pick<ResolveContext, "sessionFile" | "sessionStorage" | "agentRegistry">,
): Promise<boolean> {
	try {
		const storage = callerTranscriptStorage(context);
		const registry = context?.agentRegistry ?? AgentRegistry.global();
		const root =
			storage && context?.sessionFile
				? await ensurePersistedRoster(registry, context.sessionFile, storage)
				: undefined;
		const lower = agentId.toLowerCase();
		const visible = (ref: AgentRef) => ref.kind !== "advisor" && isTranscriptRefInScope(ref, root, storage);
		let ref = registry.get(agentId);
		if (ref && !visible(ref)) ref = undefined;
		ref ??= registry.list().find(candidate => visible(candidate) && candidate.id.toLowerCase() === lower);
		if (ref?.session) return true;
		// A running worker resolves to a "no transcript yet" note, not an error.
		if (ref?.status === "running") return true;
		if (ref?.sessionFile && (await (storage?.exists(ref.sessionFile) ?? isReadableFile(ref.sessionFile))))
			return true;
		const files = await transcriptFiles(root, storage);
		for (const id of files.keys()) {
			if (id.toLowerCase() === lower) return true;
		}
	} catch {
		// Availability probing is advisory; any filesystem failure means the
		// transcript cannot be promised, never that delivery should fail.
	}
	return false;
}

/** True when `file` exists and is a regular file; never throws. */
async function isReadableFile(file: string): Promise<boolean> {
	try {
		const stat = await fs.stat(file);
		return stat.isFile();
	} catch {
		return false;
	}
}
