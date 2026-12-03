import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	findRpcOpenSessionTarget,
	openRpcSession,
	type RpcOpenSessionSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionIdError } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { makeAssistantMessage } from "./session-manager/helpers";

const ID = "019ea530-5e55-7000-8000-00000000c001";

/** `open_session` as the RPC dispatcher runs it: find the target, then open it. */
async function open(session: RpcOpenSessionSession, params: { sessionDir?: string; sessionId?: string }) {
	return openRpcSession(session, await findRpcOpenSessionTarget(session, params));
}

/** AgentSession stand-in whose session transitions run against a real SessionManager. */
function sessionOver(manager: SessionManager): { session: RpcOpenSessionSession; transitions: string[] } {
	const transitions: string[] = [];
	const session: RpcOpenSessionSession = {
		get sessionFile() {
			return manager.getSessionFile();
		},
		sessionManager: manager,
		get messages(): AgentMessage[] {
			return manager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		},
		model: undefined,
		async setModel() {
			transitions.push("setModel");
			return { switched: true };
		},
		async newSession(options) {
			transitions.push("new");
			await manager.newSession(options);
			return true;
		},
		async switchSession(sessionPath) {
			transitions.push("switch");
			await manager.setSessionFile(sessionPath);
			return true;
		},
	};
	return { session, transitions };
}

describe("openRpcSession", () => {
	let dir: TempDir;
	let cwd: string;
	let threadDir: string;
	let settingsState: SettingsTestState;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		dir = TempDir.createSync("@omp-rpc-open-session-");
		setAgentDir(dir.join("agent"));
		cwd = dir.join("project");
		threadDir = dir.join("threads", "thread-a");
		await fs.mkdir(cwd);
	});

	afterEach(async () => {
		restoreSettingsTestState(settingsState);
		await dir.remove();
	});

	it("starts a fresh session in an unused directory and treats reopening it as a no-op", async () => {
		const manager = SessionManager.create(cwd);
		const { session, transitions } = sessionOver(manager);
		try {
			const opened = await open(session, { sessionDir: threadDir });
			expect(opened).toMatchObject({ cancelled: false, resumed: false });
			expect(path.dirname(opened.sessionFile ?? "")).toBe(threadDir);

			const reopened = await open(session, { sessionDir: threadDir });
			expect(reopened).toEqual({ ...opened, resumed: false });
			expect(transitions).toEqual(["new"]);
		} finally {
			await manager.close();
		}
	});

	it("resumes the newest answered session in the directory, then no-ops while it stays open", async () => {
		const previous = SessionManager.create(cwd, threadDir);
		previous.appendMessage({ role: "user", content: "remember the codeword", timestamp: 1 });
		previous.appendMessage(makeAssistantMessage());
		await previous.flush();
		const previousFile = previous.getSessionFile();
		const previousId = previous.getSessionId();
		await previous.close();

		const manager = SessionManager.create(cwd);
		const { session, transitions } = sessionOver(manager);
		try {
			const opened = await open(session, { sessionDir: threadDir });
			expect(opened).toEqual({ cancelled: false, resumed: true, sessionId: previousId, sessionFile: previousFile });
			expect(session.messages).toHaveLength(2);

			await open(session, { sessionDir: threadDir });
			expect(transitions).toEqual(["switch"]);
		} finally {
			await manager.close();
		}
	});

	it("rejects when the process has no session persistence", async () => {
		const manager = SessionManager.inMemory(cwd);
		const { session, transitions } = sessionOver(manager);
		await expect(open(session, { sessionDir: threadDir })).rejects.toThrow(/requires session persistence/);
		expect(transitions).toEqual([]);
	});

	describe("by sessionId", () => {
		/** A saved, answered session under `ID` in another project's default directory. */
		async function saveElsewhere(): Promise<string> {
			const otherCwd = dir.join("other-project");
			await fs.mkdir(otherCwd);
			const previous = SessionManager.create(otherCwd, undefined, undefined, { sessionId: ID });
			previous.appendMessage({ role: "user", content: "remember the codeword", timestamp: 1 });
			previous.appendMessage(makeAssistantMessage());
			await previous.flush();
			await previous.close();
			return previous.getSessionFile()!;
		}

		it("starts an unused id in sessionDir, then treats reopening it as a no-op", async () => {
			const manager = SessionManager.create(cwd);
			const { session, transitions } = sessionOver(manager);
			try {
				const opened = await open(session, { sessionDir: threadDir, sessionId: ID });
				expect(opened).toMatchObject({ cancelled: false, resumed: false, sessionId: ID });
				expect(path.dirname(opened.sessionFile ?? "")).toBe(threadDir);

				await open(session, { sessionId: ID });
				expect(transitions).toEqual(["new"]);
			} finally {
				await manager.close();
			}
		});

		it("treats the active session started under the id, not yet written, as open", async () => {
			const manager = SessionManager.create(cwd, undefined, undefined, { sessionId: ID });
			const { session, transitions } = sessionOver(manager);
			try {
				expect(await open(session, { sessionId: ID })).toMatchObject({ cancelled: false, sessionId: ID });
				expect(transitions).toEqual([]);
			} finally {
				await manager.close();
			}
		});

		it("resumes the saved session carrying the id from another project", async () => {
			const savedFile = await saveElsewhere();
			const manager = SessionManager.create(cwd);
			const { session, transitions } = sessionOver(manager);
			try {
				const opened = await open(session, { sessionId: ID });
				expect(opened).toEqual({ cancelled: false, resumed: true, sessionId: ID, sessionFile: savedFile });
				expect(session.messages).toHaveLength(2);
				expect(transitions).toEqual(["switch"]);
			} finally {
				await manager.close();
			}
		});

		it.each([
			{ label: "a malformed id", arrange: async () => {}, sessionId: "019EA530", scoped: false },
			// Looked up only in sessionDir, so the id cannot be started there either.
			{ label: "an id saved outside sessionDir", arrange: saveElsewhere, sessionId: ID, scoped: true },
		])("refuses $label before any session change", async ({ arrange, sessionId, scoped }) => {
			await arrange();
			const manager = SessionManager.create(cwd);
			const { session, transitions } = sessionOver(manager);
			try {
				const params = { sessionId, sessionDir: scoped ? threadDir : undefined };
				await expect(findRpcOpenSessionTarget(session, params)).rejects.toBeInstanceOf(SessionIdError);
				expect(transitions).toEqual([]);
			} finally {
				await manager.close();
			}
		});
	});
});
