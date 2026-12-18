import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { listAllSessions, resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, refreshDirsFromEnv, setAgentDir } from "@oh-my-pi/pi-utils";
import { tuiSlash } from "../helpers/codingagen-29";

let tempDir: string;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const storage = new FileSessionStorage();
const sessionId = (prefix: string) => `${prefix}-02fb-7000-8dac-396e2f84d484`;
const header = (id: string, cwd: string) =>
	JSON.stringify({ type: "session", id, timestamp: "2026-01-01T00:00:00.000Z", cwd });

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-command-"));
	setAgentDir(path.join(tempDir, "agent"));
});

afterEach(async () => {
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(path.join(getConfigRootDir(), "agent"));
		delete process.env.PI_CODING_AGENT_DIR;
	}
	await fs.rm(tempDir, { recursive: true, force: true });
});

async function writeSession(id: string, cwd = tempDir, sessionDir = computeDefaultSessionDir(cwd, storage)) {
	const sessionPath = path.join(sessionDir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
	await Bun.write(sessionPath, `${header(id, cwd)}\n`);
	return sessionPath;
}

/** The sibling a session moves to when it cannot keep writing `parentId`'s file. */
async function writeContinuation(parentId: string, id: string, sessionDir: string) {
	const sessionPath = path.join(sessionDir, `2026-01-02T00-00-00-000Z_${id}.jsonl`);
	const start = { type: "session", id, timestamp: "2026-01-02T00:00:00.000Z", cwd: tempDir };
	const turn = {
		type: "message",
		id: `${id}-turn`,
		timestamp: "2026-01-02T00:00:01.000Z",
		message: { role: "user", content: "after the move-off", timestamp: 1 },
	};
	await Bun.write(
		sessionPath,
		`${JSON.stringify({ ...start, parentSession: parentId, continuationOf: parentId })}\n${JSON.stringify(turn)}\n`,
	);
	return sessionPath;
}

async function resume(argument: string, cwd = tempDir, sessionDir = tempDir) {
	const h = tuiSlash({
		showSessionSelector: vi.fn(),
		handleResumeSession: vi.fn(async () => {}),
		sessionManager: { getCwd: () => cwd, getSessionDir: () => sessionDir },
	});
	expect(await h.run(`/resume${argument}`)).toBe(true);
	expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	return h;
}

async function mkdirs(...names: string[]) {
	const dirs = names.map(name => path.join(tempDir, name));
	for (const dir of dirs) await fs.mkdir(dir, { recursive: true });
	return dirs;
}

describe("/resume slash command", () => {
	it.each([
		["", undefined],
		[" @claude", "claude"],
		[" @codex", "codex"],
		[" @agy", "agy"],
	])("opens the session selector for /resume%s", async (argument, source) => {
		const h = await resume(argument);
		expect(h.showSessionSelector).toHaveBeenCalledTimes(1);
		if (source) expect(h.showSessionSelector).toHaveBeenCalledWith(source);
		expect(h.handleResumeSession).not.toHaveBeenCalled();
		expect(h.showError).not.toHaveBeenCalled();
	});

	it("opens semantic search for /resume ?<query> and opens plain picker for bare /resume ?", async () => {
		const hQuery = await resume(" ?oauth bug");
		expect(hQuery.showSessionSelector).toHaveBeenCalledTimes(1);
		expect(hQuery.showSessionSelector).toHaveBeenCalledWith(undefined, {
			initialQuery: "oauth bug",
			autoSemanticSearch: true,
		});
		expect(hQuery.handleResumeSession).not.toHaveBeenCalled();

		const hBare = await resume(" ?");
		expect(hBare.showSessionSelector).toHaveBeenCalledTimes(1);
		expect(hBare.showSessionSelector).toHaveBeenCalledWith(undefined, undefined);
		expect(hBare.showError).not.toHaveBeenCalled();
	});

	it.each([
		["the current cwd", async () => [await writeSession(sessionId("019ed676")), tempDir, tempDir]],
		[
			// The active session directory is checked before global cwd buckets.
			"the active session directory",
			async () => {
				const [cwd, sessionDir] = await mkdirs("current", "custom-sessions");
				return [await writeSession(sessionId("019ed676"), cwd, sessionDir), cwd, sessionDir];
			},
		],
		[
			"another cwd",
			async () => {
				const [cwd, otherCwd] = await mkdirs("current", "other");
				return [await writeSession(sessionId("019ed676"), otherCwd), cwd, computeDefaultSessionDir(cwd, storage)];
			},
		],
	])("resumes a matching session id prefix from %s", async (_case, arrange) => {
		const [sessionPath, cwd, sessionDir] = await arrange();
		const h = await resume(" 019ed676", cwd, sessionDir);
		expect(h.showSessionSelector).not.toHaveBeenCalled();
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.handleResumeSession).toHaveBeenCalledWith(sessionPath, { continuation: undefined });
	});

	// Conflict recovery leaves a file that no longer reads as the session it found.
	it.each([
		["no longer reads as a session", () => "not a session journal\n"],
		["now holds another session", () => `${header(sessionId("019edb33"), tempDir)}\n`],
	])("resumes the continuation of an id whose file %s", async (_case, replacement) => {
		const id = sessionId("019eda11");
		const sessionDir = computeDefaultSessionDir(tempDir, storage);
		const replaced = await writeSession(id, tempDir, sessionDir);
		const continuation = await writeContinuation(id, sessionId("019eda22"), sessionDir);
		await Bun.write(replaced, replacement());
		const h = await resume(" 019eda11");
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.handleResumeSession).toHaveBeenCalledWith(continuation, {
			continuation: expect.objectContaining({ from: replaced, copies: 2 }),
		});
	});

	it("keeps explicit session directories scoped unless global fallback is enabled", async () => {
		const [currentCwd, otherCwd, customSessionDir] = await mkdirs("current", "other", "custom-sessions");
		const sessionPath = await writeSession(sessionId("019ed888"), otherCwd);

		expect(await resolveResumableSession("019ed888", currentCwd, customSessionDir)).toBeUndefined();
		const fallback = await resolveResumableSession("019ed888", currentCwd, customSessionDir, {
			allowGlobalFallback: true,
		});
		expect(fallback?.scope).toBe("global");
		expect(fallback?.session.path).toBe(sessionPath);
	});

	it("shows an error when no session id matches", async () => {
		const h = await resume(" missing-session");
		expect(h.showError).toHaveBeenCalledWith('Session "missing-session" not found');
		expect(h.handleResumeSession).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")("lists and resumes sessions stored in XDG_DATA_HOME", async () => {
		const xdgDataDir = path.join(tempDir, "xdg-data");
		await fs.mkdir(path.join(xdgDataDir, "omp"), { recursive: true });
		const originalXdgData = process.env.XDG_DATA_HOME;
		const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		process.env.XDG_DATA_HOME = xdgDataDir;
		refreshDirsFromEnv();
		try {
			const [projA, projB] = await mkdirs("projA", "projB");
			const id = sessionId("019ed999");
			const sessionPath = await writeSession(id, projA);
			expect(sessionPath.startsWith(path.join(xdgDataDir, "omp"))).toBe(true);
			expect((await listAllSessions(storage)).some(s => s.id === id)).toBe(true);

			const h = await resume(" 019ed999", projB);
			expect(h.showError).not.toHaveBeenCalled();
			expect(h.handleResumeSession).toHaveBeenCalledWith(sessionPath, { continuation: undefined });
		} finally {
			if (originalXdgData !== undefined) process.env.XDG_DATA_HOME = originalXdgData;
			else delete process.env.XDG_DATA_HOME;
			if (originalPiCodingAgentDir !== undefined) process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
			refreshDirsFromEnv();
		}
	});
});
