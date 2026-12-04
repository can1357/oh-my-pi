/**
 * Preload for the RPC session-change race in `session-explicit-id-rpc-race.test.ts`: it pauses a process between its
 * check and its claim of `OMP_RACE_SESSION_ID`, so that another process can act in between. With
 * `OMP_RACE_ROLE=loser` (an RPC process) it pauses just after the RPC handler's check of the id. With
 * `OMP_RACE_ROLE=winner` (a CLI launch) it pauses just after `SessionManager.createWithSessionId` claimed the id, before
 * its session file is written. On pausing it writes the file `<OMP_RACE_SIGNALS>/<role>-paused` (not stdout, which
 * carries the RPC protocol); it goes on when the file `<OMP_RACE_SIGNALS>/<role>-go` exists.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "../../src/session/session-manager";

const { OMP_RACE_ROLE: role, OMP_RACE_SESSION_ID: sessionId, OMP_RACE_SIGNALS: signals } = process.env;
if (!role || !sessionId || !signals) {
	throw new Error("session-id-rpc-race-preload: set OMP_RACE_ROLE, OMP_RACE_SESSION_ID and OMP_RACE_SIGNALS");
}

const pause = (): void => {
	fs.writeFileSync(path.join(signals, `${role}-paused`), "");
	// The process waits here synchronously, so nothing of it runs on; the go file comes from another process.
	const go = path.join(signals, `${role}-go`);
	const deadline = Date.now() + 60_000;
	while (!fs.existsSync(go)) {
		if (Date.now() > deadline) throw new Error(`session-id-rpc-race-preload: ${go} did not appear within 60 s`);
		Bun.sleepSync(10);
	}
};

if (role === "loser") {
	// Pause after the first check of the id: the RPC handler's, before it stops dictation or closes the side question.
	const assertSessionIdAvailable = SessionManager.prototype.assertSessionIdAvailable;
	let paused = false;
	SessionManager.prototype.assertSessionIdAvailable = async function (
		this: SessionManager,
		id: string,
		sessionDir?: string,
	): Promise<void> {
		await assertSessionIdAvailable.call(this, id, sessionDir);
		if (id !== sessionId || paused) return;
		paused = true;
		pause();
	};
} else {
	const createWithSessionId = SessionManager.createWithSessionId.bind(SessionManager);
	SessionManager.createWithSessionId = async (cwd, sessionDir, id, storage) => {
		const manager = await createWithSessionId(cwd, sessionDir, id, storage);
		if (id === sessionId) pause();
		return manager;
	};
}
