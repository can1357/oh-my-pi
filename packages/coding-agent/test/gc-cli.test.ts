import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { withStatsSyncLock } from "@oh-my-pi/omp-stats/aggregator";
import {
	GC_AUTO_COMPRESS_INTERVAL_MS,
	GC_AUTO_COMPRESS_LOG,
	scheduleGcAutoCompress,
} from "@oh-my-pi/pi-coding-agent/cli/gc-auto-compress";
import { type GcCommandFlags, type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import * as gcCompress from "@oh-my-pi/pi-coding-agent/cli/gc-compress";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { BlobStore, blobStagingPath } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import * as sessionContext from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, sessionStagingPath } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	getBlobsDir,
	getCustomSessionFilesDir,
	getHistoryDbPath,
	getSessionsDir,
	getTerminalSessionsDir,
	hashPath,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import { runCli } from "../src/cli";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

let root: string;
let writes: string[] = [];
let stderrWrites: string[] = [];
let settingsState: SettingsTestState | undefined;
const originalExitCode = process.exitCode;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-"));
	writes = [];
	stderrWrites = [];
	process.exitCode = 0;
	spyOn(process.stdout, "write").mockImplementation(chunk => writes.push(String(chunk)) > 0);
	spyOn(process.stderr, "write").mockImplementation(chunk => stderrWrites.push(String(chunk)) > 0);
});

afterEach(async () => {
	process.exitCode = originalExitCode;
	// Also restores every spy, including those a test installs.
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	// gc and Settings.init open agent.db under root; Windows cannot delete an open file.
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

const TS = "2026-01-01T00:00:00.000Z";
/** Archive every completed session idle past 30 days, keeping none by count. */
const ARCHIVE_NOW: GcCommandFlags = {
	archive: true,
	coldArchiveAfterDays: 30,
	retainNewestGlobal: 0,
	retainNewestPerCwd: 0,
	apply: true,
};
const ARCHIVE_CONFIG = { ...ARCHIVE_NOW, blobs: false, wal: false, coldArchiveAfterDays: 7, apply: undefined };
const DISABLED_CONFIG = { blobs: false, archive: false, wal: false };
const STATS_TABLES = ["messages", "user_messages", "tool_calls", "file_offsets"] as const;
const ENTRY_COLUMNS = "session_file TEXT NOT NULL, entry_id TEXT NOT NULL, timestamp INTEGER NOT NULL";
const STATS_SCHEMA: Record<string, string> = {
	messages: `(${ENTRY_COLUMNS}, UNIQUE(session_file, entry_id))`,
	user_messages: `(${ENTRY_COLUMNS}, UNIQUE(session_file, entry_id))`,
	tool_calls: `(${ENTRY_COLUMNS}, tool_call_id TEXT NOT NULL, UNIQUE(session_file, tool_call_id))`,
	file_offsets: "(session_file TEXT PRIMARY KEY, offset INTEGER NOT NULL, last_modified INTEGER NOT NULL)",
	tool_approvals:
		"(session_file TEXT NOT NULL, tool_call_id TEXT NOT NULL, PRIMARY KEY (session_file, tool_call_id)) WITHOUT ROWID",
};
const HISTORY_TABLE =
	"CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL, session_id TEXT)";

const gc = (flags: GcCommandFlags = {}) => runGcCommand({ flags: { agentDir: root, ...flags } });
const archiveGc = (flags: GcCommandFlags = {}) => gc({ ...ARCHIVE_NOW, ...flags });
const blobGc = () => gc({ blobs: true, apply: true });
const exists = (file: string) => Bun.file(file).exists();
const gcLock = () => path.join(root, "gc.lock");
const sessionsDir = (project = "project") => path.join(getSessionsDir(root), project);
const archiveDir = (project = "project") => path.join(root, "archive", "sessions", project);
const statsDbPath = () => path.join(root, "stats.db");
const blobRef = (hash: string) => `blob:sha256:${hash}`;
const userMsg = (content: unknown) => ({ type: "message", message: { role: "user", content } });
const msgEntry = (id: string, parentId: string | null, message: Record<string, unknown>, timestamp = TS) => ({
	type: "message",
	id,
	parentId,
	timestamp,
	message,
});

function hashFor(label: string): string {
	return new Bun.SHA256().update(label).digest("hex");
}

function header(id: string, extra: Record<string, unknown> = {}) {
	return { type: "session", version: 3, id, timestamp: TS, cwd: "/tmp", ...extra };
}

/** One JSON line per record; strings are written verbatim. */
function jsonl(records: unknown[]): string {
	return records.map(record => `${typeof record === "string" ? record : JSON.stringify(record)}\n`).join("");
}

async function agePath(file: string, ageDays = 1): Promise<void> {
	const ts = new Date(Date.now() - ageDays * 86_400_000);
	await fs.utimes(file, ts, ts);
}

async function writeJsonl(file: string, records: unknown[], ageDays?: number): Promise<string> {
	await Bun.write(file, jsonl(records));
	if (ageDays !== undefined) await agePath(file, ageDays);
	return file;
}

const STATUS_TAIL = {
	complete: { role: "assistant", content: [] },
	pending: { role: "user", content: "waiting" },
	interrupted: { role: "assistant", content: [{ type: "toolCall", id: "tool-1" }] },
};

async function writeSession(
	id: string,
	status: keyof typeof STATUS_TAIL = "complete",
	options: { blobRef?: string; ageDays?: number; filename?: string; project?: string; agentDir?: string } = {},
): Promise<string> {
	const dir = path.join(getSessionsDir(options.agentDir ?? root), options.project ?? "project");
	const records: unknown[] = [header(id)];
	if (options.blobRef) records.push(userMsg(options.blobRef));
	records.push({ type: "message", message: STATUS_TAIL[status] });
	return writeJsonl(path.join(dir, `${options.filename ?? id}.jsonl`), records, options.ageDays);
}

/** Writes a blob whose content is `label`; aged blobs are old enough to sweep. */
async function writeBlob(label: string, aged = true): Promise<{ hash: string; file: string }> {
	const hash = hashFor(label);
	const file = path.join(getBlobsDir(root), hash);
	await Bun.write(file, label);
	if (aged) await agePath(file);
	return { hash, file };
}

async function writeConfig(dir: string, settings: Record<string, unknown>): Promise<void> {
	const lines = Object.entries(settings)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `  ${key}: ${value}`);
	await Bun.write(path.join(dir, "config.yml"), ["gc:", ...lines, ""].join("\n"));
}

async function execDb(dbPath: string, ...statements: string[]): Promise<void> {
	await fs.mkdir(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath);
	try {
		for (const statement of statements) db.run(statement);
	} finally {
		db.close();
	}
}

function queryDb(dbPath: string, sql: string): unknown[] {
	const db = new Database(dbPath);
	try {
		return db.query(sql).all();
	} finally {
		db.close();
	}
}

/** Creates history.db prompt history with one row per session id. */
function seedHistory(...sessionIds: string[]): Promise<void> {
	const rows = sessionIds.map(id => `INSERT INTO history (prompt, session_id) VALUES ('prompt', '${id}')`);
	return execDb(getHistoryDbPath(root), HISTORY_TABLE, ...rows);
}

const hasErrorStartingWith = (result: GcResult, prefix: string) =>
	result.archive?.errors.some(error => error.startsWith(prefix));

/** Runs `run` while another writer holds `id`'s session ownership lease. */
async function withLease<T>(id: string, file: string, run: () => Promise<T>, agentDir = root): Promise<T> {
	const release = new FileSessionStorage(getSessionsDir(agentDir)).claimSession(id, file);
	if (!release) throw new Error("Expected to claim the session lease");
	try {
		return await run();
	} finally {
		release();
	}
}

const stats = (sql: string) => queryDb(statsDbPath(), sql);
const history = (sql: string) => queryDb(getHistoryDbPath(root), sql);

/** Creates stats.db tables; a table seeded only with paths gets the legacy single-column schema. */
function seedStats(tables: Record<string, Array<string | Array<string | number>>>): void {
	const db = new Database(statsDbPath());
	try {
		for (const table in tables) {
			const rows = tables[table];
			const legacy = rows.every(row => typeof row === "string");
			db.run(`CREATE TABLE ${table} ${legacy ? "(session_file TEXT NOT NULL)" : STATS_SCHEMA[table]}`);
			for (const row of rows) {
				const values = typeof row === "string" ? [row] : row;
				db.query(`INSERT INTO ${table} VALUES (${values.map(() => "?").join(", ")})`).run(...values);
			}
		}
	} finally {
		db.close();
	}
}

/** Serves `Bun.file(path).stream()` for each mapped path: its chunks in order, then `error` if given, else EOF. */
function spyFileStreams(streams: Map<string, Array<Uint8Array<ArrayBuffer>>>, error?: Error): void {
	const realFile = Bun.file.bind(Bun);
	spyOn(Bun, "file").mockImplementation((source, options) => {
		const file = realFile(source as string, options);
		const chunks = streams.get(String(source));
		if (!chunks) return file;
		file.stream = () => {
			let index = 0;
			return new ReadableStream<Uint8Array<ArrayBuffer>>({
				pull(controller) {
					if (index < chunks.length) controller.enqueue(chunks[index++]);
					else if (error) controller.error(error);
					else controller.close();
				},
			});
		};
		return file;
	});
}

/** Runs `hook` before every real `fs.rename`; a throwing hook fails the rename. */
function beforeRename(hook: (source: string, destination: string) => unknown) {
	const rename = fs.rename.bind(fs);
	return spyOn(fs, "rename").mockImplementation(async (source, destination) => {
		await hook(String(source), String(destination));
		await rename(source, destination);
	});
}

function beforeUnlink(hook: (target: string) => unknown) {
	const unlink = fs.unlink.bind(fs);
	return spyOn(fs, "unlink").mockImplementation(async target => {
		await hook(String(target));
		await unlink(target);
	});
}

describe("runGcCommand blob sweep", () => {
	test("dry-run reports old unreferenced blobs; --apply deletes them, keeping referenced and fresh blobs", async () => {
		const orphan = await writeBlob("orphan");
		const referenced = await writeBlob("referenced");
		const fresh = await writeBlob("fresh-orphan", false);
		await writeSession("session-1", "complete", { blobRef: blobRef(referenced.hash) });
		setAgentDir(root);

		// Without --agent-dir, gc uses the active configured agent dir.
		const dryRun = await runGcCommand({ flags: { blobs: true } });
		expect(dryRun.agentDir).toBe(root);
		expect(dryRun.blobs).toMatchObject({ wouldDelete: 1, deleted: 0 });
		expect(await exists(orphan.file)).toBe(true);

		const applied = await blobGc();
		expect(applied.blobs).toMatchObject({ wouldDelete: 1, deleted: 1 });
		expect(await exists(orphan.file)).toBe(false);
		for (const kept of [referenced.file, fresh.file]) expect(await exists(kept)).toBe(true);
	});

	test.each([
		{
			when: "after the sweep scanned it as an old orphan",
			intercept: "rename",
			counts: { deleted: 0, wouldDelete: 0 },
		},
		{ when: "while the sweep is deleting it", intercept: "unlink", counts: {} },
	])("--apply keeps a blob reused $when", async ({ intercept, counts }) => {
		const data = `reused-${intercept}`;
		const { file, hash } = await writeBlob(data);
		const store = new BlobStore(getBlobsDir(root));
		// A session reuses the blob (refreshing its mtime) after gc took its candidate snapshot and before the new
		// reference reaches a session file: right before gc first moves or removes it, or while deleting it.
		let reused = false;
		const reuse = async (target: string) => {
			if (reused || !path.basename(target).includes(hash)) return;
			reused = true;
			await store.put(Buffer.from(data));
		};
		if (intercept === "rename") beforeRename(reuse);
		beforeUnlink(reuse);

		const result = await blobGc();

		expect(reused).toBe(true);
		expect(result.blobs).toMatchObject(counts);
		expect(await Bun.file(file).text()).toBe(data);
	});

	test("--apply removes staging files abandoned by interrupted blob writes", async () => {
		const blobDir = getBlobsDir(root);
		const abandoned = blobStagingPath(path.join(blobDir, `${hashFor("abandoned")}.png`));
		const inFlight = blobStagingPath(path.join(blobDir, hashFor("in-flight")));
		await Bun.write(abandoned, "partial");
		await agePath(abandoned);
		await Bun.write(inFlight, "partial");

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(1);
		expect(await exists(abandoned)).toBe(false);
		expect(await exists(inFlight)).toBe(true);
	});

	/** Writes `transcript` referencing one old blob beside an old orphan; the sweep must keep only the reference. */
	async function expectSweepScans(transcript: string): Promise<void> {
		const referenced = await writeBlob(`referenced:${transcript}`);
		const orphan = await writeBlob(`orphan:${transcript}`);
		await writeJsonl(transcript, [header("work"), userMsg(blobRef(referenced.hash))]);

		const result = await blobGc();

		expect(result.blobs).toMatchObject({ referenced: 1, deleted: 1 });
		expect(await exists(referenced.file)).toBe(true);
		expect(await exists(orphan.file)).toBe(false);
	}

	test("--apply resolves breadcrumbed relative session paths from their recorded cwd", async () => {
		// A relative --session-dir transcript outside the managed roots. GC runs from another cwd, so
		// resolving the relative path from process.cwd() would miss this transcript and delete its blob.
		const projectDir = path.join(root, "project");
		await Bun.write(path.join(getTerminalSessionsDir(root), "tty-1"), `${projectDir}\n.omp-sessions/work.jsonl\n`);
		await expectSweepScans(path.join(projectDir, ".omp-sessions", "work.jsonl"));
	});

	test("--apply scans an exact extensionless session file after its breadcrumb is overwritten", async () => {
		// Invisible to the root-scan globs; only the persistent registry records the exact file.
		const transcript = path.join(root, "external-sessions", "work");
		await Bun.write(path.join(getCustomSessionFilesDir(root), "session-1"), transcript);
		await expectSweepScans(transcript);
	});

	test.skipIf(process.platform === "win32")("--apply scans a session file recorded by a linked marker", async () => {
		const transcript = path.join(root, "external-sessions", "linked");
		const target = path.join(root, "marker-targets", "session-1");
		await Bun.write(target, transcript);
		await fs.mkdir(getCustomSessionFilesDir(root), { recursive: true });
		await fs.symlink(target, path.join(getCustomSessionFilesDir(root), "session-1"));
		await expectSweepScans(transcript);
	});

	test("--apply keeps a blob referenced only by a session under another agent dir's managed root", async () => {
		const cwd = path.join(root, "project");
		await fs.mkdir(cwd, { recursive: true });
		setAgentDir(root);
		// An SDK manager rooted in another agent dir's sessions still writes its
		// blobs to this agent dir's store, whose gc never scans that root.
		const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, path.join(root, "other")));
		const sessionFile = manager.getSessionFile();
		await manager.close();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		// The terminal has since moved on to another session.
		await fs.rm(getTerminalSessionsDir(root), { recursive: true, force: true });
		await expectSweepScans(sessionFile);
	});

	test("keeps raw blob references split across chunks in journals, archives, and backups", async () => {
		const active = await writeBlob("active-chunks");
		const archived = await writeBlob("archived-chunks");
		const backup = await writeBlob("backup-chunks");
		const orphan = await writeBlob("not-a-reference");
		const encoder = new TextEncoder();
		const journals = new Map<string, Uint8Array<ArrayBuffer>>([
			[path.join(sessionsDir(), "active.jsonl"), encoder.encode(`malformed "${blobRef(active.hash)}`)],
			[
				path.join(archiveDir(), "archived.jsonl.gz"),
				gzipSync(`${" ".repeat(16 * 1024 - 20)}${blobRef(archived.hash)}\ninvalid tail`),
			],
			[
				path.join(sessionsDir(), "lost.jsonl.1234567890.bak"),
				encoder.encode(`broken BLOB:SHA256:${backup.hash.toUpperCase()}\r\n${blobRef(orphan.hash)}x`),
			],
		]);
		for (const [file, bytes] of journals) await Bun.write(file, bytes);
		const sevenByteChunks = (bytes: Uint8Array<ArrayBuffer>) =>
			Array.from({ length: Math.ceil(bytes.length / 7) }, (_, index) => bytes.subarray(index * 7, index * 7 + 7));
		spyFileStreams(new Map([...journals].map(([file, bytes]) => [file, sevenByteChunks(bytes)])));

		const result = await blobGc();

		expect(result.blobs).toMatchObject({ referenced: 3, deleted: 1 });
		for (const kept of [active, archived, backup]) expect(await exists(kept.file)).toBe(true);
		expect(await exists(orphan.file)).toBe(false);
	});

	test("deletes no blob when a gzip archive fails after yielding valid references", async () => {
		const referenced = await writeBlob("partial-archive-reference");
		const orphan = await writeBlob("partial-archive-orphan");
		const archive = path.join(archiveDir(), "broken.jsonl.gz");
		const bytes = gzipSync(`${blobRef(referenced.hash)}\n${"{}\n".repeat(12 * 1024)}`);
		await Bun.write(archive, bytes.subarray(0, -4));

		const result = await blobGc();

		expect(result.blobs).toMatchObject({ wouldDelete: 0, deleted: 0 });
		expect(result.blobs?.errors).toEqual([expect.stringContaining(archive)]);

		for (const kept of [referenced.file, orphan.file]) expect(await exists(kept)).toBe(true);
		expect(await exists(gcLock())).toBe(false);
	});

	test("deletes no blob when a journal read fails after a complete record", async () => {
		const orphan = await writeBlob("read-error-orphan");
		const session = await writeSession("read-error");
		const error = Object.assign(new Error("journal read failed"), { code: "EIO" });
		spyFileStreams(new Map([[session, [new TextEncoder().encode("{}\n")]]]), error);

		const result = await blobGc();

		expect(result.blobs).toMatchObject({ wouldDelete: 0, deleted: 0 });
		expect(result.blobs?.errors).toEqual([expect.stringContaining("journal read failed")]);

		expect(await exists(orphan.file)).toBe(true);
		expect(await exists(gcLock())).toBe(false);
	});

	test("--apply loads gc config from each requested agent dir", async () => {
		const initializedAgentDir = path.join(root, "initialized-agent");
		const targetAgentDir = path.join(root, "target-agent");
		await writeConfig(initializedAgentDir, DISABLED_CONFIG);
		await Settings.init({ agentDir: initializedAgentDir });
		await writeSession("archive-me", "complete", { agentDir: targetAgentDir, ageDays: 10 });
		await writeConfig(targetAgentDir, ARCHIVE_CONFIG);

		const result = await gc({ agentDir: targetAgentDir, apply: true });

		expect(result.blobs).toBeUndefined();
		expect(result.wal).toBeUndefined();
		expect(result.archive?.archived).toBe(1);
		const archived = path.join(targetAgentDir, "archive", "sessions", "project", "archive-me.jsonl.gz");
		expect(await exists(archived)).toBe(true);
	});

	test.each([
		{ field: "archive age", invalid: { coldArchiveAfterDays: "nope" }, ageDays: 1, kept: { wouldArchive: 0 } },
		{
			field: "retention counts",
			invalid: { coldArchiveAfterDays: 0, retainNewestGlobal: "nope", retainNewestPerCwd: "nope" },
			ageDays: 90,
			kept: { keptNewestGlobal: 1 },
		},
	])("invalid configured $field falls back to schema defaults", async ({ invalid, ageDays, kept }) => {
		const session = await writeSession("kept", "complete", { ageDays });
		await writeConfig(root, { ...ARCHIVE_CONFIG, ...invalid });

		const result = await gc({ apply: true });

		expect(result.archive).toMatchObject({ ...kept, archived: 0 });
		expect(await exists(session)).toBe(true);
	});

	test("explicit selectors override disabled gc config", async () => {
		const { file } = await writeBlob("orphan");
		await writeConfig(root, DISABLED_CONFIG);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(1);
		expect(result.archive).toBeUndefined();
		expect(result.wal).toBeUndefined();
		expect(await exists(file)).toBe(false);
	});

	test("dry-run merges project gc settings like apply without initializing settings storage", async () => {
		const projectRoot = path.join(root, "project-root");
		await fs.mkdir(projectRoot, { recursive: true });
		setProjectDir(projectRoot);
		await writeSession("archive-me", "complete", { ageDays: 10 });
		await writeConfig(root, {
			...DISABLED_CONFIG,
			coldArchiveAfterDays: 30,
			retainNewestGlobal: 1,
			retainNewestPerCwd: 1,
		});
		await writeConfig(path.join(projectRoot, ".omp"), {
			archive: true,
			coldArchiveAfterDays: 7,
			retainNewestGlobal: 0,
			retainNewestPerCwd: 0,
		});

		const dryRun = await gc();

		expect(dryRun.blobs).toBeUndefined();
		expect(dryRun.archive).toMatchObject({ wouldArchive: 1, archived: 0 });
		expect(dryRun.wal).toBeUndefined();
		expect(await exists(path.join(root, "agent.db"))).toBe(false);
		expect(await exists(path.join(root, "settings.json.bak"))).toBe(false);

		const applied = await gc({ apply: true });

		expect(applied.archive?.archived).toBe(1);
	});
});

describe("runGcCommand history checkpoint", () => {
	test("dry-run reports the WAL checkpoint without truncating it; --apply checkpoints it", async () => {
		const dbPath = getHistoryDbPath(root);
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("PRAGMA journal_mode=WAL");
		db.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT)");
		db.run("INSERT INTO history (prompt) VALUES ('hello')");
		const walPath = `${dbPath}-wal`;
		const walBytes = (await fs.stat(walPath)).size;

		const dryRun = await gc({ wal: true });
		const afterDryRunBytes = (await fs.stat(walPath)).size;
		db.close();

		expect(dryRun.wal).toMatchObject({ wouldCheckpoint: true, checkpointed: false });
		expect(dryRun.wal?.walBytes).toBeGreaterThan(0);
		expect(afterDryRunBytes).toBe(walBytes);

		const applied = await gc({ wal: true, apply: true });

		expect(applied.wal).toMatchObject({ checkpointed: true, walBytes: 0 });
		// gc holds the last connection, so closing it after the TRUNCATE checkpoint deletes the WAL.
		// Bun on macOS uses Apple's system SQLite, which persists the (truncated) WAL file instead.
		if (process.platform === "darwin") expect((await fs.stat(walPath)).size).toBe(0);
		else expect(await exists(walPath)).toBe(false);
	});

	test("--apply propagates WAL checkpoint failures and releases the gc lock", async () => {
		await fs.mkdir(getHistoryDbPath(root), { recursive: true });

		await expect(gc({ wal: true, apply: true })).rejects.toThrow("unable to open database file");

		expect(await exists(gcLock())).toBe(false);
	});

	test("--apply reports busy WAL checkpoints and releases the gc lock", async () => {
		const dbPath = getHistoryDbPath(root);
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		const writer = new Database(dbPath);
		const reader = new Database(dbPath);
		try {
			writer.run("PRAGMA journal_mode=WAL");
			writer.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT)");
			writer.run("INSERT INTO history (prompt) VALUES ('before-reader')");
			reader.run("PRAGMA journal_mode=WAL");
			reader.run("BEGIN");
			reader.query("SELECT * FROM history").all();
			writer.run("INSERT INTO history (prompt) VALUES ('after-reader')");

			await expect(
				runGcCommand({ flags: { agentDir: root, wal: true, apply: true }, walBusyTimeoutMs: 50 }),
			).rejects.toThrow(`WAL checkpoint failed for ${dbPath}: busy=1`);

			expect(await exists(gcLock())).toBe(false);
		} finally {
			try {
				reader.run("COMMIT");
			} catch {}
			reader.close();
			writer.close();
		}
	});
});

describe("runGcCommand session staging sweep", () => {
	test("removes rewrite temps abandoned by killed writers, keeping in-flight and unrelated ones", async () => {
		const live = await writeSession("live", "pending");
		const abandoned = sessionStagingPath(live);
		const inFlight = sessionStagingPath(live);
		// Subagent transcripts nest inside the parent's artifacts directory.
		const nestedAbandoned = sessionStagingPath(path.join(live.slice(0, -".jsonl".length), "0-sub.jsonl"));
		// An extensionless `--session` transcript outside the sessions tree, known only to the registry.
		const externalDir = path.join(root, "external-sessions");
		const externalFile = path.join(externalDir, "work");
		await Bun.write(externalFile, "{}\n");
		await Bun.write(path.join(getCustomSessionFilesDir(root), "session-1"), externalFile);
		const externalAbandoned = sessionStagingPath(externalFile);
		const unrelated = path.join(externalDir, ".notes.0123456789abcdef.tmp");
		for (const file of [abandoned, nestedAbandoned, externalAbandoned, unrelated]) {
			await Bun.write(file, "partial");
			await agePath(file);
		}
		await Bun.write(inFlight, "partial");

		const dryRun = await gc({ archive: true });
		expect(dryRun.archive).toMatchObject({ wouldDeleteTemps: 3, deletedTemps: 0, tempBytes: 21 });
		expect(await exists(abandoned)).toBe(true);

		const applied = await gc({ archive: true, apply: true });
		expect(applied.archive).toMatchObject({ wouldDeleteTemps: 3, deletedTemps: 3, errors: [] });
		for (const removed of [abandoned, nestedAbandoned, externalAbandoned]) expect(await exists(removed)).toBe(false);
		for (const kept of [live, inFlight, externalFile, unrelated]) expect(await exists(kept)).toBe(true);
	});

	test("sweeps the first-save temp of a missing registered session before its stale marker is pruned", async () => {
		const target = path.join(root, "external-sessions", "first-save");
		const marker = path.join(getCustomSessionFilesDir(root), "first-save");
		await Bun.write(marker, target);
		await agePath(marker, 2);
		const abandoned = sessionStagingPath(target);
		await Bun.write(abandoned, "partial");
		await agePath(abandoned);

		const result = await gc({ archive: true, stale: true, apply: true });

		expect(result.archive).toMatchObject({ wouldDeleteTemps: 1, deletedTemps: 1, errors: [] });
		expect(result.stale?.danglingMarkers).toBe(1);
		for (const removed of [marker, abandoned, target]) expect(await exists(removed)).toBe(false);
	});
});

describe("runGcCommand cold-session archive", () => {
	test("archives old completed sessions while honoring keep-count and active-status skips", async () => {
		const archiveMe = await writeSession("archive-me", "complete", { ageDays: 90 });
		// 60d keeps keep-recent cold-eligible (>30d cutoff) yet unambiguously newer than
		// archive-me's 90d, so retainNewestGlobal:1 deterministically protects it regardless
		// of readdir order when two sessions would otherwise share an mtime millisecond.
		const keepRecent = await writeSession("keep-recent", "complete", { ageDays: 60 });
		const pending = await writeSession("pending", "pending", { ageDays: 90 });
		const interrupted = await writeSession("interrupted", "interrupted", { ageDays: 90 });
		// A completed parent stays while a nested session under its artifacts is live.
		const parent = await writeSession("parent", "complete", { ageDays: 90 });
		const nested = path.join(parent.slice(0, -".jsonl".length), "Tan-nested.jsonl");
		await writeJsonl(nested, [header("Tan-nested"), userMsg("waiting")], 90);
		await Bun.write(path.join(archiveMe.slice(0, -".jsonl".length), "0.bash.log"), "artifact");
		const original = await Bun.file(archiveMe).bytes();

		const result = await archiveGc({ retainNewestGlobal: 1 });
		const archived = path.join(archiveDir(), "archive-me.jsonl.gz");

		expect(result.archive).toMatchObject({ archived: 1, skippedActive: 3 });
		expect(await exists(archiveMe)).toBe(false);
		expect(new Uint8Array(gunzipSync(await Bun.file(archived).bytes()))).toEqual(original);
		expect(await exists(path.join(archiveDir(), "archive-me", "0.bash.log"))).toBe(true);
		for (const kept of [keepRecent, pending, interrupted, parent, nested]) expect(await exists(kept)).toBe(true);
		expect(await exists(path.join(archiveDir(), "parent.jsonl.gz"))).toBe(false);
	});

	test("keeps a session tree in place while its own or a nested session's lease is held", async () => {
		const free = await writeSession("free", "complete", { ageDays: 90 });
		const owned = await writeSession("owned", "complete", { ageDays: 90 });
		const parent = await writeSession("parent", "complete", { ageDays: 90 });
		const child = await writeJsonl(
			path.join(parent.slice(0, -".jsonl".length), "child.jsonl"),
			[header("child"), { type: "message", message: STATUS_TAIL.complete }],
			90,
		);

		const [dryRun, applied] = await withLease("owned", owned, () =>
			withLease("child", child, async () => [await archiveGc({ apply: false }), await archiveGc()]),
		);

		expect(dryRun.archive).toMatchObject({ wouldArchive: 1, skippedActive: 2 });
		expect(applied.archive).toMatchObject({ archived: 1, skippedActive: 2, errors: [] });
		expect(await exists(free)).toBe(false);
		for (const kept of [owned, parent, child]) expect(await exists(kept)).toBe(true);
		expect((await fs.readdir(archiveDir())).sort()).toEqual(["free.jsonl.gz"]);
	});

	test("keeps the source journal when compression encounters a read error", async () => {
		const session = await writeSession("compression-error", "complete", { ageDays: 90 });
		const original = await Bun.file(session).bytes();
		const half = original.subarray(0, original.length / 2);
		spyFileStreams(new Map([[session, [half]]]), new Error("compression read failed"));

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: compression read failed`] });
		expect(await Bun.file(session).bytes()).toEqual(original);
		expect(await fs.readdir(archiveDir())).toEqual([]);
		expect(await exists(gcLock())).toBe(false);
	});

	/** An old session with one retained artifact; returns the journal and artifacts dir paths. */
	async function writeSessionWithArtifact(id: string, journal?: Uint8Array) {
		const session = journal
			? path.join(sessionsDir(), `${id}.jsonl`)
			: await writeSession(id, "complete", { blobRef: "界".repeat(12 * 1024) });
		if (journal) await Bun.write(session, journal);
		await agePath(session, 90);
		const artifacts = session.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0.bash.log"), "retained artifact");
		return { session, artifacts, archive: path.join(archiveDir(), `${id}.jsonl.gz`) };
	}

	test("restores byte-identical journal bytes when moving artifacts fails after compression", async () => {
		const message = { role: "assistant", content: [{ type: "text", text: "界".repeat(8 * 1024) }] };
		const original = new TextEncoder().encode(
			`${JSON.stringify(header("rollback"))}\r\n${JSON.stringify({ type: "message", message })}`,
		);
		const { session, artifacts } = await writeSessionWithArtifact("rollback", original);
		beforeRename(source => {
			if (source === artifacts) throw new Error("artifact move failed");
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: artifact move failed`] });
		expect(await Bun.file(session).bytes()).toEqual(original);
		expect(await Bun.file(path.join(artifacts, "0.bash.log")).text()).toBe("retained artifact");
		expect(await fs.readdir(archiveDir())).toEqual([]);
		expect((await fs.readdir(sessionsDir())).sort()).toEqual(["rollback", "rollback.jsonl"]);
	});

	test("does not publish a partial restored journal when rollback gzip validation fails", async () => {
		const { session, artifacts, archive } = await writeSessionWithArtifact("rollback-corrupt");
		beforeRename(async source => {
			if (source !== artifacts) return;
			await Bun.write(archive, (await Bun.file(archive).bytes()).subarray(0, -4));
			throw new Error("artifact move failed");
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: artifact move failed`] });
		expect(await exists(session)).toBe(false);
		expect(await exists(archive)).toBe(true);
		expect(await Bun.file(path.join(artifacts, "0.bash.log")).text()).toBe("retained artifact");
		expect(await fs.readdir(sessionsDir())).toEqual(["rollback-corrupt"]);
	});

	test("does not publish a partial restored journal when the rollback destination fails", async () => {
		const { session, artifacts, archive } = await writeSessionWithArtifact("rollback-write");
		const original = await Bun.file(session).bytes();
		beforeRename((source, destination) => {
			if (source === artifacts || destination === session) throw new Error("rename failed");
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: rename failed`] });
		expect(await exists(session)).toBe(false);
		expect(new Uint8Array(gunzipSync(await Bun.file(archive).bytes()))).toEqual(original);
		expect(await fs.readdir(sessionsDir())).toEqual(["rollback-write"]);
	});

	test.each([
		{
			table: "history",
			statements: [
				HISTORY_TABLE,
				"CREATE VIRTUAL TABLE history_fts USING fts5(prompt, content='history', content_rowid='id')",
				"INSERT INTO history (prompt, session_id) VALUES ('old prompt', 'archive-me'), ('new prompt', 'keep-me')",
				"INSERT INTO history_fts(history_fts) VALUES('rebuild')",
			],
			queries: [
				"SELECT session_id FROM history ORDER BY id",
				"SELECT h.session_id FROM history_fts f JOIN history h ON h.id = f.rowid ORDER BY h.id",
			],
			counts: { historyRowsDeleted: 1, ftsRebuilt: true },
		},
		// Recaps and titles are cleaned even when history.db has no prompt history.
		...["session_recaps", "session_titles"].map(table => ({
			table,
			statements: [
				`CREATE TABLE ${table} (session_id TEXT)`,
				`INSERT INTO ${table} VALUES ('archive-me'), ('keep-me')`,
			],
			queries: [`SELECT session_id FROM ${table}`],
			counts: {},
		})),
		{
			table: "legacy history without a session_id column",
			statements: [
				"CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL)",
				"INSERT INTO history (prompt) VALUES ('old prompt')",
			],
			queries: [],
			counts: { historyRowsDeleted: 0 },
		},
	])("archives sessions and cleans their rows from $table", async ({ statements, queries, counts }) => {
		await writeSession("archive-me", "complete", { ageDays: 90 });
		await execDb(getHistoryDbPath(root), ...statements);

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ ...counts, archived: 1, errors: [] });
		for (const query of queries) expect(history(query)).toEqual([{ session_id: "keep-me" }]);
	});

	test("removes archived main and nested session rows from stats, past a corrupt archive, never by basename alone", async () => {
		const session = await writeSession("actual-session-id", "complete", { ageDays: 90, filename: "custom-name" });
		const nestedSession = path.join(session.slice(0, -".jsonl".length), "nested.jsonl");
		const keepSession = path.join(sessionsDir(), "keep.jsonl");
		// Shares the archived journal's basename, but no archived session claims it.
		const unrelated = path.join(root, "unrelated", path.basename(session));
		const corruptArchive = path.join(archiveDir("older"), "corrupt.jsonl.gz");
		await Bun.write(corruptArchive, "not gzip");
		const rows = [session, nestedSession, keepSession, unrelated];
		seedStats(Object.fromEntries(STATS_TABLES.map(table => [table, rows])));
		const remaining = () =>
			Object.fromEntries(STATS_TABLES.map(table => [table, stats(`SELECT session_file FROM ${table}`).length]));

		const dryRun = await archiveGc({ apply: false });

		expect(dryRun.archive?.statsRowsDeleted).toBe(0);
		expect(remaining()).toEqual(Object.fromEntries(STATS_TABLES.map(table => [table, rows.length])));

		const result = await archiveGc();

		expect(result.archive?.statsRowsDeleted).toBe(8);
		expect(hasErrorStartingWith(result, `stats cleanup scan ${corruptArchive}: `)).toBe(true);
		for (const table of STATS_TABLES) {
			expect(stats(`SELECT session_file FROM ${table}`)).toEqual([
				{ session_file: keepSession },
				{ session_file: unrelated },
			]);
		}
	});

	test("transfers shared stats among retained branches while pruning archived lineage members", async () => {
		const parent = path.join(sessionsDir(), "20260626_parent-session.jsonl");
		const child = path.join(sessionsDir(), "20260726_child-session.jsonl");
		const sibling = path.join(sessionsDir(), "20260725_sibling-session.jsonl");
		const timestamp = "2026-06-26T12:00:00.000Z";
		const ms = Date.parse(timestamp);
		const toolUse = (id: string) => ({
			role: "assistant",
			model: "test-model",
			provider: "test-provider",
			content: [{ type: "toolCall", id, name: "read" }],
		});
		const entry = (id: string, parentId: string | null, message: Record<string, unknown>) =>
			msgEntry(id, parentId, message, timestamp);
		const sharedUser = entry("shared-user", null, { role: "user", content: "shared" });
		const sharedAssistant = entry("shared-assistant", "shared-user", toolUse("shared-tool"));
		const collisionUser = entry("collision-user", "parent-only-assistant", { role: "user", content: "archived" });
		const collisionAssistant = entry("collision-assistant", "collision-user", toolUse("collision-tool"));
		const terminal = entry("terminal-assistant", null, { role: "assistant", content: [] });
		await writeJsonl(
			parent,
			[
				header("parent-session", { timestamp }),
				sharedUser,
				sharedAssistant,
				entry("parent-only-user", "shared-assistant", { role: "user", content: "abandoned branch" }),
				entry("parent-only-assistant", "parent-only-user", { role: "assistant", content: [] }),
				collisionUser,
				collisionAssistant,
				terminal,
			],
			90,
		);
		// The child reuses the archived collision ids for different entries.
		const collisionTimestamp = "2026-06-27T12:00:00.000Z";
		await writeJsonl(child, [
			header("child-session", { timestamp, parentSession: parent }),
			sharedUser,
			sharedAssistant,
			{ ...collisionUser, timestamp: collisionTimestamp, message: { role: "user", content: "different retained" } },
			{ ...collisionAssistant, timestamp: collisionTimestamp },
			terminal,
		]);
		const siblingRecords = [header("sibling-session", { timestamp, parentSession: parent }), sharedUser];
		await writeJsonl(sibling, [...siblingRecords, sharedAssistant, terminal], 1);
		const [childStat, siblingStat] = await Promise.all([fs.stat(child), fs.stat(sibling)]);
		const offset = (file: string, stat: { size: number; mtimeMs: number }) => [file, stat.size, stat.mtimeMs];
		seedStats({
			messages: ["shared-assistant", "parent-only-assistant", "collision-assistant"].map(id => [parent, id, ms]),
			user_messages: ["shared-user", "parent-only-user", "collision-user"].map(id => [parent, id, ms]),
			tool_calls: [
				[parent, "shared-assistant", ms, "shared-tool"],
				[parent, "parent-only-assistant", ms, "parent-only-tool"],
				[parent, "collision-assistant", ms, "collision-tool"],
			],
			file_offsets: [[parent, 444, 1], offset(child, childStat), offset(sibling, siblingStat)],
		});
		const snapshot = () => ({
			messages: stats("SELECT session_file, entry_id FROM messages"),
			user_messages: stats("SELECT session_file, entry_id FROM user_messages"),
			tool_calls: stats("SELECT session_file, entry_id, tool_call_id FROM tool_calls"),
			file_offsets: stats("SELECT * FROM file_offsets ORDER BY session_file"),
		});
		const ownedBy = (file: string, ...offsets: Array<[string, { size: number; mtimeMs: number }]>) => ({
			messages: [{ session_file: file, entry_id: "shared-assistant" }],
			user_messages: [{ session_file: file, entry_id: "shared-user" }],
			tool_calls: [{ session_file: file, entry_id: "shared-assistant", tool_call_id: "shared-tool" }],
			file_offsets: offsets.map(([session_file, stat]) => ({
				session_file,
				offset: stat.size,
				last_modified: stat.mtimeMs,
			})),
		});

		const first = await archiveGc();

		expect(first.archive).toMatchObject({ archived: 1, statsRowsDeleted: 7, errors: [] });
		expect(snapshot()).toEqual(ownedBy(child, [sibling, siblingStat], [child, childStat]));

		await agePath(child, 90);
		const second = await archiveGc();

		expect(second.archive).toMatchObject({ archived: 1, statsRowsDeleted: 1, errors: [] });
		expect(snapshot()).toEqual(ownedBy(sibling, [sibling, siblingStat]));
	});

	test("scopes incompatible retained-entry deletion decisions to each cleanup plan", async () => {
		const parent = path.join(sessionsDir(), "20260626_partial-parent.jsonl");
		const child = path.join(sessionsDir(), "20260726_partial-child.jsonl");
		const timestamp = "2026-06-26T12:00:00.000Z";
		const shared = msgEntry("shared-assistant", null, { role: "assistant", content: [] }, timestamp);
		await writeJsonl(parent, [header("partial-parent", { timestamp }), shared], 90);
		await writeJsonl(child, [header("partial-child", { timestamp, parentSession: parent }), shared]);
		const unrelated = await writeSession("partial-unrelated", "complete", {
			ageDays: 90,
			filename: "20260625_partial-unrelated",
		});
		seedStats({
			messages: [[parent, "shared-assistant", Date.parse(timestamp)]],
			user_messages: [parent, unrelated],
			file_offsets: [[parent, 10, 1]],
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 2, statsRowsDeleted: 2, errors: [] });
		expect(stats("SELECT session_file, entry_id FROM messages")).toEqual([
			{ session_file: child, entry_id: "shared-assistant" },
		]);
		expect(stats("SELECT session_file FROM user_messages")).toEqual([{ session_file: parent }]);
		expect(stats("SELECT session_file FROM file_offsets")).toEqual([]);
	});

	test("prunes stats still owned by a session's paths from before it moved", async () => {
		const original = path.join(sessionsDir("before-move"), "20260626_moved-session.jsonl");
		const moved = await writeSession("moved-session", "complete", {
			project: "after-move",
			filename: "20260626_moved-session",
			ageDays: 90,
		});
		const historicalNested = path.join(original.slice(0, -".jsonl".length), "nested.jsonl");
		seedStats({
			...Object.fromEntries(STATS_TABLES.map(table => [table, [original, historicalNested]])),
			file_offsets: [original, historicalNested, moved],
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 1, statsRowsDeleted: 9, errors: [] });
		for (const table of STATS_TABLES) expect(stats(`SELECT session_file FROM ${table}`)).toEqual([]);
	});

	test("uses persisted move history to prune custom names without claiming identity collisions", async () => {
		const timestamp = "2026-06-26T12:00:00.000Z";
		const ms = Date.parse(timestamp);
		const original = path.join(sessionsDir("before-move"), "custom-name.jsonl");
		const moved = path.join(sessionsDir("after-move"), "custom-name.jsonl");
		const entry = msgEntry("custom-entry", null, { role: "assistant", content: [] }, timestamp);
		const sessionHeader = header("custom-session-id", { timestamp, previousSessionFiles: [original] });
		await writeJsonl(moved, [sessionHeader, entry], 90);
		const historicalNested = path.join(original.slice(0, -".jsonl".length), "nested.jsonl");
		const unrelated = path.join(sessionsDir("unrelated"), "custom-name.jsonl");
		seedStats({
			messages: [
				[original, entry.id, ms],
				[historicalNested, "nested-entry", ms],
				[unrelated, entry.id, ms],
			],
			file_offsets: [
				[original, 1, 1],
				[moved, 2, 2],
			],
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 1, statsRowsDeleted: 4, errors: [] });
		expect(stats("SELECT session_file, entry_id FROM messages")).toEqual([
			{ session_file: unrelated, entry_id: entry.id },
		]);
		expect(stats("SELECT session_file FROM file_offsets")).toEqual([]);
	});

	test("preserves a historical path claimed by multiple archived sessions", async () => {
		const previousSessionFile = path.join(sessionsDir("before-move"), "custom-name.jsonl");
		for (const [project, id] of [
			["archive-one", "session-one"],
			["archive-two", "session-two"],
		]) {
			await writeJsonl(
				path.join(sessionsDir(project), "custom-name.jsonl"),
				[
					header(id, { previousSessionFiles: [previousSessionFile] }),
					{ type: "message", message: STATUS_TAIL.complete },
				],
				90,
			);
		}
		seedStats({ messages: [previousSessionFile] });

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 2, statsRowsDeleted: 0, errors: [] });
		expect(stats("SELECT session_file FROM messages")).toEqual([{ session_file: previousSessionFile }]);
	});

	test("preserves shared stats through a late-corrupt intermediate archive", async () => {
		const ancestorPath = path.join(sessionsDir(), "20260625_ancestor.jsonl");
		const intermediatePath = path.join(sessionsDir(), "20260626_intermediate.jsonl");
		const retainedPath = path.join(sessionsDir(), "20260726_retained.jsonl");
		const corruptArchive = path.join(archiveDir(), `${path.basename(intermediatePath)}.gz`);
		const timestamp = "2026-06-25T12:00:00.000Z";
		const shared = msgEntry(
			"shared-assistant",
			null,
			{ role: "assistant", content: [{ type: "text", text: "界".repeat(8 * 1024) }] },
			timestamp,
		);
		const ancestorJournal = jsonl([header("ancestor", { timestamp }), shared]);
		await Bun.write(path.join(archiveDir(), `${path.basename(ancestorPath)}.gz`), gzipSync(ancestorJournal));
		const intermediateJournal = jsonl([header("intermediate", { timestamp, parentSession: ancestorPath }), shared]);
		await Bun.write(corruptArchive, gzipSync(intermediateJournal).subarray(0, -4));
		await writeJsonl(retainedPath, [header("retained", { timestamp, parentSession: intermediatePath }), shared]);
		const retainedStat = await fs.stat(retainedPath);
		const retainedOffset = {
			session_file: retainedPath,
			offset: retainedStat.size,
			last_modified: retainedStat.mtimeMs,
		};
		seedStats({
			messages: [[ancestorPath, shared.id, Date.parse(timestamp)]],
			file_offsets: [
				[ancestorPath, 1, 1],
				[retainedPath, retainedStat.size, retainedStat.mtimeMs],
			],
		});

		const first = await archiveGc();

		expect(first.archive).toMatchObject({ archived: 0, statsRowsDeleted: 0 });
		expect(hasErrorStartingWith(first, `stats cleanup scan ${corruptArchive}: `)).toBe(true);
		expect(stats("SELECT session_file, entry_id FROM messages")).toEqual([
			{ session_file: ancestorPath, entry_id: shared.id },
		]);
		expect(stats("SELECT * FROM file_offsets ORDER BY session_file")).toEqual([
			{ session_file: ancestorPath, offset: 1, last_modified: 1 },
			retainedOffset,
		]);

		await Bun.write(corruptArchive, gzipSync(intermediateJournal));
		const second = await archiveGc();

		expect(second.archive).toMatchObject({ archived: 0, statsRowsDeleted: 1, errors: [] });
		expect(stats("SELECT session_file, entry_id FROM messages")).toEqual([
			{ session_file: retainedPath, entry_id: shared.id },
		]);
		expect(stats("SELECT * FROM file_offsets")).toEqual([retainedOffset]);
	});

	test("transfers shared tool calls with empty ids before pruning archived ownership", async () => {
		const parentPath = path.join(sessionsDir(), "20260625_parent.jsonl");
		const childPath = path.join(sessionsDir(), "20260726_child.jsonl");
		const timestamp = "2026-06-25T12:00:00.000Z";
		const assistant = msgEntry(
			"assistant",
			null,
			{ role: "assistant", content: [{ type: "toolCall", id: "", name: "read" }] },
			timestamp,
		);
		const parentJournal = jsonl([header("parent", { timestamp }), assistant]);
		await Bun.write(path.join(archiveDir(), `${path.basename(parentPath)}.gz`), gzipSync(parentJournal));
		await writeJsonl(childPath, [header("child", { timestamp, parentSession: parentPath }), assistant]);
		const childStat = await fs.stat(childPath);
		seedStats({
			tool_calls: [[parentPath, assistant.id, Date.parse(timestamp), ""]],
			file_offsets: [
				[parentPath, 1, 1],
				[childPath, childStat.size, childStat.mtimeMs],
			],
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 0, statsRowsDeleted: 1, errors: [] });
		expect(stats("SELECT session_file, entry_id, tool_call_id FROM tool_calls")).toEqual([
			{ session_file: childPath, entry_id: assistant.id, tool_call_id: "" },
		]);
		expect(stats("SELECT * FROM file_offsets")).toEqual([
			{ session_file: childPath, offset: childStat.size, last_modified: childStat.mtimeMs },
		]);
	});

	test("prunes unbranched tool_approvals rows and transfers retained fork approvals on archive", async () => {
		const unbranched = path.join(sessionsDir(), "unbranched.jsonl");
		const parent = path.join(sessionsDir(), "parent.jsonl");
		const child = path.join(sessionsDir(), "child.jsonl");
		const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
		const recent = new Date().toISOString();
		const reply = (id: string, timestamp: string) =>
			msgEntry(id, null, { role: "assistant", content: [] }, timestamp);
		const approval = (id: string, toolCallId: string) => ({
			type: "custom",
			id,
			timestamp: old,
			customType: "tool_approval_requested",
			data: { toolCallId, toolName: "bash", approvalMode: "write" },
		});
		const sharedApproval = approval("p1", "call_shared");
		await writeJsonl(
			unbranched,
			[header("unbranched", { timestamp: old }), reply("um1", old), approval("u1", "call_unbranched")],
			40,
		);
		await writeJsonl(
			parent,
			[header("parent", { timestamp: old }), reply("pm1", old), sharedApproval, approval("p2", "call_parent_only")],
			40,
		);
		await writeJsonl(child, [
			header("child", { timestamp: recent, parentSession: parent }),
			reply("cm1", recent),
			sharedApproval,
		]);
		const childStat = await fs.stat(child);
		seedStats({
			tool_approvals: [
				[unbranched, "call_unbranched"],
				[parent, "call_shared"],
				[parent, "call_parent_only"],
			],
			file_offsets: [
				[unbranched, 1, 1],
				[parent, 1, 1],
				[child, childStat.size, childStat.mtimeMs],
			],
		});

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ errors: [], archived: 2 });
		expect(stats("SELECT session_file, tool_call_id FROM tool_approvals")).toEqual([
			{ session_file: child, tool_call_id: "call_shared" },
		]);
	});

	test("skips decompressible historical archives without a valid session header", async () => {
		const archive = path.join(archiveDir("older"), "headerless-session.jsonl.gz");
		await Bun.write(archive, gzipSync(jsonl([{ type: "message", message: STATUS_TAIL.complete }])));
		const historicalStatsPath = path.join(root, "unrelated", "headerless-session.jsonl");
		seedStats({ messages: [historicalStatsPath] });
		await seedHistory("headerless-session");

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ statsRowsDeleted: 0, historyRowsDeleted: 0 });
		expect(result.archive?.errors).toContain(
			`stats cleanup scan ${archive}: archive is missing a valid session header`,
		);
		expect(stats("SELECT session_file FROM messages")).toEqual([{ session_file: historicalStatsPath }]);
		expect(history("SELECT session_id FROM history")).toEqual([{ session_id: "headerless-session" }]);
	});

	test("prunes history past an archived gzip that fails late, keeping its rows until repaired", async () => {
		const archive = path.join(archiveDir(), "late-corrupt.jsonl.gz");
		const journal = [
			JSON.stringify({ type: "title", v: 1, title: "Archived title" }),
			JSON.stringify({ type: "session", version: 3, id: "late-corrupt", timestamp: TS }),
			"{}\n".repeat(12 * 1024),
		].join("\r\n");
		const compressed = gzipSync(journal);
		await Bun.write(archive, compressed.subarray(0, -4));
		// Scanned after the corrupt archive.
		await Bun.write(path.join(archiveDir(), "valid.jsonl.gz"), gzipSync(jsonl([header("valid")])));
		await seedHistory("late-corrupt", "valid");

		const first = await gc({ archive: true, apply: true });

		expect(first.archive?.historyRowsDeleted).toBe(1);
		expect(hasErrorStartingWith(first, `history cleanup scan ${archive}: `)).toBe(true);
		expect(history("SELECT session_id FROM history")).toEqual([{ session_id: "late-corrupt" }]);

		await Bun.write(archive, compressed);
		const second = await gc({ archive: true, apply: true });

		expect(second.archive).toMatchObject({ archived: 0, historyRowsDeleted: 1, errors: [] });
		expect(history("SELECT session_id FROM history")).toEqual([]);
	});

	test("recognizes legacy padded archive headers when cleaning history", async () => {
		const title = JSON.stringify({ type: "title", v: 1, title: "Padded" });
		const sessionHeader = JSON.stringify({ type: "session", version: 3, id: "padded", timestamp: TS });
		await Bun.write(
			path.join(archiveDir(), "padded.jsonl.gz"),
			gzipSync(`${title}\u00a0\r\n${sessionHeader}\ufeff\n`),
		);
		await seedHistory("padded");

		const result = await gc({ archive: true, apply: true });

		expect(result.archive).toMatchObject({ errors: [], historyRowsDeleted: 1 });
		expect(history("SELECT session_id FROM history")).toEqual([]);
	});

	test("waits for the shared stats lock before archive reconciliation", async () => {
		const session = await writeSession("archive-me", "complete", { ageDays: 90 });
		seedStats({ messages: [session] });
		const sessionMoved = (async () => {
			for await (const event of fs.watch(path.dirname(session))) {
				if (event.filename === path.basename(session)) return true;
			}
			return false;
		})();

		let gcPromise: Promise<GcResult> | undefined;
		let archivedWhileLocked = false;
		let rowsWhileLocked: unknown[] = [];
		await withStatsSyncLock(statsDbPath(), async () => {
			gcPromise = archiveGc();
			archivedWhileLocked = await sessionMoved;
			rowsWhileLocked = stats("SELECT session_file FROM messages");
		});
		if (!gcPromise) throw new Error("GC did not start");
		const result = await gcPromise;

		expect(archivedWhileLocked).toBe(true);
		expect(rowsWhileLocked).toEqual([{ session_file: session }]);
		expect(result.archive?.statsRowsDeleted).toBe(1);
		expect(stats("SELECT session_file FROM messages")).toEqual([]);
	});

	interface CleanupRetryCase {
		kind: string;
		dbPath(): string;
		seed(session: string): unknown;
		rows(): unknown[];
		deleted: "statsRowsDeleted" | "historyRowsDeleted";
	}

	test.each<CleanupRetryCase>([
		{
			kind: "stats",
			dbPath: statsDbPath,
			seed: session => seedStats({ messages: [session] }),
			rows: () => stats("SELECT session_file FROM messages"),
			deleted: "statsRowsDeleted",
		},
		{
			kind: "history",
			dbPath: () => getHistoryDbPath(root),
			seed: () => seedHistory("archive-me"),
			rows: () => history("SELECT session_id FROM history"),
			deleted: "historyRowsDeleted",
		},
	])("reports $kind cleanup failures and retries rows for already archived sessions", async testCase => {
		const session = await writeSession("archive-me", "complete", { ageDays: 90, filename: "20260626_archive-me" });
		await Bun.write(testCase.dbPath(), "not sqlite");

		const first = await archiveGc();

		expect(first.archive?.archived).toBe(1);
		expect(hasErrorStartingWith(first, `${testCase.kind} cleanup: `)).toBe(true);
		expect(await exists(path.join(archiveDir(), "20260626_archive-me.jsonl.gz"))).toBe(true);

		await fs.rm(testCase.dbPath(), { force: true });
		await testCase.seed(session);
		const second = await archiveGc();

		expect(second.archive).toMatchObject({ archived: 0, [testCase.deleted]: 1, errors: [] });
		expect(testCase.rows()).toEqual([]);
	});

	test("CLI returns nonzero status when apply records GC errors", async () => {
		await writeSession("archive-me", "complete", { ageDays: 90 });
		await Bun.write(getHistoryDbPath(root), "not sqlite");

		const archiveFlags = "--archive --cold-archive-after-days 30 --retain-newest-global 0 --retain-newest-per-cwd 0";
		await runCli(["gc", "--agent-dir", root, ...archiveFlags.split(" "), "--apply"]);

		const stderr = stderrWrites.join("");
		expect(process.exitCode).toBe(1);
		expect(stderr).toContain("GC completed with 1 error:");
		expect(stderr).toContain("archive: history cleanup:");
	});

	test("does not archive fresh completed sessions that may still be live", async () => {
		const session = await writeSession("fresh-complete");

		const result = await archiveGc({ coldArchiveAfterDays: 0 });

		expect(result.archive).toMatchObject({ archived: 0, skippedActive: 1 });
		expect(await exists(session)).toBe(true);
	});

	test("dry-run does not recover orphaned session backups", async () => {
		const backup = await writeJsonl(path.join(sessionsDir(), "lost.jsonl.1234567890.bak"), [header("lost")]);

		const result = await gc({ archive: true });

		expect(result.archive?.scanned).toBe(0);
		expect(await exists(backup)).toBe(true);
		expect(await exists(path.join(sessionsDir(), "lost.jsonl"))).toBe(false);
	});
});

describe("runGcCommand lock handling", () => {
	test.each([
		{ state: "an active gc lock", takeover: false },
		{ state: "a stale gc lock while its takeover is already in progress", takeover: true },
	])("refuses $state", async ({ takeover }) => {
		const live = `${process.pid}\n${new Date().toISOString()}\n`;
		const breakerPath = `${gcLock()}.break`;
		await Bun.write(gcLock(), takeover ? "999999999\n2026-01-01T00:00:00.000Z\n" : live);
		if (takeover) await Bun.write(breakerPath, live);

		await expect(gc({ blobs: true })).rejects.toThrow(`GC already running: ${gcLock()}`);
		expect(await exists(gcLock())).toBe(true);
		expect(await exists(breakerPath)).toBe(takeover);
	});

	test("breaks stale gc locks before running", async () => {
		await Bun.write(gcLock(), "999999999\n2026-01-01T00:00:00.000Z\n");
		await writeBlob("orphan");

		const result = await gc({ blobs: true });

		expect(result.blobs?.wouldDelete).toBe(1);
		expect(await exists(gcLock())).toBe(false);
	});
});

describe("runGcCommand stale state", () => {
	const staleFlags = { stale: true, staleRetainNewest: 20, staleRetainDays: 30 };

	async function writeAged(dir: string, name: string, content: string, ageDays?: number): Promise<string> {
		const file = path.join(dir, name);
		await Bun.write(file, content);
		if (ageDays !== undefined) await agePath(file, ageDays);
		return file;
	}

	test("prunes dangling session markers and gone-session breadcrumbs only with --apply, keeping live and fresh-lazy ones", async () => {
		const projectDir = path.join(root, "project");
		const liveSession = path.join(projectDir, "live.jsonl");
		await Bun.write(liveSession, "{}\n");
		const markers = getCustomSessionFilesDir(root);
		const crumbs = getTerminalSessionsDir(root);
		const danglingMarker = await writeAged(markers, "dangling", path.join(projectDir, "deleted.jsonl"), 2);
		const liveMarker = await writeAged(markers, "live", liveSession, 2);
		// A lazy session records its marker before the transcript exists.
		const lazyMarker = await writeAged(markers, "lazy", path.join(projectDir, "lazy.jsonl"));
		const goneCrumb = await writeAged(crumbs, "tty-gone", `${projectDir}\ndeleted.jsonl\n`, 2);
		const liveCrumb = await writeAged(crumbs, "tty-live", `${projectDir}\n${liveSession}\n`, 2);
		// A fresh `/new` boundary is honored by `--continue` before its transcript
		// exists, however long the terminal idles.
		const freshCrumb = await writeAged(crumbs, "tty-fresh", `${projectDir}\nlazy.jsonl\nfresh\n`, 2);

		const dryRun = await gc(staleFlags);
		expect(dryRun.stale).toMatchObject({ danglingMarkers: 1, staleBreadcrumbs: 1, wouldDelete: 2, deleted: 0 });
		for (const pending of [danglingMarker, goneCrumb]) expect(await exists(pending)).toBe(true);

		const applied = await gc({ ...staleFlags, apply: true });
		expect(applied.stale).toMatchObject({ wouldDelete: 2, deleted: 2, errors: [] });
		for (const removed of [danglingMarker, goneCrumb]) expect(await exists(removed)).toBe(false);
		for (const kept of [liveMarker, lazyMarker, liveCrumb, freshCrumb]) expect(await exists(kept)).toBe(true);
	});

	test("--apply expires reports and collab replicas beyond both the newest-count and age limits", async () => {
		// A custom agent dir named `agent` owns its parent as config root.
		const agentDir = path.join(root, "agent");
		const reportsDir = path.join(root, "reports");
		const collabDir = path.join(root, "collab");
		const newestReport = await writeAged(reportsDir, "omp-report-newest.tar.gz", "r", 10);
		const youngReport = await writeAged(reportsDir, "omp-report-young.tar.gz", "r", 20);
		const oldReports = [
			await writeAged(reportsDir, "omp-report-old.tar.gz", "r", 40),
			await writeAged(reportsDir, "omp-report-older.tar.gz", "r", 50),
		];
		const unrelated = await writeAged(reportsDir, "notes.txt", "keep", 100);
		const liveReplica = await writeAged(collabDir, "room-live.jsonl", "{}\n", 1);
		const oldReplica = await writeAged(collabDir, "room-old.jsonl", "{}\n", 60);
		const oldReplicaArtifact = await writeAged(path.join(collabDir, "room-old"), "1.bash.log", "out");
		const oldReplicaMarker = await writeAged(getCustomSessionFilesDir(agentDir), hashPath(oldReplica), oldReplica);

		const result = await gc({ agentDir, stale: true, staleRetainNewest: 1, staleRetainDays: 30, apply: true });

		expect(result.stale).toMatchObject({ expiredReports: 2, expiredReplicas: 1, deleted: 3, errors: [] });
		for (const removed of [...oldReports, oldReplica, oldReplicaArtifact, oldReplicaMarker]) {
			expect(await exists(removed)).toBe(false);
		}
		for (const kept of [newestReport, youngReport, unrelated, liveReplica]) expect(await exists(kept)).toBe(true);
	});

	test("--apply keeps old collab replicas a terminal resumes or a running guest holds open", async () => {
		const agentDir = path.join(root, "agent");
		const collabDir = path.join(root, "collab");
		const resumed = await writeAged(collabDir, "room-resumed.jsonl", "{}\n", 60);
		// Unique per run: the lease is machine-wide, so a fixed id would contend
		// with the same test running concurrently elsewhere.
		const heldId = Bun.randomUUIDv7();
		const heldHeader = { type: "session", id: heldId, timestamp: new Date().toISOString(), cwd: root };
		const held = await writeAged(collabDir, "room-held.jsonl", jsonl([heldHeader]), 60);
		const idle = await writeAged(collabDir, "room-idle.jsonl", "{}\n", 60);
		// `--continue` in this terminal reopens the replica it last switched to.
		await writeAged(getTerminalSessionsDir(agentDir), "tty-guest", `${root}\n${resumed}\n`);
		// A live guest writing its replica holds the session's ownership lease.
		const result = await withLease(
			heldId,
			held,
			() => gc({ agentDir, stale: true, staleRetainNewest: 0, staleRetainDays: 30, apply: true }),
			agentDir,
		);

		expect(result.stale).toMatchObject({ expiredReplicas: 1, deleted: 1, errors: [] });
		expect(await exists(idle)).toBe(false);
		for (const kept of [resumed, held]) expect(await exists(kept)).toBe(true);
	});

	test.skipIf(process.platform === "win32")("--apply keeps a collab replica a linked breadcrumb resumes", async () => {
		const agentDir = path.join(root, "agent");
		const collabDir = path.join(root, "collab");
		const resumed = await writeAged(collabDir, "room-resumed.jsonl", "{}\n", 60);
		const idle = await writeAged(collabDir, "room-idle.jsonl", "{}\n", 60);
		const crumb = await writeAged(path.join(root, "crumb-targets"), "tty-guest", `${root}\n${resumed}\n`);
		await fs.mkdir(getTerminalSessionsDir(agentDir), { recursive: true });
		await fs.symlink(crumb, path.join(getTerminalSessionsDir(agentDir), "tty-guest"));

		const result = await gc({ agentDir, stale: true, staleRetainNewest: 0, staleRetainDays: 30, apply: true });

		expect(result.stale).toMatchObject({ expiredReplicas: 1, deleted: 1, errors: [] });
		expect(await exists(idle)).toBe(false);
		expect(await exists(resumed)).toBe(true);
	});

	test("an unqualified run leaves stale state alone unless gc.stale is enabled", async () => {
		await writeConfig(root, DISABLED_CONFIG);
		expect((await gc()).stale).toBeUndefined();

		await writeConfig(root, { ...DISABLED_CONFIG, stale: true });
		expect((await gc()).stale?.wouldDelete).toBe(0);
	});
});

// Test roots live under the temp dir, so its filesystem decides which backend tests run. The volume type alone
// does not prove the tool stores files compressed (macOS 27 `ditto --hfsCompression` writes plain copies, #16244),
// so tests that need a file to end up compressed on disk require the same probe `gc --compress --apply` runs.
const method = await gcCompress.compressMethod(os.tmpdir());
const supported = method !== undefined;
const compresses = method !== undefined && (await gcCompress.compressionWorks(os.tmpdir(), method));
const apfsCompresses = compresses && method === "apfs";

/**
 * Replace the filesystem backend so gc's selection, lease, and accounting
 * contracts hold on every host: the volume reports `volume`, the probe
 * passes, and each batch "compresses" every candidate it is handed.
 * Returns the paths of every batch, in order.
 */
function fakeCompressionBackend(volume: gcCompress.CompressMethod = "ntfs"): string[][] {
	const batches: string[][] = [];
	spyOn(gcCompress, "compressMethod").mockResolvedValue(volume);
	spyOn(gcCompress, "compressionWorks").mockResolvedValue(true);
	spyOn(gcCompress, "compressFilesInPlace").mockImplementation(async candidates => {
		batches.push(candidates.map(candidate => candidate.path));
		return { compressed: candidates.length, allocatedAfter: 0, errors: [] };
	});
	return batches;
}

describe("runGcCommand session compression", () => {
	const filler =
		`${JSON.stringify({ type: "message", message: { role: "toolResult", content: "line ".repeat(40) } })}\n`.repeat(
			400,
		);
	const compressGc = (flags: GcCommandFlags = {}) => gc({ compress: true, ...flags });

	/** Ages `file` to a timestamp with sub-millisecond digits, which a `Date` cannot carry. */
	async function agePathSubMs(file: string, ageDays: number): Promise<void> {
		const seconds = Math.floor((Date.now() - ageDays * 86_400_000) / 1000) + 0.123456;
		await fs.utimes(file, seconds, seconds);
	}

	/** An idle session with a compressible transcript and one artifact; filler precedes its final turn. */
	async function writeIdleSession(status: "complete" | "pending" = "complete", ageDays = 30, id = Bun.randomUUIDv7()) {
		const file = await writeSession(id, status);
		const lines = (await Bun.file(file).text()).split("\n");
		lines.splice(1, 0, filler.trimEnd());
		await Bun.write(file, lines.join("\n"));
		const artifact = path.join(file.slice(0, -".jsonl".length), "1.bash.log");
		await Bun.write(artifact, filler);
		await agePathSubMs(artifact, ageDays);
		await agePathSubMs(file, ageDays);
		return { file, artifact };
	}

	async function snapshot(file: string) {
		const stat = await fs.stat(file);
		return {
			bytes: await Bun.file(file).text(),
			mtimeNs: (await fs.stat(file, { bigint: true })).mtimeNs,
			allocated: stat.blocks * 512,
			size: stat.size,
		};
	}

	test.skipIf(supported)("reports the phase unsupported without touching sessions", async () => {
		const { file } = await writeIdleSession();
		const before = await snapshot(file);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({ supported: false, scanned: 0, compressed: 0, errors: [] });
		expect(await snapshot(file)).toEqual(before);
	});

	test.skipIf(!compresses)("--apply stores an idle session compressed with identical bytes and mtimes", async () => {
		const { file, artifact } = await writeIdleSession();
		const before = await Promise.all([snapshot(file), snapshot(artifact)]);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({
			supported: true,
			method,
			sessions: 1,
			wouldCompress: 2,
			compressed: 2,
			errors: [],
		});
		expect(result.compress?.allocatedAfter).toBeLessThan(result.compress?.allocatedBefore ?? 0);
		for (const [index, target] of [file, artifact].entries()) {
			const after = await snapshot(target);
			expect(after.bytes).toBe(before[index].bytes);
			expect(after.mtimeNs).toBe(before[index].mtimeNs);
			expect(after.allocated).toBeLessThan(after.size);
		}
		expect((await fs.readdir(path.dirname(file))).filter(name => name.startsWith(".omp-gc-compress-"))).toEqual([]);

		const rerun = await compressGc({ apply: true });
		expect(rerun.compress).toMatchObject({ wouldCompress: 0, compressed: 0 });
	});

	test("a session whose artifact tree cannot be read does not stop the run", async () => {
		fakeCompressionBackend();
		const broken = await writeIdleSession();
		// A file where the artifact directory belongs makes the tree scan fail with ENOTDIR.
		await fs.rm(path.dirname(broken.artifact), { recursive: true });
		await Bun.write(path.dirname(broken.artifact), "not a directory");
		await writeIdleSession();

		const result = await compressGc({ wal: true, apply: true });

		expect(result.compress).toMatchObject({ scanned: 2, sessions: 1, compressed: 2 });
		expect(result.compress?.errors).toEqual([expect.stringContaining(broken.file)]);
		expect(result.wal).toBeDefined();
	});

	test("a dry run reports candidates without rewriting them; --apply removes only the scratch dirs a killed run left", async () => {
		// Only the APFS copy-and-swap uses scratch directories.
		const batches = fakeCompressionBackend("apfs");
		const { file, artifact } = await writeIdleSession();
		const inSessions = path.join(path.dirname(file), ".omp-gc-compress-a1b2c3");
		const inArchive = path.join(archiveDir(), "x", ".omp-gc-compress-d4e5f6");
		for (const dir of [inSessions, inArchive]) {
			await Bun.write(path.join(dir, ".omp-gc-compress-owner"), "");
			await Bun.write(path.join(dir, "copy.jsonl"), filler);
		}
		// An artifact that merely shares the name carries no owner marker.
		const userArtifact = path.join(path.dirname(artifact), ".omp-gc-compress-notes", "keep.txt");
		await Bun.write(userArtifact, "keep");

		const before = await snapshot(file);

		const dryRun = await compressGc();
		expect(dryRun.compress).toMatchObject({ sessions: 1, wouldCompress: 2, compressed: 0, leftoverScratchDirs: 2 });
		expect(batches).toEqual([]);
		expect(await snapshot(file)).toEqual(before);
		expect(await exists(path.join(inSessions, "copy.jsonl"))).toBe(true);

		const applied = await compressGc({ apply: true });
		expect(applied.compress).toMatchObject({ leftoverScratchDirs: 2, compressed: 2, errors: [] });
		for (const dir of [inSessions, inArchive]) expect(await fs.exists(dir)).toBe(false);
		expect(await Bun.file(userArtifact).text()).toBe("keep");
	});

	test.skipIf(!apfsCompresses)("a failed batch still counts its files as allocated afterwards", async () => {
		const { file, artifact } = await writeIdleSession();
		const artifactBefore = await snapshot(artifact);
		// A read-only artifact dir cannot hold the scratch copy, so only the transcript compresses.
		await fs.chmod(path.dirname(artifact), 0o555);
		let result: GcResult;
		try {
			result = await compressGc({ apply: true });
		} finally {
			await fs.chmod(path.dirname(artifact), 0o755);
		}

		expect(result.compress).toMatchObject({ wouldCompress: 2, compressed: 1 });
		expect(result.compress?.errors).toHaveLength(1);
		const transcriptAfter = (await fs.stat(file)).blocks * 512;
		expect(result.compress?.allocatedAfter).toBe(transcriptAfter + artifactBefore.allocated);
		expect(await snapshot(artifact)).toEqual(artifactBefore);
	});

	test("leaves recent, leased, and nested-live sessions uncompressed", async () => {
		const batches = fakeCompressionBackend();
		const recent = await writeIdleSession("complete", 1);
		// Unique per run: the lease is machine-wide.
		const heldId = Bun.randomUUIDv7();
		const held = await writeIdleSession("complete", 30, heldId);
		const parent = await writeIdleSession();
		const nestedId = Bun.randomUUIDv7();
		// `--session` opens any path, so the transcript is found by its header, not its name.
		const nested = path.join(path.dirname(parent.artifact), "0-subagent.log");
		const nestedHeader = JSON.stringify({ type: "session", version: 3, id: nestedId, timestamp: TS });
		// Leading JSON whitespace still parses as a header, so it must not hide the transcript.
		await Bun.write(nested, `\n  ${nestedHeader}\n${filler}`);
		await agePathSubMs(nested, 30);
		const targets = [recent, held, parent].flatMap(session => [session.file, session.artifact]).concat(nested);
		const before = await Promise.all(targets.map(snapshot));

		const result = await withLease(heldId, held.file, () =>
			withLease(nestedId, nested, () => compressGc({ apply: true })),
		);

		expect(result.compress).toMatchObject({ scanned: 3, skippedLive: 2, wouldCompress: 0, compressed: 0 });
		expect(batches).toEqual([]);
		expect(await Promise.all(targets.map(snapshot))).toEqual(before);
	});

	test("compresses idle sessions whose last turn was interrupted or whose artifacts copy the transcript", async () => {
		const batches = fakeCompressionBackend();
		const interrupted = await writeIdleSession("pending");
		const copied = await writeIdleSession();
		// A plain copy keeps the parent's session id; leasing that id twice must not read as live.
		const copy = path.join(path.dirname(copied.artifact), "backup.jsonl");
		await fs.copyFile(copied.file, copy);
		await agePathSubMs(copy, 30);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({ skippedLive: 0, compressed: 5 });
		const expected = [interrupted.file, interrupted.artifact, copied.file, copied.artifact, copy];
		expect(batches.flat().sort()).toEqual(expected.sort());
	});

	test("a dry run reads past a large JSON artifact with no session header", async () => {
		fakeCompressionBackend();
		const { artifact } = await writeIdleSession();
		// Pretty-printed JSON opens like a record but completes none within the header
		// read cap, and the file continues well past it.
		const output = path.join(path.dirname(artifact), "2.mcp_search.log");
		await Bun.write(output, `{\n  "results": [\n${'    "row",\n'.repeat(160_000)}    "end"\n  ]\n}\n`);
		await agePathSubMs(output, 30);

		const result = await compressGc();

		expect(result.compress).toMatchObject({ skippedLive: 0, sessions: 1, wouldCompress: 3, errors: [] });
	});

	test("--compress-after-days overrides gc.compressAfterDays", async () => {
		fakeCompressionBackend();
		await writeConfig(root, { compressAfterDays: 60 });
		await writeIdleSession("complete", 30);

		const configured = await compressGc();
		const overridden = await compressGc({ compressAfterDays: 7 });

		expect(configured.compress?.wouldCompress).toBe(0);
		expect(overridden.compress?.wouldCompress).toBe(2);
	});

	test.skipIf(!compresses)(
		"the background run compresses idle sessions, then waits a day before running again",
		async () => {
			const { file, artifact } = await writeIdleSession();
			const logPath = path.join(root, GC_AUTO_COMPRESS_LOG);

			const child = await scheduleGcAutoCompress(root);
			expect(await child?.exited).toBe(0);
			for (const target of [file, artifact]) {
				const after = await snapshot(target);
				expect(after.allocated).toBeLessThan(after.size);
			}
			expect(await Bun.file(logPath).text()).toContain("compress: 2/2 files in 1 sessions");

			expect(await scheduleGcAutoCompress(root)).toBeUndefined();

			const lastRun = (Date.now() - GC_AUTO_COMPRESS_INTERVAL_MS - 60_000) / 1000;
			await fs.utimes(logPath, lastRun, lastRun);
			const next = await scheduleGcAutoCompress(root);
			expect(await next?.exited).toBe(0);
			expect(await Bun.file(logPath).text()).toContain("compress: 0/0 files in 0 sessions");
		},
		60_000,
	);

	test.skipIf(!compresses)(
		"simultaneous launches start one background run and keep its summary",
		async () => {
			await writeIdleSession();
			const logPath = path.join(root, GC_AUTO_COMPRESS_LOG);
			const lastRun = (Date.now() - GC_AUTO_COMPRESS_INTERVAL_MS - 60_000) / 1000;
			await Bun.write(logPath, "previous run\n");
			await fs.utimes(logPath, lastRun, lastRun);

			const launched = (await Promise.all([1, 2, 3].map(() => scheduleGcAutoCompress(root)))).filter(
				child => child !== undefined,
			);

			expect(launched).toHaveLength(1);
			expect(await launched[0].exited).toBe(0);
			const log = await Bun.file(logPath).text();
			expect(log).toContain("compress: 2/2 files in 1 sessions");
			expect(log).not.toContain("GC already running");
		},
		60_000,
	);

	test("--apply on a volume whose compression shrinks nothing leaves sessions alone", async () => {
		const batches = fakeCompressionBackend();
		spyOn(gcCompress, "compressionWorks").mockResolvedValue(false);
		const { file } = await writeIdleSession();
		const before = await snapshot(file);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({ supported: true, scanned: 0, wouldCompress: 0, compressed: 0 });
		expect(batches).toEqual([]);
		expect(result.compress?.probeFailure).toContain("stored a compressible probe file uncompressed");
		expect(await snapshot(file)).toEqual(before);
	});

	test("omp gc --compress --apply fails when the compression probe cannot run", async () => {
		// A supported volume, but no sessions directory to hold the probe's scratch dir.
		spyOn(gcCompress, "compressMethod").mockResolvedValue("ntfs");
		await runCli(["gc", "--agent-dir", root, "--compress", "--apply"]);

		const stderr = stderrWrites.join("");
		expect(process.exitCode).toBe(1);
		expect(stderr).toContain("GC completed with 1 error:");
		expect(stderr).toContain("compress: compression probe: ENOENT");
		expect(writes.join("")).not.toContain("compress skipped");
	});

	test("the compression probe throws when the compression tool fails instead of reporting no compression", async () => {
		// The other platform's tool is absent here, so its batch reports a command failure.
		const absentTool = process.platform === "win32" ? "apfs" : "ntfs";

		await expect(gcCompress.compressionWorks(root, absentTool)).rejects.toThrow(
			absentTool === "apfs" ? "ditto exited" : "compact exited",
		);
	});

	test.skipIf(supported)("the background run never starts without filesystem compression", async () => {
		const { file } = await writeIdleSession();
		const before = await snapshot(file);

		expect(await scheduleGcAutoCompress(root)).toBeUndefined();
		expect(await Bun.file(path.join(root, GC_AUTO_COMPRESS_LOG)).text()).toContain("compress skipped: unsupported");
		expect(await snapshot(file)).toEqual(before);
	});
});

describe("runGcCommand unreadable entries", () => {
	// Root reads any directory, and Windows ignores POSIX modes.
	const canDenyReads = process.platform !== "win32" && process.getuid?.() !== 0;

	test.skipIf(!canDenyReads)("an unreadable session directory is reported, and every phase still runs", async () => {
		const batches = fakeCompressionBackend();
		const blocked = path.join(getSessionsDir(root), "-mac-sync");
		await fs.mkdir(blocked, { recursive: true });
		const archivable = await writeSession("archive-me", "complete", { ageDays: 30 });
		// Kept by the newest-global retention, so it is still in place to compress.
		const compressible = await writeSession("compress-me", "complete", { project: "other" });
		await fs.appendFile(compressible, `${JSON.stringify({ type: "custom", data: "line ".repeat(4000) })}\n`);
		await agePath(compressible, 25);
		await writeSession("newest", "complete", { ageDays: 20 });
		const orphan = await writeBlob("unreadable-dir-orphan");
		await fs.chmod(blocked, 0o000);
		let result: GcResult;
		try {
			result = await runGcCommand({
				flags: {
					agentDir: root,
					stale: true,
					strip: true,
					blobs: true,
					archive: true,
					compress: true,
					wal: true,
					apply: true,
					coldArchiveAfterDays: 1,
					compressAfterDays: 1,
					retainNewestGlobal: 2,
					retainNewestPerCwd: 0,
				},
			});
		} finally {
			await fs.chmod(blocked, 0o755);
		}

		const skipped = [expect.stringMatching(/-mac-sync: EACCES/)];
		expect(result.strip?.errors).toEqual(skipped);
		expect(result.blobs?.errors).toEqual(skipped);
		expect(result.archive?.errors).toEqual(skipped);
		expect(result.compress?.errors).toEqual(skipped);
		// Sessions in readable directories are still archived and compressed.
		expect(result.archive?.archived).toBe(1);
		expect(await exists(archivable)).toBe(false);
		expect(batches.flat()).toContain(compressible);
		// A directory gc could not read may reference any blob, so none is deleted.
		expect(result.blobs).toMatchObject({ wouldDelete: 0, deleted: 0 });
		expect(await exists(orphan.file)).toBe(true);
		expect(result.wal).toBeDefined();
	});

	for (const denied of ["project directory", "child journal"] as const) {
		test.skipIf(!canDenyReads)(`an unreadable ${denied} leaves archived sessions' stats in place`, async () => {
			const parent = path.join(sessionsDir("-proj-a"), "20260626_parent.jsonl");
			const blocked = sessionsDir("-proj-b");
			const timestamp = "2026-06-26T12:00:00.000Z";
			const shared = msgEntry("shared-assistant", null, { role: "assistant", content: [] }, timestamp);
			await writeJsonl(parent, [header("parent", { timestamp }), shared], 90);
			// A retained child sharing the parent's rows, which gc cannot read.
			const child = path.join(blocked, "20260726_child.jsonl");
			await writeJsonl(child, [header("child", { timestamp, parentSession: parent }), shared]);
			seedStats({
				messages: [[parent, "shared-assistant", Date.parse(timestamp)]],
				file_offsets: [[parent, 10, 1]],
			});
			const target = denied === "child journal" ? child : blocked;
			const { mode } = await fs.stat(target);
			await fs.chmod(target, 0o000);
			let result: GcResult;
			try {
				result = await archiveGc();
			} finally {
				await fs.chmod(target, mode);
			}

			expect(result.archive).toMatchObject({ archived: 1, statsRowsDeleted: 0 });
			expect(hasErrorStartingWith(result, `stats cleanup scan: ${target}: EACCES`)).toBe(true);
			expect(stats("SELECT session_file, entry_id FROM messages")).toEqual([
				{ session_file: parent, entry_id: "shared-assistant" },
			]);
		});
	}

	test.skipIf(!canDenyReads)(
		"an unreadable breadcrumb keeps every collab replica, and other stale state is still pruned",
		async () => {
			const agentDir = path.join(root, "agent");
			const replica = path.join(root, "collab", "room-resumed.jsonl");
			await writeJsonl(replica, [{}], 60);
			const report = path.join(root, "reports", "omp-report-old.tar.gz");
			await Bun.write(report, "r");
			await agePath(report, 60);
			const crumb = path.join(getTerminalSessionsDir(agentDir), "tty-guest");
			await Bun.write(crumb, `${root}\n${replica}\n`);
			await fs.chmod(crumb, 0o000);
			let result: GcResult;
			try {
				result = await gc({ agentDir, stale: true, staleRetainNewest: 0, staleRetainDays: 30, apply: true });
			} finally {
				await fs.chmod(crumb, 0o644);
			}

			expect(result.stale?.errors).toHaveLength(1);
			expect(result.stale?.errors[0]).toStartWith(`${crumb}: EACCES`);
			expect(result.stale).toMatchObject({ expiredReports: 1, expiredReplicas: 0, deleted: 1 });
			expect(await exists(replica)).toBe(true);
			expect(await exists(report)).toBe(false);
		},
	);

	test.skipIf(!canDenyReads)(
		"a session whose artifact tree cannot be listed stays in place while its sibling is archived",
		async () => {
			const blockedSession = await writeSession("blocked", "complete", { ageDays: 90 });
			const sibling = await writeSession("sibling", "complete", { ageDays: 90 });
			const blocked = path.join(blockedSession.slice(0, -".jsonl".length), "subagents");
			await fs.mkdir(blocked, { recursive: true });
			await fs.chmod(blocked, 0o000);
			let result: GcResult;
			try {
				result = await archiveGc();
			} finally {
				await fs.chmod(blocked, 0o755);
			}

			expect(result.archive).toMatchObject({ archived: 1, skippedActive: 1 });
			expect(hasErrorStartingWith(result, `${blockedSession}: `)).toBe(true);
			expect(await exists(blockedSession)).toBe(true);
			expect(await exists(sibling)).toBe(false);
			expect(await exists(path.join(archiveDir(), "sibling.jsonl.gz"))).toBe(true);
		},
	);
});

describe("runGcCommand replay data stripping", () => {
	const ANTHROPIC = { api: "anthropic-messages", provider: "anthropic", model: "claude-opus-4-5" };
	const line = (record: unknown) => JSON.stringify(record);
	type Fields = Record<string, unknown>;
	const messageLine = (message: Fields, entry: Fields = {}) => line({ type: "message", ...entry, message });
	const assistant = (content: unknown[], extra: Fields = {}, entry: Fields = {}) =>
		messageLine({ role: "assistant", ...ANTHROPIC, stopReason: "stop", content, ...extra }, entry);
	/** An assistant entry serialized with `message` before `type` and `content` before `role`. */
	const reorderedAssistant = (id: string, parentId: string, content: unknown[], stopReason: string) =>
		line({ id, parentId, message: { content, role: "assistant", ...ANTHROPIC, stopReason }, type: "message" });
	const toolResult = (toolCallId: string, content: unknown[] = [{ type: "text", text: "ok" }], entry: Fields = {}) =>
		messageLine({ role: "toolResult", toolCallId, toolName: "read", isError: false, content }, entry);
	const prompt = (text: string, entry: Fields = {}) =>
		messageLine({ role: "user", content: [{ type: "text", text }] }, entry);
	const thinking = (text: string, sig: string) => ({ type: "thinking", thinking: text, thinkingSignature: sig });
	/** A read call as stored after stripping; `readCall` adds its replay signature. */
	const stripCall = (id: string, file: string) => ({ type: "toolCall", id, name: "read", arguments: { path: file } });
	const readCall = (id: string, file: string) => ({ ...stripCall(id, file), thoughtSignature: "c2ln" });
	const stripGc = (flags: GcCommandFlags = {}) => gc({ strip: true, apply: true, ...flags });
	const contentOf = (record: string) => JSON.parse(record).message.content;
	const readLines = async (file: string) => (await Bun.file(file).text()).split("\n").slice(0, -1);
	const transcriptPath = (id: string) => path.join(sessionsDir(), `${id}.jsonl`);

	/**
	 * Two turns carrying replay data. The first is eligible. The second is the
	 * issue's latest turn — two signed tool-call responses joined by their tool
	 * results, which a provider replays as one assistant message and validates as
	 * a unit — followed by an aborted thinking-only response no replay sends.
	 */
	function replayLines(id: string): string[] {
		return [
			line(header(id)),
			assistant([{ ...thinking("earlier", "EqQBearly"), itemId: "rs_0" }, readCall("call_0", "p")], {
				stopReason: "toolUse",
			}),
			toolResult("call_0", [
				{
					type: "image",
					data: "",
					mimeType: "application/octet-stream",
					providerFile: { provider: "openai", id: "file_ref" },
				},
			]),
			// Replay state with no copy elsewhere: a reasoning source field, a text phase, a snapshot history.
			assistant(
				[
					thinking("field", "reasoning_content"),
					{ type: "text", text: "noted", textSignature: '{"v":1,"id":"msg_1","phase":"commentary"}' },
				],
				{ providerPayload: { type: "openaiResponsesHistory", provider: "openai-codex", items: [] } },
			),
			prompt("keep going"),
			assistant(
				[
					{ ...thinking("plan", "EqQBsigned"), itemId: "rs_1" },
					{ type: "redactedThinking", data: "EmwKencrypted" },
					{ ...readCall("call_1", "a"), partialArgs: '{"path":"a"}', streamIndex: 0 },
				],
				{
					stopReason: "toolUse",
					requestControls: { messageIndex: 1 },
					providerPayload: {
						type: "openaiResponsesHistory",
						provider: "openai-codex",
						dt: true,
						items: [{ type: "reasoning", encrypted_content: "gAAAA" }],
					},
				},
			),
			toolResult("call_1", [
				{ type: "image", data: "aGk=", mimeType: "image/png", providerFile: { provider: "openai", id: "file_1" } },
			]),
			assistant([{ ...thinking("second", "EqQBsecond"), itemId: "rs_2" }, readCall("call_2", "b")], {
				stopReason: "toolUse",
			}),
			toolResult("call_2"),
			assistant([thinking("", "EqQBcut")], { stopReason: "aborted" }),
		];
	}

	async function writeReplaySession(id: string, ageDays = 40): Promise<string> {
		return writeJsonl(transcriptPath(id), replayLines(id), ageDays);
	}

	function expectStripped(lines: string[], original: string[]): void {
		expect(lines).toHaveLength(original.length);
		expect(lines[0]).toBe(original[0]);
		// The earlier turn loses every piece of replay data it carried.
		expect(contentOf(lines[1])).toEqual([{ type: "thinking", thinking: "earlier" }, stripCall("call_0", "p")]);
		// Reference-only images and state with no copy elsewhere stay intact outside the kept turn.
		// The latest turn replays natively, so both of its signed responses keep
		// their blocks, its tool result keeps its uploaded-file reference, and its
		// request controls and cached history stay as they were.
		for (const index of [2, 3, 4, 5, 6, 7, 8]) expect(lines[index]).toBe(original[index]);
		// The aborted response after it never reaches a replay, so it is not kept.
		expect(contentOf(lines[9])).toEqual([{ type: "thinking", thinking: "" }]);
	}

	test("a trailing turn dropped on resume leaves the earlier turn latest", async () => {
		const id = Bun.randomUUIDv7();
		const lines = [
			line(header(id)),
			assistant([thinking("step 1", "EqQBstep1"), readCall("call_1", "a")], { stopReason: "toolUse" }),
			toolResult("call_1"),
			assistant([thinking("kept", "EqQBkept"), { type: "text", text: "answer" }]),
			prompt("one more"),
			// Failed with partial text: session-context drops it on resume, so it
			// must neither keep its signature nor displace the earlier turn.
			assistant([thinking("failed", "EqQBfail"), { type: "text", text: "partial output" }], { stopReason: "error" }),
			// Cut off before any content: dropped on replay too.
			assistant([thinking("", "EqQBcut")], { stopReason: "aborted" }),
		];
		const file = await writeJsonl(transcriptPath(id), lines, 40);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 2 });
		const after = await readLines(file);
		for (const index of [1, 2, 3]) expect(after[index]).toBe(lines[index]);
		expect(contentOf(after[5])).toEqual([
			{ type: "thinking", thinking: "failed" },
			{ type: "text", text: "partial output" },
		]);
		expect(contentOf(after[6])).toEqual([{ type: "thinking", thinking: "" }]);
	});

	test("resume rules keep the latest turn across excluded commands, mid-loop compaction, branching, and key order", async () => {
		const id = Bun.randomUUIDv7();
		const lines = [
			line(header(id)),
			// Summarized away before firstKeptEntryId: stripped.
			assistant(
				[thinking("old", "EqQBold"), { type: "text", text: "old answer" }],
				{},
				{
					id: "pre_compact",
					parentId: null,
				},
			),
			// Retained by compaction (firstKeptEntryId = "turn_a"), with reordered keys.
			reorderedAssistant(
				"turn_a",
				"pre_compact",
				[thinking("step A", "EqQBsignedA"), { ...readCall("call_a", "a"), thoughtSignature: "c2lnA" }],
				"toolUse",
			),
			toolResult("call_a", undefined, { id: "tr_a", parentId: "turn_a" }),
			// Hidden `!!` command excluded from provider input: does not split the turn.
			messageLine(
				{ role: "bashExecution", command: "pwd", output: "/tmp", cancelled: false, excludeFromContext: true },
				{ id: "hidden_bash", parentId: "tr_a" },
			),
			// Mid-loop compaction retaining `turn_a`: summary is placed before `turn_a` on resume.
			line({
				type: "compaction",
				id: "compact_1",
				parentId: "hidden_bash",
				summary: "compacted prefix",
				firstKeptEntryId: "turn_a",
				tokensBefore: 1000,
			}),
			// Abandoned user prompt on a sibling branch in file order: not on the active path.
			prompt("abandoned branch", { id: "abandoned_user", parentId: "pre_compact" }),
			// Continues from `compact_1`, with reordered keys.
			reorderedAssistant(
				"turn_b",
				"compact_1",
				[thinking("step B", "EqQBsignedB"), { type: "text", text: "final answer" }],
				"stop",
			),
			// Off-branch response at the tail that preserves `activeLeafId: "turn_b"`: stripped.
			assistant(
				[thinking("abandoned", "EqQBabandoned"), { type: "text", text: "unused" }],
				{},
				{
					id: "off_branch",
					parentId: "abandoned_user",
					activeLeafId: "turn_b",
				},
			),
		];
		const file = await writeJsonl(transcriptPath(id), lines, 40);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 2 });
		const after = await readLines(file);
		expect(contentOf(after[1])).toEqual([
			{ type: "thinking", thinking: "old" },
			{ type: "text", text: "old answer" },
		]);
		for (const index of [2, 3, 7]) expect(after[index]).toBe(lines[index]);
		expect(contentOf(after[8])).toEqual([
			{ type: "thinking", thinking: "abandoned" },
			{ type: "text", text: "unused" },
		]);
	});

	test("skips a transcript when a protected message loses its line index", async () => {
		const file = await writeReplaySession(Bun.randomUUIDv7());
		const before = await Bun.file(file).text();
		const realBuild = sessionContext.buildSessionContext;
		spyOn(sessionContext, "buildSessionContext").mockImplementation((...args) => {
			const built = realBuild(...args);
			return { ...built, messages: built.messages.map(message => structuredClone(message)) };
		});

		const result = await stripGc();

		expect(result.strip).toMatchObject({ scanned: 1, wouldStrip: 0, stripped: 0, records: 0, errors: [] });
		expect(await Bun.file(file).text()).toBe(before);
	});

	test("--apply strips idle transcripts except their latest replay turn, keeping mtimes and permissions", async () => {
		const id = Bun.randomUUIDv7();
		const file = await writeReplaySession(id);
		const subagentLines = [
			line(header(Bun.randomUUIDv7())),
			assistant([thinking("look", "EqQBsub")], { stopReason: "toolUse" }),
			toolResult("call_9"),
			prompt("and?"),
			assistant([{ type: "text", text: "found" }], { requestControls: { messageIndex: 3 } }),
		];
		const subagent = await writeJsonl(
			path.join(file.slice(0, -".jsonl".length), "0-Explore.jsonl"),
			subagentLines,
			40,
		);
		await fs.chmod(file, 0o600);
		await fs.chmod(subagent, 0o600);
		// Windows maps 0o600 to its own read/write bits; the contract is "unchanged by the rewrite".
		const before = await Promise.all([file, subagent].map(target => fs.stat(target)));

		const result = await stripGc();

		expect(result.strip).toMatchObject({
			scanned: 1,
			skippedLive: 0,
			wouldStrip: 2,
			stripped: 2,
			records: 3,
			errors: [],
		});
		expectStripped(await readLines(file), replayLines(id));
		const subagentAfter = await readLines(subagent);
		expect(contentOf(subagentAfter[1])).toEqual([{ type: "thinking", thinking: "look" }]);
		// The subagent's own latest turn replays natively too.
		expect(subagentAfter[4]).toBe(subagentLines[4]);
		for (const [index, target] of [file, subagent].entries()) {
			const stat = await fs.stat(target);
			expect(stat.mtimeMs).toBeCloseTo(before[index].mtimeMs, 0);
			expect(stat.mode).toBe(before[index].mode);
		}

		const rerun = await stripGc();
		expect(rerun.strip).toMatchObject({ wouldStrip: 0, stripped: 0 });
	});

	test("reduces a reasoning_details envelope to its reasoning field marker", async () => {
		const id = Bun.randomUUIDv7();
		const completions = { api: "openai-completions", provider: "openrouter", model: "google/gemini-3-pro-preview" };
		const envelope = (field?: string) =>
			JSON.stringify({
				reasoningDetails: [
					{ type: "reasoning.text", text: "plan", signature: "text-signature", index: 0 },
					{ type: "reasoning.encrypted", data: "encrypted-blob", id: "call_1", index: 1 },
				],
				...(field ? { field } : {}),
			});
		const lines = [
			line(header(id)),
			assistant([thinking("plan", envelope("reasoning")), readCall("call_1", "a")], {
				...completions,
				stopReason: "toolUse",
			}),
			toolResult("call_1"),
			assistant([thinking("noted", envelope())], completions),
			prompt("keep going"),
			assistant([{ type: "text", text: "done" }], completions),
		];
		const file = await writeJsonl(transcriptPath(id), lines, 40);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 2, errors: [] });
		const after = await readLines(file);
		expect(contentOf(after[1])).toEqual([thinking("plan", "reasoning"), stripCall("call_1", "a")]);
		expect(contentOf(after[3])).toEqual([{ type: "thinking", thinking: "noted" }]);
		expect(after[5]).toBe(lines[5]);
	});

	test("a dry run rewrites nothing, and recent or leased sessions are never stripped", async () => {
		const idle = await writeReplaySession(Bun.randomUUIDv7());
		const recent = await writeReplaySession(Bun.randomUUIDv7(), 10);
		// Unique per run: the lease is machine-wide.
		const heldId = Bun.randomUUIDv7();
		const held = await writeReplaySession(heldId);
		const targets = [idle, recent, held];
		const readAll = () => Promise.all(targets.map(target => Bun.file(target).text()));
		const before = await readAll();

		const [dryRun, applied] = await withLease(heldId, held, async () => {
			const dry = await stripGc({ apply: false });
			expect(await readAll()).toEqual(before);
			return [dry, await stripGc()] as const;
		});

		expect(dryRun.strip).toMatchObject({ scanned: 3, skippedLive: 1, wouldStrip: 1, stripped: 0, records: 2 });
		expect(dryRun.strip?.bytes).toBeGreaterThan(0);
		expect(applied.strip).toMatchObject({ skippedLive: 1, wouldStrip: 1, stripped: 1 });
		expect(await Bun.file(recent).text()).toBe(before[1]);
		expect(await Bun.file(held).text()).toBe(before[2]);
	});

	test("archived sessions are stripped inside their gzip archive", async () => {
		const id = Bun.randomUUIDv7();
		const archive = path.join(archiveDir(), `${id}.jsonl.gz`);
		await Bun.write(archive, gzipSync(jsonl(replayLines(id))));
		await fs.chmod(archive, 0o600);
		await agePath(archive, 40);
		const { mode } = await fs.stat(archive);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ scanned: 0, wouldStrip: 1, stripped: 1, errors: [] });
		expect((await fs.stat(archive)).mode).toBe(mode);
		const lines = gunzipSync(await Bun.file(archive).bytes())
			.toString()
			.split("\n")
			.slice(0, -1);
		expectStripped(lines, replayLines(id));
	});
});
