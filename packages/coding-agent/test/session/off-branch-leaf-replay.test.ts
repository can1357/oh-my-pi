import { expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

it("keeps the active branch when a late bash result lands on an abandoned branch, across reopen", async () => {
	await using root = await TempDir.create("pi-off-branch-leaf-");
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

it("replays to the newest real entry when a late bash result's captured leaf is gone", async () => {
	await using root = await TempDir.create("pi-off-branch-leaf-");
	const manager = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = manager.getSessionFile()!;
	const firstUser = manager.appendMessage(userMsg("first prompt"));
	const firstAnswer = manager.appendMessage(assistantMsg("first answer"));
	const bash = {
		role: "bashExecution",
		command: "sleep 5 && echo done",
		output: "done",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
	} as const;
	// The leaf the result captured was rolled back, or a replica has not received it yet.
	manager.ingestReplicatedEntry({
		type: "message",
		id: "late-bash-result",
		parentId: firstUser,
		timestamp: "2026-10-26T00:00:00.000Z",
		message: bash,
		activeLeafId: "removed-entry",
	});

	expect(manager.buildSessionContext().messages.map(message => message.role)).toEqual(["user", "assistant"]);
	await manager.close();

	const reopened = await SessionManager.open(sessionFile);
	try {
		expect(reopened.getLeafId()).toBe(firstAnswer);
		expect(reopened.buildSessionContext().messages.map(message => message.role)).toEqual(["user", "assistant"]);
	} finally {
		await reopened.close();
	}
});
