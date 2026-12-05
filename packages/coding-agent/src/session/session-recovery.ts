import * as fs from "node:fs";
import { directoryIsEnterable, isEnoent, isEnotdir } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { parseSessionRepository } from "./session-entries";
import type { SessionInfo } from "./session-listing";
import { SessionManager } from "./session-manager";

/** Where a resume reopens a session whose recorded working directory is gone. */
export type SessionRecoveryDecision =
	| { kind: "unchanged" }
	| { kind: "relocate"; directory: string }
	| { kind: "choose-directory" };

type DirectoryProbe = "usable" | "missing";

async function probeRecordedCwd(directory: string): Promise<DirectoryProbe> {
	try {
		const stats = await fs.promises.stat(directory);
		if (!stats.isDirectory()) return "missing";
		await fs.promises.access(directory, fs.constants.X_OK);
		return "usable";
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return "missing";
		throw error;
	}
}

/**
 * A usable recorded cwd wins; otherwise the current checkout, then the session's saved primary
 * worktree, then a directory the caller asks for. A non-missing filesystem error propagates
 * instead of being treated as a deleted directory.
 */
export async function resolveSessionRecovery(
	session: SessionInfo,
	currentCwd: string,
	sessionDir?: string,
	settings?: Settings,
): Promise<SessionRecoveryDecision> {
	if (!session.cwd) return { kind: "unchanged" };
	if ((await probeRecordedCwd(session.cwd)) === "usable") return { kind: "unchanged" };

	if (
		(await SessionManager.isStrandedIn(session, currentCwd, sessionDir, settings)) &&
		(await directoryIsEnterable(currentCwd))
	) {
		return { kind: "relocate", directory: currentCwd };
	}

	const repository = parseSessionRepository(session.repository);
	if (
		repository &&
		(await directoryIsEnterable(repository.primaryWorktreeRoot)) &&
		(await SessionManager.isStrandedIn(session, repository.primaryWorktreeRoot, sessionDir, settings))
	) {
		return { kind: "relocate", directory: repository.primaryWorktreeRoot };
	}

	return { kind: "choose-directory" };
}
