import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	findRpcOpenSessionTarget,
	openRpcSession,
	type RpcOpenSessionSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionIdError } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { sessionOver } from "./helpers/protocol-session";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { makeAssistantMessage } from "./session-manager/helpers";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

const ID = "019ea530-5e55-7000-8000-00000000c001";

/** `open_session` as the RPC dispatcher runs it: find the target, then open it. */
async function open(session: RpcOpenSessionSession, params: { sessionDir?: string; sessionId?: string }) {
	return openRpcSession(session, await findRpcOpenSessionTarget(session, params));
}

describe("openRpcSession", () => {
	let dir: TempDir;
	let cwd: string;
	let threadDir: string;
	let settingsState: SettingsTestState;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		dir = TempDir.createSync("omp-rpc-open-session-");
		setAgentDir(dir.join("agent"));
		cwd = dir.join("project");
		threadDir = dir.join("threads", "thread-a");
		await fs.mkdir(cwd);
	});

	afterEach(async () => {
		await disposeTestSessions();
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

	it("refuses a file target from another cwd before aborting the real AgentSession turn", async () => {
		const otherCwd = dir.join("other-cwd");
		await fs.mkdir(otherCwd);
		const saved = SessionManager.create(otherCwd, threadDir, undefined, { sessionId: ID });
		saved.appendMessage({ role: "user", content: "other question", timestamp: 1 });
		saved.appendMessage(makeAssistantMessage());
		await saved.flush();
		await saved.close();
		const manager = SessionManager.create(cwd);
		const reached = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const { session } = createTestSession({
			sessionManager: manager,
			mock: {
				handler: (_context, options) => {
					signal = options?.signal;
					reached.resolve();
					return { content: ["running answer"], delayMs: 600_000 };
				},
			},
		});
		const previousId = manager.getSessionId();
		const previousFile = session.sessionFile;
		const admitted = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") admitted.resolve();
		});
		const turn = session.prompt("keep answering");
		try {
			await Promise.all([reached.promise, admitted.promise]);
			const previousMessages = [...session.messages];
			expect(await open(session, { sessionDir: threadDir })).toMatchObject({ cancelled: true, resumed: false });
			expect(session.isStreaming).toBe(true);
			expect(signal?.aborted).toBe(false);
			expect(manager.getSessionId()).toBe(previousId);
			expect(session.sessionFile).toBe(previousFile);
			expect(session.messages).toEqual(previousMessages);
		} finally {
			unsubscribe();
			await session.abort();
			await turn;
		}
	});

	it("opens a file recorded under a symlink of the current cwd", async () => {
		const link = dir.join("linked-cwd");
		// A junction needs no privilege on Windows; the type is ignored elsewhere.
		await fs.symlink(cwd, link, "junction");
		const saved = SessionManager.create(link, threadDir, undefined, { sessionId: ID });
		saved.appendMessage({ role: "user", content: "linked question", timestamp: 1 });
		await saved.ensureOnDisk();
		await saved.close();
		const manager = SessionManager.create(cwd);
		const { session } = createTestSession({ sessionManager: manager });
		expect(await open(session, { sessionDir: threadDir })).toMatchObject({ cancelled: false, resumed: true });
		expect(manager.getSessionId()).toBe(ID);
		expect(manager.getCwd()).toBe(cwd);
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
