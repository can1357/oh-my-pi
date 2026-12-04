import { afterEach, describe, expect, mock, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	computeDefaultSessionDir,
	computeDefaultSessionDirAsync,
	hasPositiveMovedProjectEvidence,
	readCwdIdentity,
	sessionDirForCwd,
	stripWindowsExtendedLengthPrefix,
	writeTerminalBreadcrumb,
} from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import {
	getAgentDir,
	getCustomSessionFilesDir,
	getSessionsDir,
	getTerminalSessionsDir,
	hashPath,
	setAgentDir,
} from "@oh-my-pi/pi-utils";
import * as nativePath from "@oh-my-pi/pi-natives/path";
import { resolveEquivalentPath } from "@oh-my-pi/pi-utils/dirs";

const cleanup: string[] = [];
const originalAgentDir = getAgentDir();
const originalTmuxPane = process.env.TMUX_PANE;
let agentDirChanged = false;

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	cleanup.push(dir);
	return dir;
}

function useAgentDir(): string {
	const dir = fs.realpathSync(makeTempDir("omp-agent-"));
	setAgentDir(dir);
	agentDirChanged = true;
	return dir;
}

function legacySessionDir(sessionsRoot: string, cwd: string): string {
	const name = path
		.resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-");
	return path.join(sessionsRoot, `--${name}--`);
}

function writeFile(file: string, content: string | Buffer): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

const readText = (file: string): string => fs.readFileSync(file, "utf8");
const markerFor = (file: string): string => path.join(getCustomSessionFilesDir(), hashPath(file));

function mockHomeAndTemp(home: string, tempRoot: string): void {
	vi.spyOn(os, "homedir").mockReturnValue(home);
	vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
}

afterEach(() => {
	mock.restore();
	if (agentDirChanged) setAgentDir(originalAgentDir);
	agentDirChanged = false;
	if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
	else process.env.TMUX_PANE = originalTmuxPane;
	for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("legacy session directory migration", () => {
	test("concurrent startup lookups await one home sweep, including merges in other buckets", async () => {
		const sessionsRoot = makeTempDir("omp-session-root-");
		const cwd = makeTempDir("omp-session-cwd-");
		const oldDir = legacySessionDir(sessionsRoot, path.join(os.homedir(), "other-project"));
		const newDir = path.join(sessionsRoot, "-other-project");
		writeFile(path.join(oldDir, "saved.jsonl"), "saved\n");
		writeFile(path.join(newDir, "active.jsonl"), "active\n");
		const storage = new FileSessionStorage();
		const read = vi.spyOn(fs.promises, "readdir");
		const syncRead = vi.spyOn(fs, "readdirSync");
		await Promise.all(
			[cwd, path.join(cwd, "nested")].map(async project => {
				const dir = await computeDefaultSessionDirAsync(project, storage, sessionsRoot);
				expect(fs.statSync(dir).isDirectory()).toBe(true);
				expect(readText(path.join(newDir, "saved.jsonl"))).toBe("saved\n");
			}),
		);
		expect(read.mock.calls.filter(([dir]) => dir === sessionsRoot)).toHaveLength(1);
		expect(read.mock.calls.some(([dir]) => dir === oldDir)).toBe(true);
		expect(syncRead).not.toHaveBeenCalled();
		expect(fs.existsSync(oldDir)).toBe(false);
		expect(readText(path.join(newDir, "active.jsonl"))).toBe("active\n");
	});

	test("a synchronous factory can complete an in-flight startup migration", async () => {
		const root = makeTempDir("omp-session-root-");
		const cwd = path.join(os.homedir(), "legacy-project");
		const legacy = legacySessionDir(root, cwd);
		writeFile(path.join(legacy, "saved.jsonl"), "saved\n");
		const storage = new FileSessionStorage();
		const pending = computeDefaultSessionDirAsync(cwd, storage, root);
		const dir = computeDefaultSessionDir(cwd, storage, root);
		expect(readText(path.join(dir, "saved.jsonl"))).toBe("saved\n");
		expect(await pending).toBe(dir);
		expect(fs.existsSync(legacy)).toBe(false);
	});

	test.each([false, true])(
		"recovers hashed home-scoped sessions when the temp root is inside home (collision: %s)",
		async withCollision => {
			const root = makeTempDir("omp-shadowed-home-");
			const home = path.join(root, "home");
			const tempRoot = path.join(home, "tmp");
			const cwd = path.join(tempRoot, "project");
			const sessionsRoot = path.join(root, "sessions");
			fs.mkdirSync(cwd, { recursive: true });
			const digest = Bun.SHA256.hash(resolveEquivalentPath(path.resolve(cwd)).replaceAll("\\", "/"), "hex");
			const oldDir = path.join(sessionsRoot, `home-project-${digest}`);
			const canonicalDir = path.join(sessionsRoot, "-tmp-project");
			const transcript = Buffer.from('{"type":"session","id":"saved","note":"你好"}\r\n');
			writeFile(path.join(oldDir, "saved.jsonl"), transcript);
			if (withCollision) {
				writeFile(path.join(oldDir, "active.jsonl"), "legacy\n");
				writeFile(path.join(canonicalDir, "active.jsonl"), "canonical\n");
			}
			mockHomeAndTemp(home, tempRoot);
			const destination = await computeDefaultSessionDirAsync(cwd, new FileSessionStorage(), sessionsRoot);
			expect(destination).toBe(canonicalDir);
			expect(fs.readFileSync(path.join(destination, "saved.jsonl"))).toEqual(transcript);
			if (withCollision) {
				expect(readText(path.join(oldDir, "active.jsonl"))).toBe("legacy\n");
				expect(readText(path.join(destination, "active.jsonl"))).toBe("canonical\n");
			} else {
				expect(fs.existsSync(oldDir)).toBe(false);
			}
		},
	);

	test("treats a Windows extended-length cwd prefix as the plain path", () => {
		const sessionsRoot = makeTempDir("omp-session-extlen-");
		// On non-Windows both spellings resolve through the same stripped form;
		// on Windows both resolve to `B:\Temp\x`.
		const prefixed = "\\\\?\\B:\\Temp\\x";
		const plain = "B:\\Temp\\x";
		expect(sessionDirForCwd(prefixed, sessionsRoot)).toBe(sessionDirForCwd(plain, sessionsRoot));
		expect(path.basename(sessionDirForCwd(prefixed, sessionsRoot))).not.toContain("?");
	});

	test("strips Windows extended-length and UNC device prefixes", () => {
		expect(stripWindowsExtendedLengthPrefix("\\\\?\\B:\\Temp\\x")).toBe("B:\\Temp\\x");
		expect(stripWindowsExtendedLengthPrefix("\\\\?\\UNC\\server\\share\\x")).toBe("\\\\server\\share\\x");
		expect(stripWindowsExtendedLengthPrefix("B:\\Temp\\x")).toBe("B:\\Temp\\x");
		expect(stripWindowsExtendedLengthPrefix("/tmp/x")).toBe("/tmp/x");
	});

	test("keeps normal home and temp session directory names", () => {
		const root = makeTempDir("omp-session-scopes-");
		const sessionsRoot = path.join(root, "sessions");
		const homeCwd = path.join(root, "home", "project");
		const tempCwd = path.join(root, "tmp", "project");
		for (const dir of [homeCwd, tempCwd]) fs.mkdirSync(dir, { recursive: true });
		mockHomeAndTemp(path.join(root, "home"), path.join(root, "tmp"));
		const storage = new FileSessionStorage();
		expect(computeDefaultSessionDir(homeCwd, storage, sessionsRoot)).toBe(path.join(sessionsRoot, "-project"));
		expect(computeDefaultSessionDir(tempCwd, storage, sessionsRoot)).toBe(path.join(sessionsRoot, "-tmp-project"));
	});

	test("maps a Windows 8.3 temp root alias and its long form to the same bucket", () => {
		const root = fs.realpathSync(makeTempDir("omp-session-short-temp-"));
		const home = path.join(root, "home");
		const longTemp = path.join(home, "AppData", "Local", "Temp");
		const shortTemp = path.join(home, "APPDAT~1", "Local", "Temp");
		const cwd = path.join(longTemp, "project");
		const sessionsRoot = path.join(root, "sessions");
		fs.mkdirSync(cwd, { recursive: true });
		// A real `%TEMP%` alias exists; only an existing path's 8.3 spelling can be expanded.
		fs.mkdirSync(shortTemp, { recursive: true });
		const expand = nativePath.expandWindowsLongPath;
		vi.spyOn(nativePath, "expandWindowsLongPath").mockImplementation(p =>
			p.startsWith(shortTemp) ? longTemp + p.slice(shortTemp.length) : expand(p),
		);
		const storage = new FileSessionStorage();
		const expected = path.join(sessionsRoot, "-tmp-project");
		for (const tempRoot of [shortTemp, longTemp]) {
			mockHomeAndTemp(home, tempRoot);
			expect(computeDefaultSessionDir(cwd, storage, sessionsRoot)).toBe(expected);
		}
	});

	test("keeps a colliding live legacy session reachable through its path", () => {
		const sessionsRoot = makeTempDir("omp-session-root-");
		const cwd = makeTempDir("omp-session-cwd-");
		const storage = new FileSessionStorage();
		const destination = path.join(computeDefaultSessionDir(cwd, storage, sessionsRoot), "active.jsonl");
		const source = path.join(legacySessionDir(sessionsRoot, cwd), "active.jsonl");
		writeFile(source, "live-before\n");
		writeFile(destination, "stale\n");
		const fd = fs.openSync(source, "a");

		computeDefaultSessionDir(cwd, storage, sessionsRoot);
		fs.writeSync(fd, "live-after\n");
		fs.closeSync(fd);

		expect(readText(source)).toBe("live-before\nlive-after\n");
		expect(readText(destination)).toBe("stale\n");
	});
});

test("hasPositiveMovedProjectEvidence is true only when the continue cwd is the same directory inode", () => {
	const from = makeTempDir("omp-cwd-from-");
	const identity = readCwdIdentity(from);
	expect(hasPositiveMovedProjectEvidence(identity, makeTempDir("omp-cwd-unrelated-"))).toBe(false);

	const to = `${from}-renamed`;
	fs.renameSync(from, to);
	cleanup.push(to);
	expect(hasPositiveMovedProjectEvidence(identity, to)).toBe(true);
	expect(hasPositiveMovedProjectEvidence(undefined, to)).toBe(false);
});

describe("custom session-file registry", () => {
	test("records an exact relocated session file and skips managed JSONL files", () => {
		const agentDir = useAgentDir();
		const cwd = makeTempDir("omp-cwd-");
		// A relative extensionless --session path registers the exact file, not its parent.
		writeTerminalBreadcrumb(cwd, path.join(".omp-sessions", "work"));
		const expectedFile = path.join(cwd, ".omp-sessions", "work");
		expect(readText(markerFor(expectedFile))).toBe(expectedFile);

		// The root glob scan covers managed JSONL but skips dot entries, so those must register.
		const managedFile = path.join(getSessionsDir(agentDir), "project", "s.jsonl");
		writeTerminalBreadcrumb(cwd, managedFile);
		expect(fs.existsSync(markerFor(managedFile))).toBe(false);
		for (const hidden of ["..hidden", ".hidden"]) {
			const hiddenFile = path.join(getSessionsDir(agentDir), hidden, "chat.jsonl");
			writeTerminalBreadcrumb(cwd, hiddenFile);
			expect(readText(markerFor(hiddenFile))).toBe(hiddenFile);
		}
	});

	test.skipIf(process.platform === "win32")("classifies linked and missing transcript paths", () => {
		useAgentDir();
		const cwd = makeTempDir("omp-cwd-");
		const root = getSessionsDir();
		const bucket = path.join(root, "visible");
		const sibling = `${root}-other`;
		const escape = path.join(root, "escape");
		const alias = path.join(cwd, "alias");
		const dangling = path.join(bucket, "dangling.jsonl");
		const linkedFile = path.join(bucket, "linked.jsonl");
		const linkedText = path.join(bucket, "linked-text.jsonl");
		writeFile(path.join(bucket, "existing.jsonl"), "");
		writeFile(path.join(bucket, "work.txt"), "");
		writeFile(path.join(sibling, "external.jsonl"), "");
		fs.symlinkSync(sibling, escape);
		fs.symlinkSync(bucket, alias);
		fs.symlinkSync(path.join(cwd, "missing"), dangling);
		fs.symlinkSync(path.join(sibling, "external.jsonl"), linkedFile);
		fs.symlinkSync(path.join(bucket, "work.txt"), linkedText);

		for (const [file, needsMarker] of [
			[path.join(bucket, "new.jsonl"), false],
			[path.join(bucket, "missing", "nested", "new.jsonl"), false],
			[path.join(bucket, ".missing", "new.jsonl"), true],
			[path.join(sibling, "new.jsonl"), true],
			[path.join(escape, "new.jsonl"), true],
			[path.join(escape, "missing", "nested", "new.jsonl"), true],
			[path.join(alias, "existing.jsonl"), false],
			[path.join(alias, "missing", "new.jsonl"), true],
			[path.join(alias, ".missing", "new.jsonl"), true],
			[dangling, true],
			[linkedFile, true],
			[linkedText, true],
		] as const) {
			writeTerminalBreadcrumb(cwd, file, true);
			expect(fs.existsSync(markerFor(file))).toBe(needsMarker);
		}
	});

	test("leaves identical breadcrumb and marker files unwritten when the same session is recorded again", () => {
		const agentDir = useAgentDir();
		const cwd = makeTempDir("omp-cwd-");
		process.env.TMUX_PANE = "%pointer-write-test";
		const terminalId = getTerminalId();
		if (!terminalId) throw new Error("Expected a terminal id for breadcrumb test");
		const sessionFile = path.join(cwd, "custom.jsonl");
		writeTerminalBreadcrumb(cwd, sessionFile);
		const crumb = path.join(getTerminalSessionsDir(agentDir), terminalId);
		const marker = markerFor(sessionFile);
		const written = new Date(Date.now() - 60_000);
		fs.utimesSync(crumb, written, written);
		fs.utimesSync(marker, written, written);

		writeTerminalBreadcrumb(cwd, sessionFile);
		expect(fs.statSync(crumb).mtimeMs).toBe(written.getTime());
		expect(fs.statSync(marker).mtimeMs).toBe(written.getTime());

		// A changed pointer (fresh lazy boundary) still lands.
		writeTerminalBreadcrumb(cwd, sessionFile, true);
		expect(readText(crumb).split("\n")).toContain("fresh");
	});

	test("records no marker for a session on a non-filesystem storage backend", async () => {
		const agentDir = useAgentDir();
		const cwd = makeTempDir("omp-cwd-");
		// gc reads marker targets from disk, so a marker naming a virtual path could only dangle.
		await SessionManager.create(cwd, path.join(cwd, "virtual"), new MemorySessionStorage()).close();
		const registry = getCustomSessionFilesDir(agentDir);
		expect(fs.existsSync(registry) ? fs.readdirSync(registry) : []).toEqual([]);
	});
});

test("a relative session directory stores the session file under an absolute path", async () => {
	const cwd = makeTempDir("omp-cwd-");
	// `--session-dir ./sess` arrives relative to the process cwd.
	const manager = SessionManager.create(
		cwd,
		path.relative(process.cwd(), path.join(cwd, "sess")),
		new MemorySessionStorage(),
	);
	try {
		expect(manager.getSessionDir()).toBe(path.join(cwd, "sess"));
		expect(path.dirname(manager.getSessionFile() ?? "")).toBe(path.join(cwd, "sess"));
	} finally {
		await manager.close();
	}
});
