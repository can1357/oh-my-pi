import { afterEach, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resumeThroughCli, writeSessionFile } from "./helpers/Ucodingagen27";

class ProcessExitSignal extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
		this.name = "ProcessExitSignal";
	}
}

afterEach(() => {
	clearOmpExtensionCliRoots();
	vi.restoreAllMocks();
});

it("exits cleanly when the startup --resume picker is cancelled instead of hanging", async () => {
	using temp = TempDir.createSync("@omp-resume-cancel-");
	await writeSessionFile(temp, "existing-session");
	const selectSession = vi.fn(async () => null);
	const { exitCodes } = await resumeThroughCli(temp, undefined, selectSession);
	expect(selectSession).toHaveBeenCalledTimes(1);
	expect(exitCodes).toEqual([0]);
}, 15_000);

it("exits cleanly when fallback directory selection is cancelled without creating a session", async () => {
	using tempDir = TempDir.createSync("@omp-resume-recovery-cancel-");
	const sessionDir = tempDir.path();
	const missingCwd = path.join(sessionDir, "deleted-worktree");
	const sessionPath = path.join(sessionDir, "existing.jsonl");
	const selected: SessionInfo = {
		path: sessionPath,
		id: "existing-session",
		cwd: missingCwd,
		title: "existing",
		created: new Date(0),
		modified: new Date(0),
		messageCount: 1,
		size: 0,
		firstMessage: "prior work",
		allMessagesText: "prior work",
	};
	await Bun.write(
		sessionPath,
		[
			JSON.stringify({
				type: "session",
				id: selected.id,
				cwd: selected.cwd,
				timestamp: new Date(0).toISOString(),
			}),
			JSON.stringify({
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				message: { role: "assistant", content: "prior work" },
			}),
			"",
		].join("\n"),
	);

	const authStorage = await AuthStorage.create(path.join(sessionDir, "auth.db"));
	const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
	const parsed = parseArgs(["--resume"]);
	parsed.noExtensions = true;
	parsed.noSkills = true;
	parsed.noRules = true;
	parsed.noTools = true;
	parsed.noLsp = true;
	parsed.sessionDir = sessionDir;
	const exitCodes: number[] = [];
	const originalIsTTY = process.stdin.isTTY;
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		exitCodes.push(code ?? 0);
		throw new ProcessExitSignal(code ?? 0);
	}) as typeof process.exit);
	let directoryPickerCalled = false;
	let createAgentSessionCalled = false;
	let thrown: unknown;
	try {
		await runRootCommand(parsed, ["--resume"], {
			discoverAuthStorage: async () => authStorage,
			settings,
			selectSession: async () => selected,
			selectDirectory: async () => {
				directoryPickerCalled = true;
				return undefined;
			},
			createAgentSession: async () => {
				createAgentSessionCalled = true;
				throw new Error("startup must exit before creating a replacement session");
			},
		});
	} catch (error) {
		thrown = error;
	} finally {
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		authStorage.close();
	}

	expect(directoryPickerCalled).toBe(true);
	expect(thrown).toBeInstanceOf(ProcessExitSignal);
	expect(exitCodes).toEqual([0]);
	expect(createAgentSessionCalled).toBe(false);
	await expect(fsp.stat(sessionPath)).resolves.toBeTruthy();
	const header = JSON.parse((await Bun.file(sessionPath).text()).split("\n")[0]!);
	expect(header.cwd).toBe(missingCwd);
	expect(await SessionManager.list(sessionDir)).toHaveLength(0);
	expect(await SessionManager.list(missingCwd)).toHaveLength(0);
});
