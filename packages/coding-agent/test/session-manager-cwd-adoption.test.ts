import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"] as const;
const originalEnv = ENV_KEYS.map(key => [key, process.env[key]] as const);

function makeTempDir(): string {
	const dir = TempDir.createSync("pi-cwd-adoption-");
	tempDirs.push(dir);
	return dir.path();
}

beforeEach(() => {
	setAgentDir(path.join(makeTempDir(), "agent"));
});

afterEach(async () => {
	for (const [key, value] of originalEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	__resetDirsFromEnvForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

/** Persist a one-message session whose header records `cwd` (what resume adoption keys off) and return its file. */
async function writeSession(cwd: string, sessionDir: string): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.rewriteEntries();
	const file = manager.getSessionFile();
	if (!file) throw new Error("expected a persisted session file");
	return file;
}

/** A session stored in `store` whose recorded project directory has been deleted. */
async function writeOrphanedSession(store: string): Promise<string> {
	const goneProject = makeTempDir();
	const file = await writeSession(goneProject, store);
	await removeWithRetries(goneProject);
	return file;
}

/** A session whose header predates the cwd field. */
async function writeLegacySession(): Promise<string> {
	const project = makeTempDir();
	const file = await writeSession(project, path.join(project, "sessions"));
	const lines = (await Bun.file(file).text()).split("\n").filter(Boolean);
	const headerIndex = lines.findIndex(line => line.startsWith('{"type":"session"'));
	lines[headerIndex] = JSON.stringify({ ...JSON.parse(lines[headerIndex]), cwd: "" });
	await Bun.write(file, `${lines.join("\n")}\n`);
	return file;
}

describe("SessionManager cwd adoption on resume", () => {
	it("adopts the resumed session's cwd and session directory, and restores them on rollback", async () => {
		const projectA = makeTempDir();
		const projectB = makeTempDir();
		const sessionsA = path.join(projectA, "sessions");
		const sessionsB = path.join(projectB, "sessions");
		const fileB = await writeSession(projectB, sessionsB);
		const manager = SessionManager.create(projectA, sessionsA);
		const snapshot = manager.captureState();

		await manager.setSessionFile(fileB);
		expect(manager.getCwd()).toBe(path.resolve(projectB));
		expect(manager.getSessionDir()).toBe(path.resolve(sessionsB));
		// New session/fork targets follow the adopted directory, not the launch one.
		expect(manager.getHeader()?.cwd).toBe(path.resolve(projectB));

		manager.restoreState(snapshot);
		expect(manager.getCwd()).toBe(path.resolve(projectA));
		expect(manager.getSessionDir()).toBe(path.resolve(sessionsA));
	});

	it.each([
		["the resumed legacy session has no recorded cwd", writeLegacySession],
		// Adopting a missing cwd would make the follow-up setProjectDir chdir throw.
		["the resumed session's project directory is gone", () => writeOrphanedSession(makeTempDir())],
	])("keeps the launch cwd and session directory when %s", async (_, writeTarget) => {
		const launch = makeTempDir();
		const launchSessions = path.join(launch, "sessions");
		const file = await writeTarget();
		const manager = SessionManager.create(launch, launchSessions);
		await manager.setSessionFile(file);

		expect(manager.getCwd()).toBe(path.resolve(launch));
		expect(manager.getSessionDir()).toBe(path.resolve(launchSessions));
	});

	it("clears fallback persistence after adopting an accessible session", async () => {
		const launch = makeTempDir();
		const deniedFile = await writeOrphanedSession(makeTempDir());
		const accessibleFile = await writeSession(launch, path.join(launch, "sessions"));

		const manager = await SessionManager.open(deniedFile, undefined, undefined, { initialCwd: launch });
		await manager.setSessionFile(accessibleFile);
		await manager.addWorkspaceDirectory(path.join(launch, "extra"));
		await manager.flush();
		await manager.close();

		const reopened = await SessionManager.open(accessibleFile);
		try {
			expect(reopened.getAdditionalDirectories()).toContain(path.join(launch, "extra"));
		} finally {
			await reopened.close();
		}
	});

	it("opens a session whose project directory is gone at the launch cwd without a whole-file read", async () => {
		const launch = makeTempDir();
		const store = makeTempDir();
		const file = await writeOrphanedSession(store);
		class CountingFileSessionStorage extends FileSessionStorage {
			fullReads = 0;
			override readText(filePath: string): Promise<string> {
				this.fullReads++;
				return super.readText(filePath);
			}
		}
		const storage = new CountingFileSessionStorage();

		const manager = await SessionManager.open(file, undefined, storage, { initialCwd: launch });

		expect(manager.getCwd()).toBe(path.resolve(launch));
		// /new and /branch anchor to the launch cwd, not the deleted project's store.
		expect(manager.getSessionDir()).toBe(SessionManager.getDefaultSessionDir(launch));
		// Resume streams the journal; it never buffers the whole file as one string.
		expect(storage.fullReads).toBe(0);
	});
});
