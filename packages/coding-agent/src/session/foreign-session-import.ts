import * as fs from "node:fs/promises";
import * as path from "node:path";
import { directoryExists } from "@oh-my-pi/pi-utils";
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
	const { CodexSessionStore } = require("./codex-session-store") as typeof CodexStore;
	return new CodexSessionStore();
}

/** Display name for a supported foreign session source. */
export function foreignSessionSourceName(source: ForeignSessionSource): string {
	return source === "claude" ? "Claude" : "Codex";
}

/** Convert lightweight foreign metadata for the existing session picker. */
export function foreignSessionInfoToSessionInfo(info: ForeignSessionInfo): SessionInfo {
	const firstMessage = info.firstMessage ?? "(no messages)";
	return {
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
}

/** Import one explicit Claude transcript into an existing directory, without a picker. */
export async function importClaudeTranscript(
	transcript: string,
	cwd: string,
	options?: { sessionDir?: string; suppressBreadcrumb?: boolean },
): Promise<SessionManager> {
	const file = path.resolve(transcript);
	const destination = path.resolve(cwd);
	const stat = await fs.stat(file);
	if (!stat.isFile() || path.extname(file) !== ".jsonl") throw new Error(`Not a Claude transcript file: ${file}`);
	if (!(await directoryExists(destination))) throw new Error(`Working directory does not exist: ${destination}`);
	return persistForeignSession(
		createForeignSessionStore("claude"),
		{
			source: "claude",
			id: path.basename(file, ".jsonl"),
			path: file,
			cwd: destination,
			created: stat.birthtime,
			modified: stat.mtime,
		},
		{ ...options, cwd: destination },
	);
}

/** Import and persist one foreign session under a fresh OMP session identity. */
export async function persistForeignSession(
	store: ForeignSessionStore,
	info: ForeignSessionInfo,
	options?: { cwd?: string; fallbackCwd?: string; sessionDir?: string; suppressBreadcrumb?: boolean },
): Promise<SessionManager> {
	const imported = await store.load(info);
	imported.appendCustomEntry("foreign_session_import", {
		source: info.source,
		sourceId: info.id,
		sourcePath: info.path,
		sourceCwd: imported.getCwd(),
	});
	if (options?.cwd) {
		if (!imported.getEntries().some(entry => entry.type === "message")) {
			throw new Error(`No conversation messages in Claude transcript: ${info.path}`);
		}
		await imported.moveTo(options.cwd);
	} else if (options?.fallbackCwd && !(await directoryExists(imported.getCwd()))) {
		await imported.moveTo(options.fallbackCwd);
	}
	return await imported.persistCopy(options);
}
