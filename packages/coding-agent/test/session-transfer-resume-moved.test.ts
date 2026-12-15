import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	lastSessionTransfer,
	markSessionMoved,
	SESSION_TRANSFER_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

describe("resuming a session that moved away", () => {
	const dirs = useTempAgentDir("omp-session-moved-resume-");

	async function resume(file: string): Promise<SessionManager> {
		const manager = await createSessionManager(parseArgs(["--resume", file]), dirs.cwd, Settings.isolated({}));
		if (!manager) throw new Error("no session manager");
		await manager.close();
		return manager;
	}

	it("forks the stale copy with a visible notice, and resuming the fork does not fork again", async () => {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.close();
		const file = session.getSessionFile()!;
		await markSessionMoved(file, "cloud");
		const staleBefore = await Bun.file(file).text();

		const fork = await resume(file);
		const forkFile = fork.getSessionFile()!;
		expect(forkFile).not.toBe(file);
		expect(fork.getHeader()?.parentSession).toBe(session.getSessionId());
		expect(fork.getEntries().at(-1)).toMatchObject({
			type: "custom_message",
			customType: SESSION_TRANSFER_MESSAGE_TYPE,
			display: true,
			details: { kind: "forked", source: file, to: "cloud" },
		});
		// The stale copy is left exactly as it was.
		expect(await Bun.file(file).text()).toBe(staleBefore);
		expect(lastSessionTransfer(await loadEntriesFromFile(file))?.kind).toBe("departed");

		expect((await resume(forkFile)).getSessionFile()).toBe(forkFile);
	});
});
