import { describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resumeThroughCli, writeSessionFile } from "./helpers/Ucodingagen27";

describe("--resume <path> (#13928)", () => {
	it("reports a missing path with nonzero exit and does not create it", async () => {
		using temp = TempDir.createSync("@omp-resume-missing-");
		const missing = temp.join("ghost.jsonl");
		const { exitCodes, stderr } = await resumeThroughCli(temp, missing);
		expect(exitCodes).toEqual([1]);
		expect(stderr).toContain(missing);
		expect(stderr).toContain("not found");
		expect(await Bun.file(missing).exists()).toBe(false);
	}, 20_000);

	it("restores the existing file and its prior turn", async () => {
		using temp = TempDir.createSync("@omp-resume-existing-");
		const file = await writeSessionFile(temp, "019ea530-0000-7000-0000-000000000000");
		const parsed = parseArgs(["--resume", file]);
		parsed.sessionDir = temp.path();
		const manager = await createSessionManager(parsed, temp.path(), Settings.isolated());
		if (!manager) throw new Error("expected resumed session");
		try {
			expect(manager.getSessionFile()).toBe(file);
			expect(manager.getEntries().map(entry => entry.type)).toEqual(["message"]);
		} finally {
			await manager.close();
		}
	});
});

describe("--resume <path> — transcript deletion during recovery", () => {
	it("fails closed when the transcript disappears after directory selection", async () => {
		using tempDir = TempDir.createSync("@omp-resume-deleted-during-recovery-");
		const sessionDir = tempDir.path();
		const missingCwd = path.join(sessionDir, "deleted-worktree");
		const selectedCwd = path.join(sessionDir, "selected");
		await fsp.mkdir(selectedCwd);
		const sessionId = "019ea530-0000-7000-0000-000000000001";
		const sessionPath = path.join(sessionDir, `${sessionId}.jsonl`);
		await Bun.write(
			sessionPath,
			`${JSON.stringify({
				type: "session",
				id: sessionId,
				cwd: missingCwd,
				timestamp: new Date(0).toISOString(),
			})}\n`,
		);
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		let selected = false;
		try {
			await expect(
				createSessionManager(
					{
						resume: sessionPath,
						sessionDir,
						messages: [],
						fileArgs: [],
						unknownFlags: new Map(),
						unrecognizedFlags: [],
						invalidFlagValues: [],
					},
					sessionDir,
					Settings.isolated({ "marketplace.autoUpdate": "off" }),
					{
						selectDirectory: async () => {
							selected = true;
							await fsp.unlink(sessionPath);
							return selectedCwd;
						},
					},
				),
			).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: `Session "${sessionPath}" not found.`,
			});
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		}

		expect(selected).toBe(true);
		await expect(fsp.stat(sessionPath)).rejects.toThrow();
		expect(await SessionManager.list(selectedCwd, sessionDir)).toHaveLength(0);
		expect(await SessionManager.list(selectedCwd)).toHaveLength(0);
	});
});
