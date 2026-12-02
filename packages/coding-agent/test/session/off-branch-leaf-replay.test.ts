import { expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

it("keeps the active branch when a late bash result lands on an abandoned branch, across reopen", async () => {
	await using root = await TempDir.create("@pi-off-branch-leaf-");
	const manager = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = manager.getSessionFile()!;
	const firstUser = manager.appendMessage(userMsg("first prompt"));
	const firstAnswer = manager.appendMessage(assistantMsg("first answer"));
	manager.branch(firstUser);
	const secondUser = manager.appendMessage(userMsg("second prompt"));
	// A standalone `!` command started on the abandoned path finishes after the rewind.
	const bash = { role: "bashExecution", command: "sleep 5", output: "done", exitCode: 0, timestamp: 0 } as const;
	manager.appendMessageToBranch({ ...bash, cancelled: false, truncated: false }, firstAnswer);

	const expectActiveBranch = (session: SessionManager) => {
		expect(session.getLeafId()).toBe(secondUser);
		expect(session.buildSessionContext().messages.map(message => message.role)).toEqual(["user", "user"]);
	};
	expectActiveBranch(manager);
	await manager.close();
	expectActiveBranch(await SessionManager.open(sessionFile));
});
