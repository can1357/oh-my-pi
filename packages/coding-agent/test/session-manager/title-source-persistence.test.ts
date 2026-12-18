import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	CURRENT_SESSION_VERSION,
	SESSION_TITLE_SLOT_BYTES,
	type SessionHeader,
	TITLE_CHANGE_ENTRY_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

import { makeAssistantMessage } from "./helpers";

async function loadHeader(file: string): Promise<SessionHeader | undefined> {
	return (await loadEntriesFromFile(file)).find((entry): entry is SessionHeader => entry.type === "session");
}

describe("session title source persistence", () => {
	let testAgentDir: string;
	let cwd: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		testAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-title-source-"));
		cwd = path.join(testAgentDir, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		setAgentDir(testAgentDir);
	});

	afterEach(() => {
		// Title changes open history.db under testAgentDir; Windows cannot delete an open file.
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		removeSyncWithRetries(testAgentDir);
	});

	it("persists the auto title in a fixed slot, then renames in place with audit entries", async () => {
		const storage = new FileSessionStorage();
		const session = SessionManager.create(cwd, undefined, storage);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.setSessionName("Auto title", "auto", "initial");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const sessionFile = session.getSessionFile()!;
		const expectSlot = async (title: string, source: string) => {
			const text = fs.readFileSync(sessionFile, "utf8");
			expect(text.indexOf("\n") + 1).toBe(SESSION_TITLE_SLOT_BYTES);
			expect(text.split("\n", 2).map(l => JSON.parse(l))).toMatchObject([
				{ type: "title", v: 1, title, source },
				{ type: "session" },
			]);
			expect(await loadHeader(sessionFile)).toMatchObject({ title, titleSource: source });
		};

		await expectSlot("Auto title", "auto");
		const reopened = await SessionManager.open(sessionFile);
		expect(reopened.getSessionName()).toBe("Auto title");
		expect(reopened.titleSource).toBe("auto");
		await reopened.close();

		const spies = (["updateSessionTitle", "writeTextSync", "writeTextAtomic"] as const).map(m => spyOn(storage, m));
		await session.setSessionName("Manual title", "user", "rename");
		await session.flush();
		// Rename patches the slot in place: no full-file rewrite.
		expect(spies.map(spy => spy.mock.calls.length)).toEqual([1, 0, 0]);

		await expectSlot("Manual title", "user");
		const titleChanges = (await loadEntriesFromFile(sessionFile)).filter(
			entry => entry.type === TITLE_CHANGE_ENTRY_TYPE,
		);
		expect(titleChanges.map(entry => [entry.title, entry.trigger])).toEqual([
			["Auto title", "initial"],
			["Manual title", "rename"],
		]);
		await session.close();
	});

	it("loads legacy slotless files with header titles", async () => {
		const file = path.join(testAgentDir, "legacy.jsonl");
		const header = { type: "session", version: CURRENT_SESSION_VERSION, id: "legacy", timestamp: "2026-01-01", cwd };
		fs.writeFileSync(file, `${JSON.stringify({ ...header, title: "Legacy title", titleSource: "user" })}\n`);

		expect(await loadHeader(file)).toMatchObject({ title: "Legacy title", titleSource: "user" });
		const reopened = await SessionManager.open(file);
		expect(reopened.getSessionName()).toBe("Legacy title");
		expect(reopened.titleSource).toBe("user");
	});

	it("notifies name-change subscribers only after successful applied names", async () => {
		const session = SessionManager.inMemory(cwd);
		const names: Array<string | undefined> = [];
		const unsubscribe = session.onSessionNameChanged(() => names.push(session.getSessionName()));

		await expect(session.setSessionName("   ", "user")).resolves.toBe(false);
		await expect(session.setSessionName("Manual title", "user")).resolves.toBe(true);
		await expect(session.setSessionName("Ignored auto title", "auto")).resolves.toBe(false);
		expect(names).toEqual(["Manual title"]);

		unsubscribe();
		await expect(session.setSessionName("Second title", "user")).resolves.toBe(true);
		expect(names).toEqual(["Manual title"]);
	});
});
