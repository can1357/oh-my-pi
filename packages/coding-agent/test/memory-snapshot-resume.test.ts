import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
	saveLearnedLesson,
} from "@oh-my-pi/pi-coding-agent/memories";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "./helpers/agent-session-9";

describe("resumed session memory block (issue #15704)", () => {
	// Failure mode: a resumed process reads learned.md again, so a lesson another
	// session added in between changes the system prompt and the prompt cache is rewritten.
	it("sends the same memory block after a resume when another session added a lesson", async () => {
		const dir = TempDir.createSync("memory-snapshot-resume-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, cwd, { content: "Lesson known before the resume" });

			const first = SessionManager.create(cwd, dir.join("sessions"));
			first.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			first.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await first.flush();
			const sessionFile = first.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");
			const beforeResume = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, {
				sessionManager: first,
			});

			// Another session's learn call lands while this session is idle.
			await saveLearnedLesson(agentDir, cwd, { content: "Lesson added by another session" });

			// The next turn runs in a new process over the same session file.
			const resumed = await SessionManager.open(sessionFile, dir.join("sessions"));
			const afterResume = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, {
				sessionManager: resumed,
			});

			expect(beforeResume).toContain("Lesson known before the resume");
			expect(afterResume).toBe(beforeResume);
		} finally {
			dir.removeSync();
		}
	});

	// The SDK's first prompt build runs before the session object exists and passes only the session manager.
	it("sends the same memory block from the first build of a resumed process, before the session exists", async () => {
		const dir = TempDir.createSync("memory-snapshot-initial-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, cwd, { content: "Lesson known before the resume" });

			const first = SessionManager.create(cwd, dir.join("sessions"));
			first.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			first.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await first.flush();
			const sessionFile = first.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");
			const beforeResume = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, {
				sessionManager: first,
			});

			await saveLearnedLesson(agentDir, cwd, { content: "Lesson added by another session" });

			const resumed = await SessionManager.open(sessionFile, dir.join("sessions"));
			const initialBuild = await localBackend.buildDeveloperInstructions(
				agentDir,
				cwd,
				settings,
				undefined,
				0,
				resumed,
			);

			expect(initialBuild).toBe(beforeResume);
		} finally {
			dir.removeSync();
		}
	});

	// Failure mode: a session moved to another project keeps the old project's memory block.
	it("does not reuse a recorded snapshot from another memory root", async () => {
		const dir = TempDir.createSync("memory-snapshot-root-");
		try {
			const agentDir = dir.join("agent");
			const projectA = dir.join("project-a");
			const projectB = dir.join("project-b");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson of project A" });
			await saveLearnedLesson(agentDir, projectB, { content: "Lesson of project B" });

			const session = SessionManager.create(projectA, dir.join("sessions"));
			session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			session.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");
			await buildMemoryToolDeveloperInstructions(agentDir, projectA, settings, { sessionManager: session });

			const moved = await SessionManager.open(sessionFile, dir.join("sessions"));
			const block = await buildMemoryToolDeveloperInstructions(agentDir, projectB, settings, {
				sessionManager: moved,
			});

			expect(block).toContain("Lesson of project B");
			expect(block).not.toContain("Lesson of project A");
		} finally {
			dir.removeSync();
		}
	});

	// Failure mode: an ephemeral session moved to another project still has
	// sessionFile === undefined, so the in-memory cache keyed only by file
	// returns the old project's block. The destination is also visited
	// (session-less) before the move, so a shared per-root fallback could
	// return its pre-move lessons too.
	it("does not reuse the in-memory cache when an ephemeral session moves to another project", async () => {
		const dir = TempDir.createSync("memory-snapshot-ephemeral-move-");
		try {
			const agentDir = dir.join("agent");
			const projectA = dir.join("project-a");
			const projectB = dir.join("project-b");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson of project A" });
			await saveLearnedLesson(agentDir, projectB, { content: "Lesson of project B before move" });

			const manager = SessionManager.inMemory(projectA);
			const session = { sessionManager: manager };
			const before = await buildMemoryToolDeveloperInstructions(agentDir, projectA, settings, session);
			expect(before).toContain("Lesson of project A");

			// A session-less build visits B, then B learns a new lesson.
			await buildMemoryToolDeveloperInstructions(agentDir, projectB, settings);
			await saveLearnedLesson(agentDir, projectB, { content: "Lesson of project B after visit" });

			await manager.moveTo(projectB);
			const after = await buildMemoryToolDeveloperInstructions(agentDir, projectB, settings, session);

			expect(after).toContain("Lesson of project B after visit");
			expect(after).not.toContain("Lesson of project A");
		} finally {
			dir.removeSync();
		}
	});

	// Failure mode: /new on an ephemeral session mints a new id while
	// sessionFile stays undefined, so the in-memory cache hides new lessons.
	it("does not reuse the in-memory cache after /new on an ephemeral session", async () => {
		const dir = TempDir.createSync("memory-snapshot-ephemeral-new-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, cwd, { content: "Lesson before /new" });

			const manager = SessionManager.inMemory(cwd);
			const session = { sessionManager: manager };
			const before = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session);
			expect(before).toContain("Lesson before /new");

			await saveLearnedLesson(agentDir, cwd, { content: "Lesson after /new" });
			await manager.newSession();
			const after = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session);

			expect(after).toContain("Lesson after /new");
		} finally {
			dir.removeSync();
		}
	});

	// Failure mode: startup refresh captures the old session before awaiting disk
	// reads and writes back to the live session afterwards, poisoning a /new
	// session that landed during the await with the previous session's lessons.
	it("does not overwrite a new session when /new lands during startup refresh", async () => {
		const dir = TempDir.createSync("memory-snapshot-refresh-new-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, cwd, { content: "Lesson before /new" });

			const manager = SessionManager.inMemory(cwd);
			const session = { sessionManager: manager };
			const before = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session);
			expect(before).toContain("Lesson before /new");

			await saveLearnedLesson(agentDir, cwd, { content: "Lesson after /new" });
			await Bun.write(path.join(getMemoryRoot(agentDir, cwd), "memory_summary.md"), "Consolidated summary\n");

			const refresh = refreshMemoryToolDeveloperInstructionsCacheAfterStartup(session, agentDir, cwd, settings);
			await manager.newSession();
			await refresh;

			const after = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session);
			expect(after).toContain("Consolidated summary");
			expect(after).toContain("Lesson after /new");
		} finally {
			dir.removeSync();
		}
	});

	// Failure mode: a persisted move that keeps the same session directory
	// leaves sessionFile unchanged, so the in-memory cache returns the old
	// project's block.
	it("does not reuse the in-memory cache when a persisted move keeps the same session file", async () => {
		const dir = TempDir.createSync("memory-snapshot-same-file-move-");
		try {
			const agentDir = dir.join("agent");
			const projectA = dir.join("project-a");
			const projectB = dir.join("project-b");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson of project A" });
			await saveLearnedLesson(agentDir, projectB, { content: "Lesson of project B" });

			const sessionDir = dir.join("sessions");
			const manager = SessionManager.create(projectA, sessionDir);
			manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");
			const session = { sessionManager: manager };
			const before = await buildMemoryToolDeveloperInstructions(agentDir, projectA, settings, session);
			expect(before).toContain("Lesson of project A");

			await manager.moveTo(projectB, sessionDir);
			expect(manager.getSessionFile()).toBe(sessionFile);
			const after = await buildMemoryToolDeveloperInstructions(agentDir, projectB, settings, session);

			expect(after).toContain("Lesson of project B");
			expect(after).not.toContain("Lesson of project A");
		} finally {
			dir.removeSync();
		}
	});

	// Failure mode: the startup refresh drops learned lessons when the first build had no session object.
	it("keeps learned lessons when the startup refresh follows the SDK's first build", async () => {
		const dir = TempDir.createSync("memory-snapshot-refresh-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, cwd, { content: "Lesson kept through startup" });

			const session = SessionManager.create(cwd, dir.join("sessions"));
			session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			session.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");

			const initial = await localBackend.buildDeveloperInstructions(agentDir, cwd, settings, undefined, 0, session);
			const resumed = await SessionManager.open(sessionFile, dir.join("sessions"));
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				{ sessionManager: resumed },
				agentDir,
				cwd,
				settings,
			);
			const afterRefresh = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, {
				sessionManager: resumed,
			});

			expect(initial).toContain("Lesson kept through startup");
			expect(afterRefresh).toContain("Lesson kept through startup");
		} finally {
			dir.removeSync();
		}
	});

	// Failure mode: a host whose head refresh predates the startup's commit hook ignores the hook, so the startup
	// summary reaches neither the session's memory cache nor its record, and a resumed process never sees it.
	it("writes the startup summary for a host whose head refresh takes no commit hook", async () => {
		const dir = TempDir.createSync("memory-snapshot-refresh-old-host-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			const manager = SessionManager.create(cwd, dir.join("sessions"));
			await manager.ensureOnDisk();
			const session = { sessionManager: manager, proposeHeadRefresh: async () => {} };
			expect(await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session)).toBeUndefined();

			await Bun.write(path.join(getMemoryRoot(agentDir, cwd), "memory_summary.md"), "Startup summary\n");
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(session, agentDir, cwd, settings);

			expect((await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session)) ?? "").toContain(
				"Startup summary",
			);
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");
			const resumed = await SessionManager.open(sessionFile, dir.join("sessions"));
			try {
				expect(
					(await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, { sessionManager: resumed })) ?? "",
				).toContain("Startup summary");
			} finally {
				await resumed.close();
			}
		} finally {
			dir.removeSync();
		}
	});
});
