import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { cleanupEmptyMoveSession, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "./helpers";

describe("SessionManager.createEmptySessionFile", () => {
	const dirs = useTempAgentDir("omp-empty-session-");

	async function openEmpty(): Promise<{ file: string; manager: SessionManager }> {
		const file = SessionManager.createEmptySessionFile(dirs.cwd);
		const manager = SessionManager.create(dirs.cwd);
		await manager.setSessionFile(file);
		return { file, manager };
	}

	it("creates a unique header-only file in the cwd's default session dir", async () => {
		const file = SessionManager.createEmptySessionFile(dirs.cwd);
		expect(file).toMatch(/\.jsonl$/);
		expect(path.dirname(file)).toBe(SessionManager.getDefaultSessionDir(dirs.cwd));
		expect(SessionManager.createEmptySessionFile(dirs.cwd)).not.toBe(file);
		expect(await loadEntriesFromFile(file)).toEqual([
			expect.objectContaining({ type: "session", version: 3, id: expect.any(String), cwd: path.resolve(dirs.cwd) }),
		]);
	});

	it("loads via setSessionFile as a fresh session at that path", async () => {
		const { file, manager } = await openEmpty();
		expect(manager.getCwd()).toBe(path.resolve(dirs.cwd));
		expect(manager.getSessionFile()).toBe(path.resolve(file));
		expect(manager.getEntries()).toEqual([]);
	});

	it("is deleted by cleanupEmptyMoveSession only with its owning move marker", async () => {
		const { file, manager } = await openEmpty();
		await cleanupEmptyMoveSession(manager, undefined);
		expect(fs.existsSync(file)).toBe(true);
		await cleanupEmptyMoveSession(manager, file);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("survives cleanupEmptyMoveSession once it received real messages", async () => {
		const { file, manager } = await openEmpty();
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		await cleanupEmptyMoveSession(manager, file);
		expect(fs.existsSync(file)).toBe(true);
		await manager.dropSession(file);
	});
});
