/**
 * Preload for the `--session-id` race in `session-explicit-id-launch.test.ts`: it pauses a CLI launch at the claim of
 * `OMP_RACE_SESSION_ID`, so that another launch can act in between. With `OMP_RACE_ROLE=loser` the launch pauses just
 * before `SessionManager.createWithSessionId` or `SessionManager.forkFrom` claims the id. With `OMP_RACE_ROLE=winner`
 * it pauses just after `SessionManager.createWithSessionId` claimed the id, before its session file is written. On
 * pausing it prints `<role> paused` on stdout; it goes on when the file `<OMP_RACE_SIGNALS>/<role>-go` exists.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "../../src/session/session-manager";

const { OMP_RACE_ROLE: role, OMP_RACE_SESSION_ID: sessionId, OMP_RACE_SIGNALS: signals } = process.env;
if (!role || !sessionId || !signals) {
	throw new Error("session-id-race-preload: set OMP_RACE_ROLE, OMP_RACE_SESSION_ID and OMP_RACE_SIGNALS");
}

const pause = (): void => {
	fs.writeSync(1, `${role} paused\n`);
	// The claim is synchronous, so the launch waits here synchronously; the go file comes from another process.
	const go = path.join(signals, `${role}-go`);
	const deadline = Date.now() + 60_000;
	while (!fs.existsSync(go)) {
		if (Date.now() > deadline) throw new Error(`session-id-race-preload: ${go} did not appear within 60 s`);
		Bun.sleepSync(10);
	}
};

const createWithSessionId = SessionManager.createWithSessionId.bind(SessionManager);
SessionManager.createWithSessionId = async (cwd, sessionDir, id, storage) => {
	if (id !== sessionId) return createWithSessionId(cwd, sessionDir, id, storage);
	if (role === "loser") pause();
	const manager = await createWithSessionId(cwd, sessionDir, id, storage);
	if (role === "winner") pause();
	return manager;
};

const forkFrom = SessionManager.forkFrom.bind(SessionManager);
SessionManager.forkFrom = (sourcePath, cwd, sessionDir, storage, options) => {
	if (role === "loser" && options?.sessionId === sessionId) pause();
	return forkFrom(sourcePath, cwd, sessionDir, storage, options);
};
