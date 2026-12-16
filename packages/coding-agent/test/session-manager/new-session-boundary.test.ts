import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";

import { makeAssistantMessage } from "./helpers";

describe("SessionManager.continueRecent /new boundary", () => {
	let testAgentDir: string;
	let cwd: string;
	let otherCwd: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalTmuxPane = process.env.TMUX_PANE;

	beforeEach(() => {
		// Deterministic, non-TTY terminal id so breadcrumb read/write is stable.
		process.env.TMUX_PANE = "%new-boundary-test";
		testAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-new-boundary-"));
		setAgentDir(testAgentDir);
		cwd = path.join(testAgentDir, "project");
		otherCwd = path.join(testAgentDir, "other-project");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(otherCwd, { recursive: true });
	});

	afterEach(() => {
		if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = originalTmuxPane;
		if (originalAgentDir) setAgentDir(originalAgentDir);
		else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		fs.rmSync(testAgentDir, { recursive: true, force: true });
	});

	async function persisted(dir: string, content: string): Promise<string> {
		const session = SessionManager.create(dir);
		session.appendMessage({ role: "user", content, timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		await session.close();
		return session.getSessionFile()!;
	}

	async function expectContinues(file: string | undefined, content?: string) {
		const relaunched = await SessionManager.continueRecent(cwd);
		try {
			if (file) expect(path.resolve(relaunched.getSessionFile()!)).toBe(path.resolve(file));
			if (content) expect(JSON.stringify(relaunched.getEntries())).toContain(content);
			return relaunched.getSessionFile()!;
		} finally {
			await relaunched.close();
		}
	}

	it("honors a same-terminal lazy fresh-session breadcrumb when no output was produced", async () => {
		const oldFile = await persisted(cwd, "older work");
		// Initial creation stays lazy; its breadcrumb must stop auto-resume from picking the older file.
		const fresh = SessionManager.create(cwd);
		const freshFile = fresh.getSessionFile()!;
		expect(fs.existsSync(freshFile)).toBe(false);
		await fresh.close();

		const relaunched = await SessionManager.continueRecent(cwd);
		try {
			expect(relaunched.getEntries()).toHaveLength(0);
			expect([freshFile, oldFile]).not.toContain(relaunched.getSessionFile()!);
		} finally {
			await relaunched.close();
		}
	});

	it("skips an explicit /new boundary on a different terminal and continues the latest non-empty session", async () => {
		const oldFile = await persisted(cwd, "pre-new work");
		const resumed = await SessionManager.continueRecent(cwd);
		await resumed.newSession();
		const freshFile = resumed.getSessionFile()!;
		await resumed.close();
		// Tied mtimes: header creation time must still order the boundary newest.
		const tied = new Date("2026-01-01T00:00:00.000Z");
		fs.utimesSync(oldFile, tied, tied);
		fs.utimesSync(freshFile, tied, tied);

		// A new terminal has no breadcrumb for the empty boundary, so -c skips the 0-turn stub.
		process.env.TMUX_PANE = "%new-boundary-relaunched-terminal";
		await expectContinues(oldFile, "pre-new work");
	});

	it("falls back to the most-recent session for a materialized-then-deleted breadcrumb target", async () => {
		await persisted(cwd, "first session");
		fs.rmSync(await persisted(cwd, "second session"), { force: true });
		await expectContinues(undefined, "first session");
	});

	it("-c skips an empty newest stub when the breadcrumb belongs to another project", async () => {
		const oldFile = await persisted(cwd, "real work");
		process.env.TMUX_PANE = "%new-boundary-skip-empty-terminal";
		expect(fs.existsSync(SessionManager.createEmptySessionFile(cwd))).toBe(true);
		await persisted(otherCwd, "other work");
		await expectContinues(oldFile, "real work");
	});

	it("-c ignores a never-written fresh boundary from another project (#19495)", async () => {
		const oldFile = await persisted(cwd, "real work");
		const abandoned = SessionManager.create(otherCwd);
		await abandoned.close();
		expect(fs.existsSync(abandoned.getSessionFile()!)).toBe(false);
		await expectContinues(oldFile, "real work");
	});
});
