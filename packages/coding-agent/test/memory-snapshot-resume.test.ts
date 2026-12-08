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

/** A session over `sessionManager` whose startup adoption publishes its prompt rebuild when `publishes`. */
function startupSession(sessionManager: SessionManager, publishes = true) {
	return {
		sessionManager,
		isStreaming: false,
		runToolRegistryMutation: <T>(mutation: () => Promise<T>) => mutation(),
		promptUnanswered: () => true,
		refreshBaseSystemPrompt: async (commitIf?: () => boolean, options?: { onPublished?: () => void }) => {
			if (publishes && commitIf?.() !== false) options?.onPublished?.();
		},
	};
}

/** A persisted session with one answered prompt, as a process leaves it. */
async function answeredSession(cwd: string, sessionDir: string): Promise<{ session: SessionManager; file: string }> {
	const session = SessionManager.create(cwd, sessionDir);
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
	const file = session.getSessionFile();
	if (!file) throw new Error("session has no file");
	return { session, file };
}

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
			moved.setCwdWithoutRelocation(projectB);
			const block = await buildMemoryToolDeveloperInstructions(agentDir, projectB, settings, {
				sessionManager: moved,
			});

			expect(block).toContain("Lesson of project B");
			expect(block).not.toContain("Lesson of project A");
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
				startupSession(resumed),
				agentDir,
				cwd,
				settings,
				() => true,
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

	// Failure mode: the startup records a summary no published prompt carried, and a resumed process sends it.
	it("records no adopted summary for a resume when the startup rebuild publishes no prompt", async () => {
		const dir = TempDir.createSync("memory-snapshot-unpublished-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await saveLearnedLesson(agentDir, cwd, { content: "Lesson of the first build" });
			const { session, file } = await answeredSession(cwd, dir.join("sessions"));
			await localBackend.buildDeveloperInstructions(agentDir, cwd, settings, undefined, 0, session);
			await Bun.write(path.join(getMemoryRoot(agentDir, cwd), "memory_summary.md"), "Unpublished guidance");

			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				startupSession(session, false),
				agentDir,
				cwd,
				settings,
				() => true,
			);
			await session.flush();
			const resumed = await SessionManager.open(file, dir.join("sessions"));
			const block = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, { sessionManager: resumed });

			expect(block).toContain("Lesson of the first build");
			expect(block).not.toContain("Unpublished guidance");
		} finally {
			dir.removeSync();
		}
	});
});
