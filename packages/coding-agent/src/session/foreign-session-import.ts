import { directoryExists, normalizePathForComparison } from "@oh-my-pi/pi-utils";
import type * as AgyStore from "./agy-session-store";
import type * as ClaudeStore from "./claude-session-store";
import type * as CodexStore from "./codex-session-store";
import type { ForeignSessionInfo, ForeignSessionSource, ForeignSessionStore } from "./foreign-session-store";
import type { SessionInfo } from "./session-listing";
import type { SessionManager } from "./session-manager";

/** Construct the importer for a supported foreign session source. */
export function createForeignSessionStore(source: ForeignSessionSource): ForeignSessionStore {
	if (source === "claude") {
		const { ClaudeSessionStore } = require("./claude-session-store") as typeof ClaudeStore;
		return new ClaudeSessionStore();
	}
	if (source === "agy") {
		const { AgySessionStore } = require("./agy-session-store") as typeof AgyStore;
		return new AgySessionStore();
	}
	const { CodexSessionStore } = require("./codex-session-store") as typeof CodexStore;
	return new CodexSessionStore();
}

const FOREIGN_SOURCE_NAMES: Record<ForeignSessionSource, string> = {
	claude: "Claude",
	codex: "Codex",
	agy: "Antigravity",
};

/** Display name for a supported foreign session source. */
export function foreignSessionSourceName(source: ForeignSessionSource): string {
	return FOREIGN_SOURCE_NAMES[source];
}

/** The session picker's two scopes over foreign sessions, as `omp --resume` has them over its own. */
export interface ForeignSessionListings {
	/** Sessions recorded in the launch directory: the picker opens on these. */
	readonly folder: SessionInfo[];
	/** Every session, behind Tab. */
	readonly all: SessionInfo[];
}

/** Foreign sessions as picker rows, split by whether each was recorded in `cwd`. */
export function foreignSessionListings(sessions: readonly ForeignSessionInfo[], cwd: string): ForeignSessionListings {
	const here = normalizePathForComparison(cwd);
	// Sessions share a handful of directories; resolve each once.
	const inFolder = new Map<string, boolean>();
	const folder: SessionInfo[] = [];
	const all: SessionInfo[] = [];
	for (const info of sessions) {
		const firstMessage = info.firstMessage ?? "(no messages)";
		const row: SessionInfo = {
			path: info.path,
			id: info.id,
			cwd: info.cwd,
			title: info.title,
			created: info.created,
			modified: info.modified,
			messageCount: info.messageCount ?? 0,
			size: 0,
			firstMessage,
			allMessagesText: firstMessage,
		};
		all.push(row);
		let local = inFolder.get(info.cwd);
		if (local === undefined) {
			local = normalizePathForComparison(info.cwd) === here;
			inFolder.set(info.cwd, local);
		}
		if (local) folder.push(row);
	}
	return { folder, all };
}

/** Record where a conversation came from before saving the copy. */
export function recordForeignSessionImport(
	manager: SessionManager,
	info: Pick<ForeignSessionInfo, "source" | "id" | "path" | "forkedFrom"> & { cwd?: string },
): void {
	manager.appendCustomEntry("foreign_session_import", {
		source: info.source,
		sourceId: info.id,
		sourcePath: info.path,
		...(info.cwd === undefined ? {} : { sourceCwd: info.cwd }),
		...(info.forkedFrom ? { sourceForkedFrom: info.forkedFrom } : {}),
	});
}

/** Import and persist one foreign session under a fresh OMP session identity. */
export async function persistForeignSession(
	store: ForeignSessionStore,
	info: ForeignSessionInfo,
	options?: { fallbackCwd?: string; sessionDir?: string; suppressBreadcrumb?: boolean },
): Promise<SessionManager> {
	const imported = await store.load(info);
	recordForeignSessionImport(imported, info);
	if (options?.fallbackCwd && !(await directoryExists(imported.getCwd()))) {
		await imported.moveTo(options.fallbackCwd);
	}
	return await imported.persistCopy(options);
}
