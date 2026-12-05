import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nativeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import * as utilsModule from "@oh-my-pi/pi-utils";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { readSessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveSessionRecovery } from "@oh-my-pi/pi-coding-agent/session/session-recovery";

let root: string;
const GIT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_INDEX_FILE",
	"GIT_WORK_TREE",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
] as const;
let savedGitEnv: Record<string, string | undefined>;

beforeEach(async () => {
	savedGitEnv = Object.fromEntries(GIT_ENV_KEYS.map(key => [key, process.env[key]]));
	Object.assign(process.env, {
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	});
	delete process.env.GIT_DIR;
	delete process.env.GIT_INDEX_FILE;
	delete process.env.GIT_WORK_TREE;
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-recovery-"));
});

afterEach(async () => {
	for (const key of GIT_ENV_KEYS) {
		const value = savedGitEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await fs.rm(root, { recursive: true, force: true });
});

async function directory(name: string): Promise<string> {
	const result = path.join(root, name);
	await fs.mkdir(result, { recursive: true });
	return result;
}

function missingDirectory(name: string): string {
	return path.join(root, name);
}

function session(cwd: string, sessionPath = path.join(root, "session.jsonl")): SessionInfo {
	return {
		path: sessionPath,
		id: "019e84ed-b4cc-7000-9c87-5afe6df992c1",
		cwd,
		created: new Date(0),
		modified: new Date(0),
		messageCount: 0,
		size: 0,
		firstMessage: "",
		allMessagesText: "",
	};
}

async function removedWorktreeFixture(): Promise<{
	repo: string;
	missingCwd: string;
	sessionDir: string;
	sessionPath: string;
}> {
	const repo = await directory("repo");
	await $`git init -q`.cwd(repo).quiet();
	await $`git -c user.name=Test -c user.email=test@example.com commit --allow-empty -qm init`.cwd(repo).quiet();

	const linked = path.join(root, "linked");
	await $`git worktree add -q -b recovery ${linked}`.cwd(repo).quiet();
	const sessionDir = SessionManager.getDefaultSessionDir(repo, root);
	const linkedSessionDir = SessionManager.getDefaultSessionDir(linked, root);
	await fs.rm(linked, { recursive: true, force: true });

	return {
		repo,
		missingCwd: linked,
		sessionDir,
		sessionPath: path.join(linkedSessionDir, "legacy.jsonl"),
	};
}

describe("resolveSessionRecovery", () => {
	it("keeps the recorded cwd when it still exists", async () => {
		const recordedCwd = await directory("recorded");
		const launchCwd = await directory("launch");

		expect(await resolveSessionRecovery(session(recordedCwd), launchCwd)).toEqual({ kind: "unchanged" });
	});

	it("keeps the launch-directory fallback for a session with no recorded cwd", async () => {
		const launchCwd = await directory("launch");

		expect(await resolveSessionRecovery(session(""), launchCwd)).toEqual({ kind: "unchanged" });
	});

	it("relocates a legacy removed-worktree session to the current repository", async () => {
		const fixture = await removedWorktreeFixture();

		expect(
			await resolveSessionRecovery(
				session(fixture.missingCwd, fixture.sessionPath),
				fixture.repo,
				fixture.sessionDir,
			),
		).toEqual({ kind: "relocate", directory: fixture.repo });
	});

	it("relocates a removed-worktree session into the worktree the resume runs in", async () => {
		const repo = await directory("repo");
		await $`git init -q`.cwd(repo).quiet();
		await $`git -c user.name=Test -c user.email=test@example.com commit --allow-empty -qm init`.cwd(repo).quiet();
		const linked = path.join(root, "linked");
		const current = path.join(root, "current-worktree");
		await $`git worktree add -q -b linked ${linked}`.cwd(repo).quiet();
		await $`git worktree add -q -b current-worktree ${current}`.cwd(repo).quiet();
		const linkedSessionDir = SessionManager.getDefaultSessionDir(linked, root);
		await fs.rm(linked, { recursive: true, force: true });

		expect(
			await resolveSessionRecovery(
				session(linked, path.join(linkedSessionDir, "session.jsonl")),
				current,
				SessionManager.getDefaultSessionDir(current, root),
			),
		).toEqual({ kind: "relocate", directory: current });
	});

	it("asks for a directory when the missing cwd is not a removed worktree", async () => {
		const launchCwd = await directory("unrelated");
		const missingCwd = missingDirectory("missing-cwd");

		expect(await resolveSessionRecovery(session(missingCwd), launchCwd)).toEqual({
			kind: "choose-directory",
		});
	});

	it("relocates to the saved primary worktree when the session bucket belongs to it", async () => {
		const fixture = await removedWorktreeFixture();
		const launchCwd = await directory("unrelated");

		expect(
			await resolveSessionRecovery(
				{
					...session(fixture.missingCwd, fixture.sessionPath),
					repository: { sessionWorktreeRoot: fixture.missingCwd, primaryWorktreeRoot: fixture.repo },
				},
				launchCwd,
				fixture.sessionDir,
			),
		).toEqual({ kind: "relocate", directory: fixture.repo });
	});

	it("prefers the current repository over the saved primary worktree", async () => {
		const fixture = await removedWorktreeFixture();
		const current = path.join(root, "current-worktree");
		await $`git worktree add -q -b current-worktree ${current}`.cwd(fixture.repo).quiet();

		expect(
			await resolveSessionRecovery(
				{
					...session(fixture.missingCwd, fixture.sessionPath),
					repository: { sessionWorktreeRoot: fixture.missingCwd, primaryWorktreeRoot: fixture.repo },
				},
				current,
				SessionManager.getDefaultSessionDir(current, root),
			),
		).toEqual({ kind: "relocate", directory: current });
	});

	it("asks for a directory when the saved primary is missing or malformed", async () => {
		const launchCwd = await directory("unrelated");
		const missingCwd = missingDirectory("missing-cwd");
		const missingPrimary = missingDirectory("missing-primary");

		expect(
			await resolveSessionRecovery(
				{
					...session(missingCwd),
					repository: { sessionWorktreeRoot: missingCwd, primaryWorktreeRoot: missingPrimary },
				},
				launchCwd,
			),
		).toEqual({ kind: "choose-directory" });

		const existingRelative = path.relative(process.cwd(), await directory("existing-primary"));
		expect(
			await resolveSessionRecovery(
				{
					...session(missingCwd),
					repository: { sessionWorktreeRoot: missingCwd, primaryWorktreeRoot: existingRelative },
				},
				launchCwd,
			),
		).toEqual({ kind: "choose-directory" });
	});

	it("records worktree roots in the session header and lists them", async () => {
		const repo = await directory("repo");
		await $`git init -q`.cwd(repo).quiet();
		await $`git -c user.name=Test -c user.email=test@example.com commit --allow-empty -qm init`.cwd(repo).quiet();
		const linked = path.join(root, "linked");
		await $`git worktree add -q -b linked ${linked}`.cwd(repo).quiet();
		const sessionDir = SessionManager.getDefaultSessionDir(linked, root);
		const manager = SessionManager.create(linked, sessionDir);
		manager.appendMessage({ role: "user", content: "worktree session", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const sessionPath = manager.getSessionFile();
		if (!sessionPath) throw new Error("Expected a persisted session file");
		await manager.close();

		const info = await readSessionInfo(sessionPath);
		expect(info?.repository).toEqual({
			sessionWorktreeRoot: path.resolve(linked),
			primaryWorktreeRoot: path.resolve(repo),
		});
	});

	it("reads repository roots beyond the listing prefix", async () => {
		const launchCwd = await directory("unrelated");
		const missingCwd = missingDirectory("missing-cwd");
		const primary = await directory("primary");
		const repository = { sessionWorktreeRoot: missingCwd, primaryWorktreeRoot: primary };
		const additionalDirectories = Array.from({ length: 200 }, (_, index) =>
			path.join(root, `additional-${index}-${"x".repeat(32)}`),
		);
		const line = JSON.stringify({
			type: "session",
			version: 4,
			id: "oversized",
			timestamp: new Date(0).toISOString(),
			cwd: missingCwd,
			title: "oversized",
			additionalDirectories,
			repository,
		});
		expect(Buffer.byteLength(line)).toBeGreaterThan(4096);
		const sessionDir = await directory("sessions");
		const sessionPath = path.join(sessionDir, "oversized.jsonl");
		await fs.writeFile(sessionPath, `${line}\n`);

		const info = await readSessionInfo(sessionPath);
		expect(info?.cwd).toBe(missingCwd);
		expect(info?.repository).toEqual(repository);
	});

	it("surfaces access(X_OK) errors for an existing recorded cwd", async () => {
		const recordedCwd = await directory("recorded");
		const launchCwd = await directory("launch");
		const accessError = Object.assign(new Error("permission denied"), { code: "EACCES" });
		const realAccess = nativeFs.promises.access.bind(nativeFs.promises);
		const probe = spyOn(nativeFs.promises, "access").mockImplementation((async (target, mode) => {
			if (path.resolve(String(target)) === path.resolve(recordedCwd)) throw accessError;
			return realAccess(target, mode);
		}) as typeof nativeFs.promises.access);

		try {
			await expect(resolveSessionRecovery(session(recordedCwd), launchCwd)).rejects.toBe(accessError);
		} finally {
			probe.mockRestore();
		}
	});

	it("asks for a directory when the recorded cwd is a regular file or below one", async () => {
		const launchCwd = await directory("launch");
		const file = path.join(root, "not-a-directory");
		await fs.writeFile(file, "x");

		expect(await resolveSessionRecovery(session(file), launchCwd)).toEqual({ kind: "choose-directory" });
		expect(await resolveSessionRecovery(session(path.join(file, "sub")), launchCwd)).toEqual({
			kind: "choose-directory",
		});
	});

	it("asks for a directory when the current worktree is not enterable", async () => {
		const fixture = await removedWorktreeFixture();
		const enterable = spyOn(utilsModule, "directoryIsEnterable").mockResolvedValue(false);

		try {
			expect(
				await resolveSessionRecovery(
					session(fixture.missingCwd, fixture.sessionPath),
					fixture.repo,
					fixture.sessionDir,
				),
			).toEqual({ kind: "choose-directory" });
		} finally {
			enterable.mockRestore();
		}
	});

	it("asks for a directory when the saved primary exists but is not enterable", async () => {
		const fixture = await removedWorktreeFixture();
		const launchCwd = await directory("unrelated");
		const realEnterable = utilsModule.directoryIsEnterable;
		const enterable = spyOn(utilsModule, "directoryIsEnterable").mockImplementation(async dir =>
			path.resolve(dir) === path.resolve(fixture.repo) ? false : realEnterable(dir),
		);

		try {
			expect(
				await resolveSessionRecovery(
					{
						...session(fixture.missingCwd, fixture.sessionPath),
						repository: { sessionWorktreeRoot: fixture.missingCwd, primaryWorktreeRoot: fixture.repo },
					},
					launchCwd,
					fixture.sessionDir,
				),
			).toEqual({ kind: "choose-directory" });
		} finally {
			enterable.mockRestore();
		}
	});

	it("asks for a directory when an explicit sessionDir cannot corroborate the saved root", async () => {
		const fixture = await removedWorktreeFixture();
		const launchCwd = await directory("unrelated");
		const sharedSessionDir = await directory("shared-sessions");

		expect(
			await resolveSessionRecovery(
				{
					...session(fixture.missingCwd, fixture.sessionPath),
					repository: { sessionWorktreeRoot: fixture.missingCwd, primaryWorktreeRoot: fixture.repo },
				},
				launchCwd,
				sharedSessionDir,
			),
		).toEqual({ kind: "choose-directory" });
	});

	it("returns undefined quickly for an oversized unterminated header", async () => {
		const sessionDir = await directory("sessions");
		const sessionPath = path.join(sessionDir, "huge.jsonl");
		await fs.writeFile(sessionPath, "a".repeat((1 << 20) + 1024));
		const started = Date.now();

		expect(await readSessionInfo(sessionPath)).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(5000);
	});

	it("surfaces stat errors for an existing recorded cwd", async () => {
		const recordedCwd = await directory("recorded");
		const launchCwd = await directory("launch");
		const accessError = Object.assign(new Error("permission denied"), { code: "EACCES" });
		const probe = spyOn(nativeFs.promises, "stat").mockImplementation((async (
			_target: nativeFs.PathLike,
			_options?: nativeFs.StatOptions,
		) => {
			throw accessError;
		}) as typeof nativeFs.promises.stat);

		try {
			await expect(resolveSessionRecovery(session(recordedCwd), launchCwd)).rejects.toBe(accessError);
		} finally {
			probe.mockRestore();
		}
	});
});
