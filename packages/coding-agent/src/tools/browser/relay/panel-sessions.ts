/**
 * The Chrome side panel's chats on disk. A panel chat is an ordinary omp session the native host starts with
 * `PI_SESSION_ORIGIN=chrome`, so its header carries `origin: "chrome"` and it lives in its cwd's session folder.
 */
import * as os from "node:os";
import * as path from "node:path";
import { listRecentSessions } from "../../../session/session-listing";
import { sessionDirForCwd } from "../../../session/session-paths";
import type { PanelPastSession } from "./protocol";

/** Most past chats one {@link listPanelPastSessions} returns. */
const PAST_SESSION_LIMIT = 50;

/** Expands `~` and `~/…`; an empty path means the home directory. */
export function resolveSessionCwd(cwd: string): string {
	const home = os.homedir();
	if (cwd === "" || cwd === "~") return home;
	if (cwd.startsWith("~/") || cwd.startsWith("~\\")) return path.join(home, cwd.slice(2));
	return path.resolve(cwd);
}

/** The panel's past chats in the session folders of `cwds` (as the panel spells them), newest first. */
export async function listPanelPastSessions(cwds: readonly string[]): Promise<PanelPastSession[]> {
	const dirs = new Set(cwds.map(cwd => sessionDirForCwd(resolveSessionCwd(cwd))));
	const found = await Promise.all(
		Array.from(dirs, sessionDir => listRecentSessions({ sessionDir, limit: PAST_SESSION_LIMIT, origin: "chrome" })),
	);
	return found
		.flat()
		.sort((a, b) => b.modified.getTime() - a.modified.getTime())
		.slice(0, PAST_SESSION_LIMIT)
		.map(info => ({
			path: info.path,
			id: info.id,
			cwd: info.cwd,
			title: info.title?.trim() || null,
			prompt: info.firstMessage === "(no messages)" ? "" : info.firstMessage,
			modified: info.modified.getTime(),
		}));
}
