/**
 * Caller-chosen session ids (`--session-id`, RPC `new_session.sessionId`): the id names the new session, and an id
 * that is malformed or that a session already carries is refused before anything changes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { CODEX_CLIENT_VERSION } from "@oh-my-pi/pi-catalog/wire/codex";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager, normalizeSessionIdArg, SessionResolutionError } from "@oh-my-pi/pi-coding-agent/main";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionIdError } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd, sessionDirNamesForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { SYMLINKS_USABLE } from "./helpers/symlink-support";

const ID = "019ea530-5e55-7000-8000-00000000a001";
const OTHER_ID = "019ea530-5e55-7000-8000-00000000a002";

const args = (overrides: Partial<Args>): Args => ({
	messages: [],
	fileArgs: [],
	unknownFlags: new Map(),
	unrecognizedFlags: [],
	invalidFlagValues: [],
	...overrides,
});
const stubSettings = { get: () => undefined } as unknown as Settings;

let temp: TempDir;
let cwd: string;
let sessionDir: string;
const opened: SessionManager[] = [];

beforeEach(() => {
	temp = TempDir.createSync("omp-session-explicit-id-");
	cwd = temp.path();
	sessionDir = path.join(cwd, "sessions");
});

afterEach(async () => {
	for (const manager of opened.splice(0)) await manager.close();
	vi.restoreAllMocks();
	temp.removeSync();
});

/** Saves one turn in `manager` and gives up its ownership lease, as an exited process would. */
async function persistAndClose(manager: SessionManager): Promise<string> {
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.rewriteEntries();
	await manager.close();
	return manager.getSessionFile()!;
}

async function launch(overrides: Partial<Args>): Promise<SessionManager> {
	const manager = await createSessionManager(args({ sessionDir, ...overrides }), cwd, stubSettings);
	if (!manager) throw new Error("expected a session manager");
	opened.push(manager);
	return manager;
}

/** Writes a saved session `name` in `dir` whose header carries `id`, with `content` as its title and one turn. */
async function savedSession(dir: string, name: string, id: string, content = name): Promise<string> {
	const file = path.join(dir, name);
	await Bun.write(
		file,
		`${serializeTitleSlot({ title: content, updatedAt: "2025-02-01T00:00:00Z" })}${[
			{ type: "session", version: 3, id, timestamp: "2025-02-01T00:00:00Z", cwd },
			{
				type: "message",
				id: "00000001",
				parentId: null,
				timestamp: "2025-02-01T00:00:01Z",
				message: { role: "user", content, timestamp: 1 },
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	return file;
}

describe("--session-id", () => {
	it("starts a new session under an unused id, and opens it when launched with the id again", async () => {
		const file = await persistAndClose(await launch({ sessionId: ID }));
		expect(path.basename(file)).toEndWith(`_${ID}.jsonl`);

		const parsed = args({ sessionDir, sessionId: ID });
		const reopened = await createSessionManager(parsed, cwd, stubSettings);
		if (reopened) opened.push(reopened);
		expect(reopened?.getSessionFile()).toBe(file);
		expect(reopened?.getEntries()).toHaveLength(1);
		// Startup then carries on as `--resume <id>`: it restores the session's model and project.
		expect(parsed).toMatchObject({ resume: ID, sessionId: undefined });
	});

	it("names the --fork copy, keeping the source as its parent", async () => {
		const source = await persistAndClose(SessionManager.create(cwd, sessionDir, undefined, { sessionId: OTHER_ID }));

		const fork = await launch({ fork: source, sessionId: ID });
		expect(fork.getSessionId()).toBe(ID);
		expect(fork.getHeader()?.parentSession).toBe(OTHER_ID);
	});

	it("names a --no-session session", async () => {
		const manager = await launch({ noSession: true, sessionId: ID });
		expect(manager.getSessionId()).toBe(ID);
	});

	const saveUnder = (sessionId: string) =>
		persistAndClose(SessionManager.create(cwd, sessionDir, undefined, { sessionId }));
	const taken = `Session id ${ID} is already in use.`;
	it.each<{ label: string; arrange: () => Promise<Partial<Args>>; sessionId: string; message: string }>([
		{
			label: "an id a live session holds before writing anything",
			arrange: async () => {
				opened.push(SessionManager.create(cwd, sessionDir, undefined, { sessionId: ID }));
				return {};
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "a --fork into an id a saved session carries",
			arrange: async () => {
				await saveUnder(ID);
				return { fork: await saveUnder(OTHER_ID) };
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "a --no-session session under an id a saved session carries",
			arrange: async () => {
				await saveUnder(ID);
				return { noSession: true };
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "a --fork into an id a local current.jsonl carries",
			arrange: async () => {
				await savedSession(sessionDir, "current.jsonl", ID);
				return { fork: await saveUnder(OTHER_ID) };
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "a --no-session session under an id a local current.jsonl carries",
			arrange: async () => {
				await savedSession(sessionDir, "current.jsonl", ID);
				return { noSession: true };
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "an id that is not a lowercase UUID",
			arrange: async () => ({}),
			sessionId: ID.toUpperCase(),
			message: `Session id "${ID.toUpperCase()}" is not a lowercase UUID.`,
		},
		{
			label: "a path-like id",
			arrange: async () => ({}),
			sessionId: "../escape",
			message: 'Session id "../escape" is not a lowercase UUID.',
		},
	])("refuses $label as a hinted CLI error, writing no session", async ({ arrange, sessionId, message }) => {
		const overrides = await arrange();
		const before = await fsp.readdir(sessionDir).catch(() => []);
		const caught = await createSessionManager(args({ sessionDir, sessionId, ...overrides }), cwd, stubSettings).catch(
			(err: unknown) => err,
		);
		expect(caught).toBeInstanceOf(SessionResolutionError);
		expect(caught).toMatchObject({ message, hint: expect.stringContaining("--session-id") });
		expect(await fsp.readdir(sessionDir).catch(() => [])).toEqual(before);
	});

	it.each<Partial<Args>>([{ resume: OTHER_ID }, { resume: true }, { continue: true }])(
		"refuses to resume beside it: %o",
		async overrides => {
			await expect(
				createSessionManager(args({ sessionDir, sessionId: ID, ...overrides }), cwd, stubSettings),
			).rejects.toMatchObject({
				message: "--session-id cannot be combined with --continue, --resume, or --restore",
			});
		},
	);
});

describe("--session-id project lookup", () => {
	const dirs = useTempAgentDir("omp-explicit-id-project-");

	it.skipIf(!SYMLINKS_USABLE)("reopens a session in the launch project's symlinked bucket", async () => {
		const file = await persistAndClose(SessionManager.create(cwd, sessionDir, undefined, { sessionId: ID }));
		const bucket = sessionDirForCwd(cwd);
		await fsp.mkdir(path.dirname(bucket), { recursive: true });
		await fsp.symlink(sessionDir, bucket, "dir");

		const reopened = await launch({ sessionId: ID, sessionDir: undefined });
		expect(await fsp.realpath(reopened.getSessionFile()!)).toBe(await fsp.realpath(file));
		expect(reopened.getEntries()).toHaveLength(1);
	});

	it("reopens another project's id unless an explicit directory excludes it", async () => {
		const other = temp.join("other");
		await fsp.mkdir(other);
		const file = await persistAndClose(
			SessionManager.create(other, sessionDirForCwd(other), undefined, { sessionId: ID }),
		);

		await expect(launch({ sessionId: ID })).rejects.toThrow(`Session id ${ID} is already in use.`);
		const reopened = await launch({ sessionId: ID, sessionDir: undefined });
		expect(reopened.getSessionFile()).toBe(file);
	});

	it("--session-id prefers local current.jsonl without listing other projects", async () => {
		const local = await savedSession(sessionDirForCwd(cwd), "current.jsonl", ID, "local conversation");
		const other = temp.join("other");
		await fsp.mkdir(other);
		await savedSession(sessionDirForCwd(other), `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID, "other copy");
		const listed = vi.spyOn(fs.promises, "readdir");

		const reopened = await launch({ sessionId: ID, sessionDir: undefined });
		expect(reopened.getSessionFile()).toBe(local);
		expect(reopened.getEntries()).toMatchObject([{ message: { content: "local conversation" } }]);
		expect(
			listed.mock.calls
				.filter(([, options]) => typeof options === "object" && options?.withFileTypes === true)
				.map(([dir]) => String(dir)),
		).not.toContain(path.dirname(sessionDirForCwd(cwd)));
	});

	it("reopens an id held only in local current.jsonl instead of creating a duplicate", async () => {
		const local = await savedSession(sessionDir, "current.jsonl", ID);

		const reopened = await launch({ sessionId: ID });
		const file = reopened.getSessionFile();
		const entries = reopened.getEntries();
		await persistAndClose(reopened);
		expect((await fsp.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"))).toEqual(["current.jsonl"]);
		expect(file).toBe(local);
		expect(entries).toHaveLength(1);
	});

	it("reopens an id a local generated file named for another id holds instead of creating a duplicate", async () => {
		const misnamed = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${OTHER_ID}.jsonl`, ID);

		const reopened = await launch({ sessionId: ID });
		const file = reopened.getSessionFile();
		const entries = reopened.getEntries();
		await persistAndClose(reopened);
		expect((await fsp.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"))).toEqual([
			path.basename(misnamed),
		]);
		expect(file).toBe(misnamed);
		expect(entries).toHaveLength(1);
	});

	it("starts a new session when a local header carries a longer id that only begins with the id", async () => {
		const local = await savedSession(sessionDir, "current.jsonl", `${ID}-copy`);
		const before = await Bun.file(local).text();

		const created = await launch({ sessionId: ID });
		expect(created.getSessionId()).toBe(ID);
		expect(path.basename(created.getSessionFile()!)).toEndWith(`_${ID}.jsonl`);
		expect(await Bun.file(local).text()).toBe(before);
	});

	it("reopens an id saved in the project's legacy session directory instead of creating a duplicate", async () => {
		const bucket = sessionDirForCwd(cwd);
		const legacyName = `--${path
			.resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-")}--`;
		await savedSession(path.join(path.dirname(bucket), legacyName), "current.jsonl", ID);

		const reopened = await launch({ sessionId: ID, sessionDir: undefined });
		const file = reopened.getSessionFile();
		const entries = reopened.getEntries();
		await persistAndClose(reopened);
		expect((await fsp.readdir(bucket)).filter(name => name.endsWith(".jsonl"))).toEqual(["current.jsonl"]);
		expect(file).toBe(path.join(bucket, "current.jsonl"));
		expect(entries).toHaveLength(1);
	});

	it("--session-id keeps global mtime order and explicit-directory exclusions", async () => {
		const other = temp.join("other");
		const newest = temp.join("newest");
		await fsp.mkdir(other);
		await fsp.mkdir(newest);
		const named = await savedSession(sessionDirForCwd(other), `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID);
		const current = await savedSession(sessionDirForCwd(newest), "current.jsonl", ID, "newest global copy");
		await fsp.utimes(named, 1, 1);
		await fsp.utimes(current, 2, 2);

		await expect(launch({ sessionId: ID })).rejects.toThrow(`Session id ${ID} is already in use.`);
		const reopened = await launch({ sessionId: ID, sessionDir: undefined });
		expect(reopened.getSessionFile()).toBe(current);
		expect(reopened.getEntries()).toMatchObject([{ message: { content: "newest global copy" } }]);
	});

	/**
	 * A fresh-id CLI launch used to read every local header twice. Exercise the exported startup normalizer
	 * then createSessionManager with the same parse, as main() does, without starting providers or the TUI.
	 * The direct row protects callers that do not run startup normalization.
	 */
	it.each(["startup", "direct"] as const)(
		"avoids a second fresh-id directory scan on the %s launch path",
		async launchPath => {
			const fileCount = 8;
			for (let i = 0; i < fileCount; i++) {
				const id = `019ea530-5e55-7000-8000-${(0x100000000000 + i).toString(16)}`;
				await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${id}.jsonl`, id);
			}
			const parsed = args({ sessionDir, sessionId: ID });
			const reads = vi.spyOn(FileSessionStorage.prototype, "readTextSlices");

			if (launchPath === "startup") await normalizeSessionIdArg(parsed, cwd);
			const created = await createSessionManager(parsed, cwd, stubSettings);
			if (created) opened.push(created);
			expect(created?.getSessionId()).toBe(ID);
			expect(path.basename(created?.getSessionFile() ?? "")).toEndWith(`_${ID}.jsonl`);
			expect(reads.mock.calls.filter(([, , suffix]) => suffix === 0)).toHaveLength(fileCount);
			expect(created?.getEntries()).toEqual([]);
		},
	);

	/**
	 * The exported-function rows cannot catch startup wiring regressions. Launch the real source CLI in RPC
	 * mode, forwarding instrumented header reads to FileSessionStorage; get_state proves the chosen session.
	 * Stdin EOF drains that request and shuts down cleanly without a prompt or model call.
	 */
	it("reads fresh-id headers once through the real RPC CLI entry", async () => {
		const fileCount = 8;
		for (let i = 0; i < fileCount; i++) {
			const id = `019ea530-5e55-7000-8000-${(0x200000000000 + i).toString(16)}`;
			await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${id}.jsonl`, id);
		}
		const preload = temp.join("read-counts.ts");
		const report = temp.join("read-counts.json");
		await Bun.write(
			preload,
			`
import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage } from ${JSON.stringify(new URL("../src/session/session-storage.ts", import.meta.url).href)};
const read = FileSessionStorage.prototype.readTextSlices;
const headerFiles: string[] = [];
FileSessionStorage.prototype.readTextSlices = async function (file, prefix, suffix) {
	if (suffix === 0 && path.dirname(file) === ${JSON.stringify(sessionDir)}) headerFiles.push(file);
	return read.call(this, file, prefix, suffix);
};
const fetch = globalThis.fetch;
let fetchAttempts = 0;
globalThis.fetch = async () => {
	fetchAttempts++;
	throw new Error("The explicit-id CLI regression must stay offline");
};
process.once("exit", () => {
	FileSessionStorage.prototype.readTextSlices = read;
	globalThis.fetch = fetch;
	fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ headerFiles, fetchAttempts }));
});
`,
		);
		const child = Bun.spawn(
			[
				process.execPath,
				"--preload",
				preload,
				path.join(import.meta.dir, "../src/cli.ts"),
				"--mode",
				"rpc",
				"--session-dir",
				sessionDir,
				"--session-id",
				ID,
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-5",
				"--offline",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-tools",
				"--no-lsp",
			],
			{
				cwd,
				env: {
					PATH: Bun.env.PATH,
					LD_LIBRARY_PATH: Bun.env.LD_LIBRARY_PATH,
					HOME: temp.join("home"),
					USERPROFILE: temp.join("home"),
					PI_CODING_AGENT_DIR: temp.join("agent"),
					XDG_CONFIG_HOME: temp.join("config"),
					XDG_DATA_HOME: temp.join("data"),
					XDG_CACHE_HOME: temp.join("cache"),
					PI_TEST_RUNTIME: "1",
					// The catalog's openai-codex cache namespace reads the Codex client version. Unpinned, the
					// first read starts an npm refresh through global fetch; pin it to the version a cold cache uses.
					PI_AI_CODEX_CLIENT_VERSION: CODEX_CLIENT_VERSION,
					PI_NO_TITLE: "1",
					CI: "true",
					NO_COLOR: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 25_000,
			},
		);
		const stderr = new Response(child.stderr).text();
		try {
			child.stdin.write(`${JSON.stringify({ type: "get_state", id: "explicit-id" })}\n`);
			await child.stdin.end();
			let response: Record<string, unknown> | undefined;
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (isRecord(frame) && frame.type === "response" && frame.id === "explicit-id") response = frame;
			}
			const exitCode = await child.exited;
			const errors = await stderr;
			if (exitCode !== 0) throw new Error(`RPC CLI exited ${exitCode}: ${errors}`);
			expect(response).toMatchObject({
				success: true,
				command: "get_state",
				data: { sessionId: ID, sessionFile: expect.stringContaining(`_${ID}.jsonl`), messageCount: 0 },
			});
			const observed: { headerFiles: string[]; fetchAttempts: number } = await Bun.file(report).json();
			expect(observed.headerFiles).toHaveLength(fileCount);
			expect(observed.fetchAttempts).toBe(0);
		} finally {
			child.kill();
			await child.exited;
			await stderr;
		}
	}, 30_000);

	it.each(["sessionId", "sessionDir", "fork", "noSession", "cwd", "restore"] as const)(
		"rechecks a fresh-id decision after %s changes",
		async changed => {
			const other = temp.join("changed");
			await fsp.mkdir(other);
			const parsed = args({ sessionDir: changed === "cwd" ? undefined : sessionDir, sessionId: ID });
			await normalizeSessionIdArg(parsed, cwd);
			const targetId = changed === "sessionId" ? OTHER_ID : ID;
			const targetDir = changed === "sessionDir" ? other : changed === "cwd" ? sessionDirForCwd(other) : sessionDir;
			const target = await savedSession(targetDir, "current.jsonl", targetId);
			let launchCwd = cwd;
			switch (changed) {
				case "sessionId":
					parsed.sessionId = targetId;
					break;
				case "sessionDir":
					parsed.sessionDir = targetDir;
					break;
				case "fork":
					parsed.fork = await savedSession(other, "source.jsonl", OTHER_ID);
					break;
				case "noSession":
					parsed.noSession = true;
					break;
				case "cwd":
					launchCwd = other;
					break;
				case "restore":
					parsed.restore = true;
					break;
			}

			if (changed === "fork" || changed === "noSession") {
				await expect(createSessionManager(parsed, launchCwd, stubSettings)).rejects.toMatchObject({
					message: `Session id ${ID} is already in use.`,
				});
			} else {
				const reopened = await createSessionManager(parsed, launchCwd, stubSettings);
				if (reopened) opened.push(reopened);
				expect(reopened?.getSessionFile()).toBe(target);
				expect(reopened?.getEntries()).toHaveLength(1);
			}
		},
	);

	it.each<Partial<Args>>([{ continue: true }, { resume: OTHER_ID }, { resume: OTHER_ID, restore: true }])(
		"refuses conflicting session selection added after startup normalization: %o",
		async overrides => {
			const parsed = args({ sessionDir, sessionId: ID });
			await normalizeSessionIdArg(parsed, cwd);
			Object.assign(parsed, overrides);

			await expect(createSessionManager(parsed, cwd, stubSettings)).rejects.toMatchObject({
				message: "--session-id cannot be combined with --continue, --resume, or --restore",
			});
		},
	);

	it("rechecks an id when a later direct launch reuses the same parsed object", async () => {
		const parsed = args({ sessionDir, sessionId: ID, noSession: true });
		const first = await createSessionManager(parsed, cwd, stubSettings);
		if (first) opened.push(first);
		await first?.close();
		await savedSession(sessionDir, "current.jsonl", ID);

		await expect(createSessionManager(parsed, cwd, stubSettings)).rejects.toMatchObject({
			message: `Session id ${ID} is already in use.`,
		});
	});

	it("exhausts cold headers with bounded I/O and no ordering stats before creating a fresh id", async () => {
		for (let i = 0; i < 130; i++) {
			const id = `019ea530-5e55-7000-8000-${(0x100000000000 + i).toString(16)}`;
			await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${id}.jsonl`, i === 129 ? ID : id);
		}
		let active = 0;
		let peak = 0;
		const readSlices = FileSessionStorage.prototype.readTextSlices;
		const reads = vi.spyOn(FileSessionStorage.prototype, "readTextSlices").mockImplementation(async function (
			this: FileSessionStorage,
			file: string,
			prefix: number,
			suffix: number,
		) {
			active++;
			peak = Math.max(peak, active);
			try {
				return await readSlices.call(this, file, prefix, suffix);
			} finally {
				active--;
			}
		});
		const stats = vi.spyOn(FileSessionStorage.prototype, "statSync");
		const orderingStats = vi.spyOn(fs.promises, "stat");

		const created = await launch({ sessionId: OTHER_ID, noSession: true });
		expect(created.getSessionId()).toBe(OTHER_ID);
		expect(reads.mock.calls).toHaveLength(130);
		expect(reads.mock.calls.every(([, prefix, suffix]) => prefix === 4096 && suffix === 0)).toBe(true);
		expect(peak).toBeLessThanOrEqual(16);
		expect(stats).not.toHaveBeenCalled();
		expect(orderingStats.mock.calls.filter(([file]) => path.dirname(String(file)) === sessionDir)).toEqual([]);
		await expect(launch({ sessionId: ID, noSession: true })).rejects.toThrow(`Session id ${ID} is already in use.`);
	});

	it("refuses a filename collision even when its cached header carries another id", async () => {
		await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${ID}.jsonl`, OTHER_ID);
		await SessionManager.list(cwd, sessionDir);
		const reads = vi.spyOn(FileSessionStorage.prototype, "readTextSlices");

		await expect(launch({ sessionId: ID, noSession: true })).rejects.toThrow(`Session id ${ID} is already in use.`);
		expect(reads).not.toHaveBeenCalled();
	});

	it("uses warm status scans, including negative results, without rereading unchanged headers", async () => {
		await savedSession(sessionDir, "current.jsonl", ID);
		await Bun.write(path.join(sessionDir, "invalid.jsonl"), "not a session\n");
		await SessionManager.list(cwd, sessionDir);
		const reads = vi.spyOn(FileSessionStorage.prototype, "readTextSlices");

		const created = await launch({ sessionId: OTHER_ID, noSession: true });
		expect(created.getSessionId()).toBe(OTHER_ID);
		await expect(launch({ sessionId: ID, noSession: true })).rejects.toThrow(`Session id ${ID} is already in use.`);
		expect(reads).not.toHaveBeenCalled();
	});

	it.each(["size", "mtime"] as const)("rechecks a cached header when only its %s changes", async changed => {
		const file = await savedSession(sessionDir, "current.jsonl", OTHER_ID);
		await fsp.utimes(file, 1, 1);
		const before = await Bun.file(file).text();
		const stat = await fsp.stat(file);
		await SessionManager.list(cwd, sessionDir);
		await Bun.write(file, before.replace(OTHER_ID, ID) + (changed === "size" ? "\n" : ""));
		await fsp.utimes(file, stat.atime, changed === "mtime" ? new Date(stat.mtimeMs + 1_000) : stat.mtime);
		const after = await fsp.stat(file);
		if (changed === "size") {
			expect(after.mtimeMs).toBe(stat.mtimeMs);
			expect(after.size).toBeGreaterThan(stat.size);
		} else {
			expect(after.size).toBe(stat.size);
			expect(after.mtimeMs).toBeGreaterThan(stat.mtimeMs);
		}

		await expect(launch({ sessionId: ID, noSession: true })).rejects.toThrow(`Session id ${ID} is already in use.`);
	});

	async function snapshotDirectory(root: string): Promise<Record<string, string>> {
		const snapshot: Record<string, string> = {};
		const visit = async (dir: string): Promise<void> => {
			for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
				const file = path.join(dir, entry.name);
				const name = path.relative(root, file);
				if (entry.isDirectory()) {
					snapshot[name] = "directory";
					await visit(file);
				} else {
					snapshot[name] = (await fsp.readFile(file)).toString("base64");
				}
			}
		};
		await visit(root);
		return snapshot;
	}

	it.each([
		{ label: "a malformed id", sessionId: ID.toUpperCase(), fork: false, noSession: false },
		{ label: "a --fork id held in a legacy bucket", sessionId: ID, fork: true, noSession: false },
		{ label: "a --no-session id held in a legacy bucket", sessionId: ID, fork: false, noSession: true },
	])("refuses $label without changing legacy directory paths or bytes", async entry => {
		const bucket = sessionDirForCwd(cwd);
		const sessionsRoot = path.dirname(bucket);
		for (const name of sessionDirNamesForCwd(cwd)) {
			if (name === path.basename(bucket)) continue;
			const legacy = path.join(sessionsRoot, name);
			await savedSession(legacy, "current.jsonl", ID);
			await Bun.write(path.join(legacy, "artifacts", "payload.bin"), new Uint8Array([0, 255, 10, 13]));
			await fsp.mkdir(path.join(legacy, "empty"));
		}
		const source = await savedSession(temp.join("source"), "source.jsonl", OTHER_ID);
		const before = { agent: await snapshotDirectory(dirs.dir), project: await snapshotDirectory(cwd) };

		const caught = await createSessionManager(
			args({ sessionId: entry.sessionId, fork: entry.fork ? source : undefined, noSession: entry.noSession }),
			cwd,
			stubSettings,
		).catch((error: unknown) => error);
		if (caught instanceof SessionManager) opened.push(caught);
		expect(caught).toBeInstanceOf(SessionResolutionError);
		expect(caught).toMatchObject({
			message:
				entry.sessionId === ID
					? `Session id ${ID} is already in use.`
					: `Session id "${entry.sessionId}" is not a lowercase UUID.`,
			hint: expect.stringContaining("--session-id"),
		});
		expect({ agent: await snapshotDirectory(dirs.dir), project: await snapshotDirectory(cwd) }).toEqual(before);
	});
});

describe("RPC new_session sessionId", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let shared: TempDir;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		shared = TempDir.createSync("omp-session-explicit-id-shared-");
		authStorage = await AuthStorage.create(path.join(shared.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(shared.path(), "models.yml"));
	});
	afterAll(() => {
		authStorage.close();
		shared.removeSync();
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	/** A live session under `sessionId` whose agent holds one message, so a teardown would show. */
	function liveSession(sessionId?: string): AgentSession {
		const agent = new Agent({
			initialState: {
				systemPrompt: ["Test"],
				tools: [],
				messages: [{ role: "user", content: "keep me", timestamp: Date.now() }],
			},
		});
		const sessionManager = SessionManager.create(cwd, sessionDir, undefined, { sessionId });
		const session = new AgentSession({ agent, sessionManager, settings: Settings.isolated(), modelRegistry });
		sessions.push(session);
		return session;
	}

	it("starts the new session under the id", async () => {
		const session = liveSession();
		const result = await handleRpcSessionChange(session, { type: "new_session", sessionId: ID });
		expect(result).toEqual({ type: "new_session", data: { cancelled: false } });
		expect(session.sessionId).toBe(ID);
		expect(path.basename(session.sessionFile!)).toEndWith(`_${ID}.jsonl`);
	});

	it.each([
		{ label: "the id the current session carries", sessionId: ID },
		{ label: "a malformed id", sessionId: "not-a-uuid" },
	])("refuses $label and keeps the current session", async ({ sessionId }) => {
		const session = liveSession(ID);
		const sessionFile = session.sessionFile;
		await expect(handleRpcSessionChange(session, { type: "new_session", sessionId })).rejects.toBeInstanceOf(
			SessionIdError,
		);
		expect(session.sessionId).toBe(ID);
		expect(session.sessionFile).toBe(sessionFile);
		expect(session.messages).toHaveLength(1);
	});

	it("refuses an id a saved current.jsonl in its directory carries, and keeps the current session", async () => {
		await savedSession(sessionDir, "current.jsonl", ID);
		const session = liveSession();
		const sessionId = session.sessionId;
		const sessionFile = session.sessionFile;
		const change = handleRpcSessionChange(session, { type: "new_session", sessionId: ID });
		await expect(change).rejects.toBeInstanceOf(SessionIdError);
		expect(session.sessionId).toBe(sessionId);
		expect(session.sessionFile).toBe(sessionFile);
		expect(session.messages).toHaveLength(1);
	});
});
