import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { closeTranscriptIndex } from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import { __saveDirsForTests, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

/**
 * Points the agent dir at a fresh temp dir (with a `project` cwd inside) for each test, then puts back the profile and
 * dirs state it found. `setAgentDir` drops the active profile and both profile variables and replaces the pre-profile
 * agent dir, and the env alone cannot rebuild them, so the teardown restores a snapshot instead of re-reading the env.
 */
export function useTempAgentDir(prefix: string): { dir: string; cwd: string } {
	const dirs = { dir: "", cwd: "" };
	let restoreDirs: (() => void) | undefined;
	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		closeSessionIndex();
		dirs.dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		dirs.cwd = path.join(dirs.dir, "project");
		fs.mkdirSync(dirs.cwd, { recursive: true });
		setAgentDir(dirs.dir);
	});
	afterEach(() => {
		try {
			// Windows cannot delete the open history.db.
			closeSessionIndex();
			closeTranscriptIndex();
		} finally {
			restoreDirs?.();
			removeSyncWithRetries(dirs.dir);
		}
	});
	return dirs;
}

/** `createAgentSession` options for an in-memory session with every discovery source disabled. */
export function bareSessionOptions(cwd: string) {
	return {
		cwd,
		agentDir: cwd,
		sessionManager: SessionManager.inMemory(),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		enableMCP: false,
		enableLsp: false,
	} satisfies CreateAgentSessionOptions;
}

/** Writes `entries` as a JSONL session file. */
export async function writeJsonl(file: string, entries: object[]): Promise<string> {
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

/** An assistant message with zero usage; `overrides` replace any field. */
export function assistant(
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}
