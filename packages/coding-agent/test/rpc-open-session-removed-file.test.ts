/**
 * RPC `open_session` when the saved session it found is removed just before it opens: the open fails with the
 * resume error and keeps the current session, and no new session starts in the removed `<timestamp>_<id>.jsonl`
 * file.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	findRpcOpenSessionTarget,
	openRpcSession,
	type RpcOpenSessionSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	openWithFileRemoved,
	outcomeOf,
	sessionFilesUnder,
	storeSession,
	useLiveSessions,
} from "./helpers/removed-session-file";

/** `open_session` as the RPC dispatcher runs it: find the target, then open it. */
async function open(session: RpcOpenSessionSession, params: { sessionDir?: string; sessionId?: string }) {
	return openRpcSession(session, await findRpcOpenSessionTarget(session, params));
}

describe("RPC open_session", () => {
	const live = useLiveSessions();
	let temp: TempDir;
	let cwd: string;
	let sessionDir: string;

	beforeEach(() => {
		temp = TempDir.createSync("@omp-open-session-removed-file-");
		cwd = temp.path();
		sessionDir = path.join(cwd, "sessions");
	});
	afterEach(() => temp.removeSync());

	const forms = [
		{ label: "{ sessionDir }", params: () => ({ sessionDir }) },
		{ label: "{ sessionId }", params: (id: string) => ({ sessionId: id, sessionDir }) },
	];

	it.each(forms)("$label resumes the saved session", async ({ params }) => {
		const stored = await storeSession(cwd, sessionDir);
		const session = live.create(cwd);
		const outcome = await outcomeOf(async () => (await open(session, params(stored.id))).resumed);
		expect({ outcome, sessionId: session.sessionId, modelRequests: live.modelRequests() }).toEqual({
			outcome: { resolved: "true" },
			sessionId: stored.id,
			modelRequests: 0,
		});
	});

	it.each(forms)("$label fails and keeps the current session when its file is removed", async ({ params }) => {
		const stored = await storeSession(cwd, sessionDir);
		const session = live.create(cwd);
		const current = session.sessionFile;
		const { removed, outcome } = await openWithFileRemoved(stored.file, "setSessionFile", () =>
			open(session, params(stored.id)),
		);
		expect({
			removed,
			outcome,
			sessionFile: session.sessionFile,
			sessionFiles: sessionFilesUnder(sessionDir),
			modelRequests: live.modelRequests(),
		}).toEqual({
			removed: [path.basename(stored.file)],
			outcome: { error: `SessionFileNotFoundError: Session "${stored.file}" not found.` },
			sessionFile: current,
			sessionFiles: [],
			modelRequests: 0,
		});
	});
});
