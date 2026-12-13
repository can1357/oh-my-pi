import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	getRecentSessions,
	listSessions,
	listSessionsForPicker,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	SessionIndexScopeError,
	type SessionStorageScope,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { getProjectDir, getSessionsDir, isEnoent, setProjectDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { bareSessionOptions } from "../helpers/sdk-bare-session";
import { assistant, useTempAgentDir } from "../helpers/session-dirs-3";

const dirs = useTempAgentDir("omp-scoped-storage-");
const clients: SQL[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
	for (const release of releases.splice(0)) release();
	await Promise.all(clients.splice(0).map(client => client.end()));
});

const timestamp = "2026-12-01T00:00:00.000Z";
const localId = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
const peerId = "019e84ed-b4cc-7000-9c87-5afe6df992c2";

function sessionBody(id: string, prompt: string, continuationOf?: string): string {
	return `${serializeTitleSlot({ title: prompt, source: "user", updatedAt: timestamp })}${JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp,
		cwd: dirs.cwd,
		continuationOf,
	})}\n${JSON.stringify({
		type: "message",
		id: "user",
		parentId: null,
		timestamp,
		message: { role: "user", content: prompt, timestamp: 1 },
	})}\n`;
}

interface IndexObservation {
	kind: "metadata" | "keys";
	paths: string[];
	representedContentBytes: number;
}

interface SqlGate {
	started: PromiseWithResolvers<void>;
	release: PromiseWithResolvers<void>;
}

/** What a gate holds: a metadata read or a key read after it read its rows, or a publish before it runs. */
type GateKind = IndexObservation["kind"] | "publish";

const SCHEMA =
	"CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT)";

/** A real SQLite store; the gate holds an already-read snapshot, not a fabricated result. */
async function fixture() {
	const raw = new SQL("sqlite::memory:");
	clients.push(raw);
	await raw.unsafe(SCHEMA);
	const observations: IndexObservation[] = [];
	const statements: string[] = [];
	const publishedBodies: string[] = [];
	const gates = new Map<GateKind, SqlGate>();
	/** Take the gate armed for `kind`, once: its release, after it reports the query started. */
	const take = (kind: GateKind): Promise<void> | undefined => {
		const gate = gates.get(kind);
		if (!gate) return undefined;
		gates.delete(kind);
		gate.started.resolve();
		return gate.release.promise;
	};
	const client: SqlSessionStorageClient = {
		options: raw.options,
		async unsafe(query, values) {
			statements.push(query);
			// SQLite binds a publish's body second in each INSERT and first in the size-checked UPDATE.
			if (query.startsWith("INSERT INTO omp_session_files")) publishedBodies.push(String(values?.[1]));
			else if (query.startsWith("UPDATE omp_session_files SET content")) publishedBodies.push(String(values?.[0]));
			const publish = query.startsWith("INSERT INTO omp_session_files") ? take("publish") : undefined;
			if (publish) await publish;
			const result = await raw.unsafe(query, values);
			if (query.startsWith("SELECT path")) {
				const rows = result as Array<{ path: string; byte_len?: number }>;
				const kind = query.startsWith("SELECT path,") ? "metadata" : "keys";
				observations.push({
					kind,
					paths: rows.map(row => row.path),
					representedContentBytes: rows.reduce((sum, row) => sum + Number(row.byte_len ?? 0), 0),
				});
				const read = take(kind);
				if (read) await read;
			}
			return result;
		},
		transaction: callback => raw.transaction(transaction => callback(transaction)),
	};
	const newGate = (): SqlGate => {
		const created = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		releases.push(() => created.release.resolve());
		return created;
	};
	return {
		raw,
		observations,
		statements,
		/** The text each publish sent: an append's lines, or a whole body for a full rewrite. */
		publishedBodies,
		/** Every path whose metadata a read returned, in read order. */
		metadataPaths: () => observations.filter(read => read.kind === "metadata").flatMap(read => read.paths),
		open: (scopedMetadata = true) => SqlSessionStorage.create({ client, createTable: false, scopedMetadata }),
		async seed(file: string, content: string, mtimeMs = 1) {
			await raw.unsafe("INSERT OR REPLACE INTO omp_session_files(path, content, mtime_ms) VALUES (?, ?, ?)", [
				file,
				content,
				mtimeMs,
			]);
		},
		/** Make every later publish fail in the real engine; seeding afterwards fails too. */
		async rejectPublishes(message: string) {
			await raw.unsafe(
				`CREATE TRIGGER reject_session_publish BEFORE INSERT ON omp_session_files BEGIN SELECT RAISE(ABORT, '${message}'); END`,
			);
		},
		/** Hold the next query of `kind` until the test releases the returned gate. */
		holdNext(kind: GateKind): SqlGate {
			const gate = newGate();
			gates.set(kind, gate);
			return gate;
		},
	};
}

async function rowContent(raw: SQL, file: string): Promise<string | undefined> {
	const rows = (await raw.unsafe("SELECT content FROM omp_session_files WHERE path = ?", [file])) as Array<{
		content: string;
	}>;
	return rows[0]?.content;
}

/** Save the process cwd and project dir; the returned function restores both. */
function saveProjectDir(): () => void {
	const originalCwd = process.cwd();
	const originalProject = getProjectDir();
	return () => {
		try {
			setProjectDir(originalProject);
		} finally {
			process.chdir(originalCwd);
		}
	};
}

describe("scoped session storage", () => {
	it.each([false, true])("preserves the refresh/drain error contract with scopedMetadata=%s", async scopedMetadata => {
		const db = await fixture();
		const file = path.join(dirs.dir, "refresh-error", "session.jsonl");
		await db.seed(file, "original durable body\n");
		const storage = await db.open(scopedMetadata);
		await storage.load({ type: "path", path: file });
		await db.rejectPublishes("real SQL publish rejection");
		const gate = db.holdNext("publish");
		storage.writeTextSync(file, "rejected replacement\n");
		try {
			await gate.started.promise;
			const publication = storage.confirmWrites(file).catch((error: unknown) => error);
			const refresh = storage.refresh().then(
				() => undefined,
				(error: unknown) => error,
			);
			gate.release.resolve();
			const failure = await publication;
			expect(failure).toMatchObject({ message: expect.stringContaining("real SQL publish rejection") });
			if (scopedMetadata) {
				expect(await refresh).toBeUndefined();
				await expect(storage.drain()).rejects.toBe(failure);
			} else {
				expect(await refresh).toBe(failure);
				await storage.drain();
			}
			expect(await storage.readText(file)).toBe("original durable body\n");
		} finally {
			gate.release.resolve();
		}
	});

	it("retains captured source and branch bodies across a held directory load and snapshot restore", async () => {
		const db = await fixture();
		const storage = await db.open();
		const directory = path.join(dirs.dir, "queued");
		const manager = SessionManager.create(dirs.cwd, directory, storage);
		const gate = db.holdNext("keys");
		// A directory load (a listing, say) is in flight; the gate holds its key read.
		const loading = storage.load({ type: "directory", path: directory });
		try {
			manager.appendMessage(assistant([{ type: "text", text: "queued source body" }]));
			await gate.started.promise;
			const snapshot = manager.captureState();
			const branch = manager.createBranchedSession(manager.getLeafId()!)!;
			const branchId = manager.getSessionId();
			manager.restoreState(snapshot);
			expect(await db.raw.unsafe("SELECT path FROM omp_session_files")).toHaveLength(0);
			gate.release.resolve();
			await loading;
			await manager.flush();
			const rows = (await db.raw.unsafe("SELECT path, content FROM omp_session_files")) as Array<{
				path: string;
				content: string;
			}>;
			expect(rows.map(row => row.path).sort()).toEqual([snapshot.sessionFile!, branch].sort());
			for (const row of rows) {
				const header = JSON.parse(row.content.split("\n")[1]) as { id: string };
				expect(header.id).toBe(row.path === branch ? branchId : snapshot.sessionId);
				expect(row.content).toContain("queued source body");
			}
		} finally {
			gate.release.resolve();
			await manager.close();
		}
	});

	it("opens and appends through the SDK without loading another project's sizes or titles", async () => {
		const db = await fixture();
		const root = getSessionsDir();
		const localDir = path.join(root, "project");
		const local = path.join(localDir, "current.jsonl");
		const foreign = path.join(root, "foreign", `2026-12-01T00-00-00-000Z_${peerId}.jsonl`);
		const outside = path.join(dirs.dir, "custom", "outside.jsonl");
		await db.seed(local, sessionBody(localId, "local conversation"));
		await db.seed(foreign, sessionBody(peerId, "foreign conversation"), 2);
		await db.seed(outside, sessionBody("custom", "outside managed buckets"), 3);

		const storage = await db.open();
		expect(db.observations).toEqual([]);
		const manager = await SessionManager.open(local, localDir, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: dirs.cwd,
				agentDir: dirs.dir,
				sessionManager: manager,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				settings: Settings.isolated(),
				toolNames: [],
				rules: [],
			});
			try {
				expect(session.messages).toContainEqual(
					expect.objectContaining({ role: "user", content: "local conversation" }),
				);
				expect(manager.getSessionId()).toBe(localId);
				expect(manager.getEntries()).toContainEqual(
					expect.objectContaining({ message: expect.objectContaining({ content: "local conversation" }) }),
				);
				expect(db.metadataPaths().every(file => file === local)).toBe(true);
				expect(() => storage.statSync(foreign)).toThrow(SessionIndexScopeError);
				manager.appendMessage({ role: "user", content: "SDK appended turn", timestamp: 2 });
				await manager.flush();
				expect(await rowContent(db.raw, local)).toContain("SDK appended turn");
			} finally {
				await session.dispose();
			}
		} finally {
			await manager.close();
			authStorage.close();
		}
	});

	it("keeps drafts and synchronous branches usable across scoped open, runtime fallback and new sessions", async () => {
		const db = await fixture();
		const source = path.join(dirs.dir, "custom-source", "current.jsonl");
		const neighbor = path.join(dirs.dir, "unrelated", "other.jsonl");
		const original = sessionBody(localId, "retained source turn");
		await db.seed(source, original);
		await db.seed(neighbor, "unrelated durable content\n");
		const storage = await db.open();
		const manager = await SessionManager.open(source, path.dirname(source), storage, { suppressBreadcrumb: true });
		try {
			await manager.saveDraft("draft on scoped storage");
			expect(await manager.consumeDraft()).toBe("draft on scoped storage");
			manager.setCwdWithoutRelocation(dirs.cwd);
			const branch = manager.createBranchedSession("user");
			await manager.flush();
			expect(branch).not.toBe(source);
			expect(await storage.readText(branch!)).toContain("retained source turn");
			expect(await storage.readText(source)).toBe(original);

			const next = await manager.newSession({ sessionDir: path.join(dirs.dir, "new-bucket") });
			expect(manager.isSessionConfirmedOnDisk()).toBe(true);
			manager.appendMessage({ role: "user", content: "new bucket turn", timestamp: 3 });
			await manager.flush();
			expect(await storage.readText(next!)).toContain("new bucket turn");
			expect(() => storage.statSync(neighbor)).toThrow(SessionIndexScopeError);
			expect(await storage.readText(neighbor)).toBe("unrelated durable content\n");
		} finally {
			await manager.close();
		}
	});

	it("throws for unknown synchronous reads and writers instead of reporting absence", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "scope", "existing.jsonl");
		const missing = path.join(dirs.dir, "scope", "missing.jsonl");
		await db.seed(file, "durable unseen content\n");
		const storage = await db.open();
		for (const operation of [
			() => storage.existsSync(file),
			() => storage.existsConfirmedSync(file),
			() => storage.statSync(file),
			() => storage.listFilesSync(path.dirname(file), "*.jsonl"),
			() => storage.openWriter(file, { flags: "w" }),
		])
			expect(operation).toThrow(SessionIndexScopeError);
		expect(await storage.readText(file)).toBe("durable unseen content\n");
		expect(db.observations.map(read => read.kind)).toEqual(["metadata"]);
		expect(storage.statSync(file).size).toBe(Buffer.byteLength("durable unseen content\n"));
		expect(() => storage.existsSync(missing)).toThrow(SessionIndexScopeError);
		expect(() => storage.listFilesSync(path.dirname(file), "*.jsonl")).toThrow(SessionIndexScopeError);
		expect(await storage.exists(missing)).toBe(false);
		expect(storage.existsSync(missing)).toBe(false);
		await storage.writeTextAtomic(missing, "new observed path\n", { expectedSize: null });
		expect(await storage.readText(missing)).toBe("new observed path\n");
	});

	it("preserves relative, dot-segment, repeated-separator and trailing-separator keys without reading unrelated metadata", async () => {
		const db = await fixture();
		const directory = path.join(dirs.dir, "aliases");
		const child = path.join(directory, "child");
		const canonical = path.join(directory, "canonical.jsonl");
		const relative = path.relative(process.cwd(), path.join(directory, "relative.jsonl"));
		const dotted = `${child}${path.sep}..${path.sep}dotted.jsonl`;
		const repeated = `${directory}${path.sep}${path.sep}repeated.jsonl`;
		const trailing = `${directory}${path.sep}trailing.jsonl${path.sep}`;
		const dotName = `${child}${path.sep}.`;
		const parentName = `${child}${path.sep}..`;
		const inside = [canonical, relative, dotted, repeated, trailing, dotName, parentName];
		const escaping = `${child}${path.sep}..${path.sep}..${path.sep}elsewhere${path.sep}escaped.jsonl`;
		const outside = [
			path.join(`${directory}-neighbor`, "canonical.jsonl"),
			escaping,
			path.relative(process.cwd(), path.join(`${directory}-neighbor`, "relative.jsonl")),
		];
		for (const key of [...inside, ...outside]) await db.seed(key, `body:${key}\n`);
		const storage = await db.open();
		await storage.load({ type: "directory", path: directory });

		expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual(
			[canonical, relative, dotted, repeated, trailing].sort(),
		);
		expect(storage.listFilesSync(child, ".")).toEqual([dotName]);
		expect(storage.listFilesSync(child, "..")).toEqual([parentName]);
		for (const key of outside) expect(() => storage.statSync(key)).toThrow(SessionIndexScopeError);
		expect(db.metadataPaths().sort()).toEqual(inside.sort());
		expect(db.observations.some(read => read.kind === "keys" && read.paths.includes(escaping))).toBe(true);
		expect(db.statements.some(query => query.startsWith("SELECT content"))).toBe(false);
		for (const key of inside) expect(await storage.readText(key)).toBe(`body:${key}\n`);
	});

	it("reloads cwd-dependent directory completeness after chdir without changing raw relative keys", async () => {
		const db = await fixture();
		const restoreProjectDir = saveProjectDir();
		const directory = dirs.cwd;
		const child = path.join(directory, "child");
		await fs.mkdir(child);
		const canonical = path.join(directory, "canonical.jsonl");
		const relative = "relative.jsonl";
		const parentRelative = `..${path.sep}comes-here.jsonl`;
		for (const key of [canonical, relative, parentRelative]) await db.seed(key, `body:${key}\n`);
		try {
			setProjectDir(directory);
			const storage = await db.open();
			await storage.load({ type: "directory", path: directory });
			expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual([canonical, relative].sort());
			setProjectDir(child);
			expect(() => storage.listFilesSync(directory, "*.jsonl")).toThrow(SessionIndexScopeError);
			await storage.load({ type: "directory", path: directory });
			expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual([canonical, parentRelative].sort());
			expect(storage.listFilesSync(child, "*.jsonl")).toEqual([relative]);
			expect(await storage.readText(parentRelative)).toBe(`body:${parentRelative}\n`);
		} finally {
			restoreProjectDir();
		}
	});

	it("does not certify a directory from another cwd while its real metadata read is held", async () => {
		const db = await fixture();
		const restoreProjectDir = saveProjectDir();
		const directory = dirs.cwd;
		const child = path.join(directory, "child");
		await fs.mkdir(child);
		const fromRoot = path.relative(path.parse(directory).root, directory);
		const upwards = fromRoot
			.split(path.sep)
			.map(() => "..")
			.join(path.sep);
		const alias = `${upwards}${path.sep}${fromRoot}${path.sep}fresh.jsonl`;
		const anchor = path.join(directory, "anchor.jsonl");
		await db.seed(anchor, "anchor\n");
		try {
			setProjectDir(directory);
			const storage = await db.open();
			await storage.load({ type: "directory", path: directory });
			await db.seed(alias, "fresh aliased session\n");
			setProjectDir(child);
			const gate = db.holdNext("metadata");
			const refresh = storage.refresh({ type: "directory", path: directory });
			await gate.started.promise;
			setProjectDir(directory);
			gate.release.resolve();
			await refresh;
			expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual([anchor, alias].sort());
			expect(storage.statSync(alias).size).toBe(Buffer.byteLength("fresh aliased session\n"));
		} finally {
			restoreProjectDir();
		}
	});

	it("preserves optimistic async exists when a queued publish later fails in real SQL", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "optimistic", "session.jsonl");
		await db.seed(file, "original durable body\n");
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await db.rejectPublishes("real SQL publish rejection");
		const gate = db.holdNext("publish");
		storage.writeTextSync(file, "rejected replacement\n");
		type ExistsOutcome =
			| { state: "pending" }
			| { state: "resolved"; value: boolean }
			| { state: "rejected"; error: unknown };
		// Typed as the whole union: the callbacks assign it, which declaration narrowing cannot see.
		let outcome = { state: "pending" } as ExistsOutcome;
		const observed = storage.exists(file).then(
			value => {
				outcome = { state: "resolved", value };
			},
			error => {
				outcome = { state: "rejected", error };
			},
		);
		await gate.started.promise;
		await Promise.resolve();
		const beforePublish = outcome;
		const drained = storage.drain().then(
			() => undefined,
			error => error,
		);
		gate.release.resolve();
		await observed;
		const failure: unknown = await drained;
		expect(beforePublish).toEqual({ state: "resolved", value: true });
		expect(outcome).toEqual({ state: "resolved", value: true });
		expect(failure).toMatchObject({ message: expect.stringContaining("real SQL publish rejection") });
		expect(await storage.readText(file)).toBe("original durable body\n");
	});

	it.each(["load", "refresh"] as const)(
		"preserves the original queued publish failure for manager flush after %s",
		async operation => {
			const db = await fixture();
			const directory = path.join(dirs.dir, "local");
			const file = path.join(directory, "current.jsonl");
			const original = sessionBody(localId, "durable local session");
			await db.seed(file, original);
			const storage = await db.open();
			const manager = await SessionManager.open(file, directory, storage, { suppressBreadcrumb: true });
			try {
				await db.rejectPublishes("real SQL publish rejection");
				const publishGate = db.holdNext("publish");
				storage.writeTextSync(file, sessionBody(localId, "rejected replacement"));
				await publishGate.started.promise;
				const failedPublish = storage.confirmWrites(file).then(
					() => undefined,
					(error: unknown) => error,
				);
				const readGate = db.holdNext("metadata");
				const read = operation === "refresh" ? storage.refresh() : storage.load();
				publishGate.release.resolve();
				await readGate.started.promise;
				readGate.release.resolve();
				await read;
				const failure = await failedPublish;
				expect(failure).toMatchObject({ message: expect.stringContaining("real SQL publish rejection") });
				expect(await storage.readText(file)).toBe(original);
				expect(storage.statSync(file).size).toBe(Buffer.byteLength(original));
				await expect(manager.flush()).rejects.toBe(failure);
				expect(await rowContent(db.raw, file)).toBe(original);
			} finally {
				await manager.close().catch(() => {});
			}
		},
	);

	it("keeps scoped readiness independent of an unrelated held publish and retains its eventual error", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "writer", "session.jsonl");
		const readable = path.join(dirs.dir, "reader", "session.jsonl");
		await db.seed(file, "writer durable body\n");
		await db.seed(readable, "reader durable body\n");
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await db.rejectPublishes("unrelated SQL publish rejection");
		const publishGate = db.holdNext("publish");
		storage.writeTextSync(file, "rejected body\n");
		await publishGate.started.promise;
		const failedPublish = storage.confirmWrites(file).catch((error: unknown) => error);
		const readGate = db.holdNext("metadata");
		const load = storage.load({ type: "directory", path: path.dirname(readable) });
		await readGate.started.promise;
		readGate.release.resolve();
		await load;
		expect(await storage.readText(readable)).toBe("reader durable body\n");
		publishGate.release.resolve();
		const failure = await failedPublish;
		expect(failure).toMatchObject({ message: expect.stringContaining("unrelated SQL publish rejection") });
		await expect(storage.drain()).rejects.toBe(failure);
		expect(await storage.readText(file)).toBe("writer durable body\n");
	});

	it.each(["path", "directory"] as const)(
		"reads durable metadata after an in-scope failed publish during %s readiness without taking its error",
		async type => {
			const db = await fixture();
			const directory = path.join(dirs.dir, "writer");
			const file = path.join(directory, "session.jsonl");
			await db.seed(file, "durable body\n");
			const storage = await db.open();
			await storage.load({ type: "path", path: file });
			await db.rejectPublishes("scoped SQL publish rejection");
			const publishGate = db.holdNext("publish");
			const writer = storage.openWriter(file);
			const failedPublish = writer.append("rejected append\n").catch((error: unknown) => error);
			await publishGate.started.promise;
			const readGate = db.holdNext("metadata");
			const scope: SessionStorageScope = { type, path: type === "path" ? file : directory };
			const read = type === "path" ? storage.refresh(scope) : storage.load(scope);
			publishGate.release.resolve();
			await readGate.started.promise;
			readGate.release.resolve();
			await read;
			expect(storage.statSync(file).size).toBe(Buffer.byteLength("durable body\n"));
			const failure = await failedPublish;
			expect(failure).toMatchObject({ message: expect.stringContaining("scoped SQL publish rejection") });
			await expect(writer.close()).rejects.toBe(failure);
			await expect(storage.drain()).rejects.toBe(failure);
			expect(await storage.readText(file)).toBe("durable body\n");
		},
	);

	it("takes the stored row over this storage's own write that failed while a scoped read was held", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "failed-during-read", "session.jsonl");
		await db.seed(file, "old\n");
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await db.seed(file, "peer version\n", 100);
		await db.rejectPublishes("publish rejected during read");
		const readGate = db.holdNext("metadata");
		const refresh = storage.refresh({ type: "path", path: file });
		await readGate.started.promise;
		storage.writeTextSync(file, "rejected replacement\n");
		const failure = await storage.confirmWrites(file).catch((error: unknown) => error);
		expect(failure).toMatchObject({ message: expect.stringContaining("publish rejected during read") });
		readGate.release.resolve();
		await refresh;
		expect(storage.statSync(file)).toMatchObject({ size: Buffer.byteLength("peer version\n"), mtimeMs: 100 });
		expect(await storage.readText(file)).toBe("peer version\n");
		await expect(storage.drain()).rejects.toBe(failure);
	});

	it("rolls a write still in flight after a scoped read back to the row that read took when it fails", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "pending-during-read", "session.jsonl");
		await db.seed(file, "old\n");
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await db.seed(file, "peer version\n", 100);
		await db.rejectPublishes("publish rejected after read");
		const readGate = db.holdNext("metadata");
		const refresh = storage.refresh({ type: "path", path: file });
		await readGate.started.promise;
		const publishGate = db.holdNext("publish");
		storage.writeTextSync(file, "rejected replacement\n");
		await publishGate.started.promise;
		const failed = storage.confirmWrites(file).catch((error: unknown) => error);
		readGate.release.resolve();
		await refresh;
		// The write is still in flight, so this storage's own state stays visible.
		expect(storage.statSync(file).size).toBe(Buffer.byteLength("rejected replacement\n"));
		publishGate.release.resolve();
		const failure = await failed;
		expect(failure).toMatchObject({ message: expect.stringContaining("publish rejected after read") });
		expect(storage.statSync(file)).toMatchObject({ size: Buffer.byteLength("peer version\n"), mtimeMs: 100 });
		expect(await storage.readText(file)).toBe("peer version\n");
		await expect(storage.drain()).rejects.toBe(failure);
	});

	it("restores the row a held scoped read took when a guarded atomic publish is skipped", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "guarded", "session.jsonl");
		await db.seed(file, "old\n");
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await db.seed(file, "peer version\n", 100);
		await db.rejectPublishes("racing publish rejected");
		const readGate = db.holdNext("metadata");
		const refresh = storage.refresh({ type: "path", path: file });
		await readGate.started.promise;
		let publish = true;
		const atomic = storage.writeTextAtomic(file, "atomic body\n", { commitGuard: () => publish });
		// A synchronous write lands while the atomic write waits on its queue: the atomic body
		// is indexed behind it and publishes only after it settles.
		const publishGate = db.holdNext("publish");
		storage.writeTextSync(file, "racing body\n");
		const racing = storage.confirmWrites(file).catch((error: unknown) => error);
		await publishGate.started.promise;
		expect(storage.statSync(file).size).toBe(Buffer.byteLength("atomic body\n"));
		publish = false;
		readGate.release.resolve();
		await refresh;
		publishGate.release.resolve();
		const failure = await racing;
		expect(failure).toMatchObject({ message: expect.stringContaining("racing publish rejected") });
		await atomic;
		expect(storage.statSync(file)).toMatchObject({ size: Buffer.byteLength("peer version\n"), mtimeMs: 100 });
		expect(await storage.readText(file)).toBe("peer version\n");
		await expect(storage.drain()).rejects.toBe(failure);
	});

	it.each([false, true])(
		"checks a queued write's size token in bytes when it is queued, with scopedMetadata=%s",
		async scopedMetadata => {
			const db = await fixture();
			const file = path.join(dirs.dir, "tokens", "session.jsonl");
			const storage = await db.open(scopedMetadata);
			// The scoped store queues these writes behind the path's held metadata read.
			const gate = db.holdNext("metadata");
			storage.writeTextSync(file, "é", { expectedSize: null });
			let conflict: unknown;
			try {
				storage.writeTextSync(file, "stale token", { expectedSize: null });
			} catch (error) {
				conflict = error;
			}
			expect(conflict).toMatchObject({ name: "SessionWriteConflictError", expectedSize: null, actualSize: 2 });
			storage.writeTextSync(file, "current token", { expectedSize: 2 });
			gate.release.resolve();
			await storage.drain();
			expect(await storage.readText(file)).toBe("current token");
		},
	);

	it("completes a queued write of a relative key after chdir moves it out of the loading directory", async () => {
		const db = await fixture();
		const restoreProjectDir = saveProjectDir();
		const directory = dirs.cwd;
		const elsewhere = path.join(dirs.dir, "elsewhere");
		await fs.mkdir(elsewhere);
		const relative = "relative.jsonl";
		try {
			setProjectDir(directory);
			const storage = await db.open();
			const gate = db.holdNext("keys");
			const load = storage.load({ type: "directory", path: directory });
			await gate.started.promise;
			storage.writeTextSync(relative, "relative body\n");
			// The raw relative key no longer lies in the directory being loaded.
			setProjectDir(elsewhere);
			gate.release.resolve();
			await load;
			await storage.confirmWrites(relative);
			await storage.drain();
			expect(await storage.readText(relative)).toBe("relative body\n");
			expect(await rowContent(db.raw, relative)).toBe("relative body\n");
		} finally {
			restoreProjectDir();
		}
	});

	it("propagates a real metadata read failure and leaves the failed scope retryable", async () => {
		const db = await fixture();
		const storage = await db.open();
		await db.raw.unsafe("DROP TABLE omp_session_files");
		await expect(storage.load()).rejects.toThrow("no such table");
		expect(() => storage.listFilesSync(dirs.dir, "*")).toThrow(SessionIndexScopeError);
		await db.raw.unsafe(SCHEMA);
		const file = path.join(dirs.dir, "repaired", "session.jsonl");
		await db.seed(file, "read after repair\n");
		await storage.load();
		expect(await storage.readText(file)).toBe("read after repair\n");
	});

	it.each<{
		name: string;
		list: (storage: SqlSessionStorage, directory: string, sibling: string) => Promise<unknown>;
		/** Load the current directory before the failure, so only the sibling directory's read can fail. */
		currentLoaded?: boolean;
	}>([
		{
			name: "listSessions",
			list: (storage, directory) => listSessions(directory, storage),
		},
		{
			name: "listSessionsForPicker",
			list: (storage, directory) => listSessionsForPicker(directory, storage, new Set()),
		},
		{
			name: "listSessionsForPicker with only its sibling directory unloaded",
			list: (storage, directory, sibling) => listSessionsForPicker(directory, storage, new Set(), [sibling]),
			currentLoaded: true,
		},
		{
			name: "getRecentSessions",
			list: (storage, directory) => getRecentSessions(directory, 4, storage),
		},
	])("$name rejects with a failed metadata read instead of listing nothing", async ({ list, currentLoaded }) => {
		const db = await fixture();
		const directory = path.join(dirs.dir, "listing", "current");
		const sibling = path.join(dirs.dir, "listing", "sibling");
		await db.seed(path.join(directory, "stored.jsonl"), sessionBody(localId, "stored current session"));
		await db.seed(path.join(sibling, "stored.jsonl"), sessionBody(peerId, "stored sibling session"));
		const storage = await db.open();
		if (currentLoaded) await storage.load({ type: "directory", path: directory });
		await db.raw.unsafe("DROP TABLE omp_session_files");
		await expect(list(storage, directory, sibling)).rejects.toThrow("no such table");
	});

	it("loads recursive literal directory boundaries without authorizing siblings or treating path punctuation as a glob", async () => {
		const db = await fixture();
		const directory = path.join(dirs.dir, "literal%_![x]*?");
		const own = path.join(directory, "one.jsonl");
		const nested = path.join(directory, "child", "two.jsonl");
		const neighbor = path.join(`${directory}-neighbor`, "three.jsonl");
		const lookalike = path.join(dirs.dir, "literalAA!xZZ", "four.jsonl");
		for (const file of [own, nested, neighbor, lookalike]) await db.seed(file, file);
		const storage = await db.open();
		await storage.load({ type: "directory", path: directory });
		expect(storage.listFilesSync(directory, "*.jsonl")).toEqual([own]);
		expect(await storage.readText(nested)).toBe(nested);
		expect(storage.existsSync(path.join(directory, "missing.jsonl"))).toBe(false);
		expect(() => storage.existsSync(neighbor)).toThrow(SessionIndexScopeError);
		expect(() => storage.existsSync(lookalike)).toThrow(SessionIndexScopeError);
		expect(db.metadataPaths().sort()).toEqual([own, nested].sort());
	});

	it("scoped refresh removes covered stale rows, keeps other scopes, and preserves writes committed during its read", async () => {
		const db = await fixture();
		const alpha = path.join(dirs.dir, "alpha");
		const beta = path.join(dirs.dir, "beta");
		const changed = path.join(alpha, "changed.jsonl");
		const deleted = path.join(alpha, "deleted.jsonl");
		const vanished = path.join(alpha, "vanished.jsonl");
		const created = path.join(alpha, "created.jsonl");
		const peerCreated = path.join(alpha, "peer.jsonl");
		const other = path.join(beta, "other.jsonl");
		for (const file of [changed, deleted, vanished, other]) await db.seed(file, "old\n");
		const storage = await db.open();
		await storage.load({ type: "directory", path: alpha });
		await storage.load({ type: "directory", path: beta });
		await db.raw.unsafe("DELETE FROM omp_session_files WHERE path = ?", [vanished]);
		await db.seed(peerCreated, "peer created\n");
		const gate = db.holdNext("metadata");
		const refresh = storage.refresh({ type: "directory", path: alpha });
		await gate.started.promise;
		storage.writeTextSync(changed, "newer committed local content\n");
		storage.writeTextSync(created, "created during refresh\n");
		await storage.unlink(deleted);
		await storage.drain();
		gate.release.resolve();
		await refresh;

		expect(storage.statSync(changed).size).toBe(Buffer.byteLength("newer committed local content\n"));
		expect(storage.statSync(created).size).toBe(Buffer.byteLength("created during refresh\n"));
		expect(storage.existsSync(deleted)).toBe(false);
		expect(storage.existsSync(vanished)).toBe(false);
		expect(await storage.readText(peerCreated)).toBe("peer created\n");
		expect(storage.statSync(other).size).toBe(4);
		expect(await storage.readText(other)).toBe("old\n");
		expect(await storage.readText(changed)).toBe("newer committed local content\n");
	});

	it("coalesces readiness loads but never substitutes an older in-flight read for an explicit refresh", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "freshness", "session.jsonl");
		await db.seed(file, "old\n");
		const storage = await db.open();
		const gate = db.holdNext("metadata");
		const scope = { type: "path", path: file } as const;
		const first = storage.load(scope);
		await gate.started.promise;
		const second = storage.load(scope);
		await db.seed(file, "new peer version\n", 100);
		const fresh = storage.refresh(scope);
		gate.release.resolve();
		await Promise.all([first, second, fresh]);
		expect(storage.statSync(file).size).toBe(Buffer.byteLength("new peer version\n"));
		expect(storage.statSync(file).mtimeMs).toBe(100);
		expect(await storage.readText(file)).toBe("new peer version\n");
		expect(db.observations.map(read => read.representedContentBytes)).toEqual([
			4,
			Buffer.byteLength("new peer version\n"),
		]);
		await storage.load(scope);
		expect(db.observations).toHaveLength(2);
	});

	it("deletes unseen artifact descendants without touching a neighboring session", async () => {
		const db = await fixture();
		const file = `${dirs.dir.replaceAll(path.sep, "/")}/delete/session.jsonl`;
		const artifact = `${file.slice(0, -6)}/nested/draft.txt`;
		const rawPrefixAlias = `${file.slice(0, -6)}/../raw-prefix-alias.jsonl`;
		const neighbor = `${dirs.dir.replaceAll(path.sep, "/")}/delete/session-other.jsonl`;
		for (const key of [file, artifact, rawPrefixAlias, neighbor]) await db.seed(key, key);
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await storage.deleteSessionWithArtifacts(file);
		const rows = (await db.raw.unsafe("SELECT path FROM omp_session_files")) as Array<{ path: string }>;
		expect(rows.map(row => row.path)).toEqual([neighbor]);
		expect(storage.existsSync(artifact)).toBe(false);
		expect(await storage.readText(neighbor)).toBe(neighbor);
	});

	it("keeps local-first id/prefix/current.jsonl and recent continuation selection on scoped SDK storage", async () => {
		const db = await fixture();
		const root = getSessionsDir();
		const localDir = path.join(root, "local");
		const local = path.join(localDir, "current.jsonl");
		const foreign = path.join(root, "foreign", `2026-12-01T00-00-00-000Z_${localId}.jsonl`);
		await db.seed(local, sessionBody(localId, "local current wins"));
		await db.seed(foreign, sessionBody(localId, "foreign named copy"), 2);
		const storage = await db.open();
		const found = await resolveResumableSession(localId.slice(0, 12), dirs.cwd, localDir, storage);
		expect(found?.session.path).toBe(local);
		expect(found?.session.firstMessage).toBe("local current wins");
		expect(db.metadataPaths().every(file => file === local)).toBe(true);
		expect((await resolveResumableSession("foreign", dirs.cwd, localDir, storage))?.session).toBeUndefined();
		const global = await resolveResumableSession(localId, dirs.cwd, path.join(root, "empty"), storage, {
			allowGlobalFallback: true,
		});
		expect(global).toBeUndefined();

		const continuation = path.join(localDir, `2026-12-02T00-00-00-000Z_${peerId}.jsonl`);
		await db.seed(
			continuation,
			`${sessionBody(peerId, "local current wins", localId)}${JSON.stringify({
				type: "message",
				id: "new-turn",
				parentId: "user",
				timestamp: "2026-12-02T00:00:00.000Z",
				message: { role: "user", content: "continued conversation", timestamp: 2 },
			})}\n`,
			3,
		);
		await storage.refresh({ type: "directory", path: localDir });
		const continued = await SessionManager.continueRecent(dirs.cwd, localDir, storage);
		try {
			expect(continued.getSessionFile()).toBe(continuation);
		} finally {
			await continued.close();
		}
	});
});

describe("session manager on scoped storage", () => {
	it("appends a loaded session through its writer while a broader load is held", async () => {
		const db = await fixture();
		const directory = path.join(dirs.dir, "outer", "active");
		const file = path.join(directory, "current.jsonl");
		await db.seed(file, sessionBody(localId, "loaded session"));
		const storage = await db.open();
		const manager = await SessionManager.open(file, directory, storage, { suppressBreadcrumb: true });
		try {
			await manager.prepareStorage();
			manager.appendMessage({ role: "user", content: "turn before the broader load", timestamp: 2 });
			await manager.flush();
			const held = db.holdNext("keys");
			const broader = storage.load({ type: "directory", path: path.dirname(directory) });
			await held.started.promise;
			const published = db.publishedBodies.length;
			manager.appendMessage({ role: "user", content: "turn during the broader load", timestamp: 3 });
			await manager.flush();
			// The store received exactly the new turn as one line, not a whole transcript rewritten with it.
			const bodies = db.publishedBodies.slice(published);
			expect(bodies).toHaveLength(1);
			expect(bodies[0].endsWith("\n")).toBe(true);
			expect(
				bodies[0]
					.trimEnd()
					.split("\n")
					.map(line => JSON.parse(line)),
			).toEqual([
				expect.objectContaining({
					type: "message",
					message: expect.objectContaining({ role: "user", content: "turn during the broader load" }),
				}),
			]);
			expect(await rowContent(db.raw, file)).toContain("turn during the broader load");
			held.release.resolve();
			await broader;
		} finally {
			await manager.close();
		}
	});

	it("persists two same-tick appends while the session's directory load is held", async () => {
		const db = await fixture();
		const storage = await db.open();
		const directory = path.join(dirs.dir, "same-tick");
		const manager = SessionManager.create(dirs.cwd, directory, storage);
		try {
			await manager.ensureOnDisk();
			const held = db.holdNext("keys");
			// A directory load (a listing, say) is in flight; the gate holds its key read.
			const loading = storage.load({ type: "directory", path: directory });
			manager.appendMessage({ role: "user", content: "first same-tick turn", timestamp: 2 });
			manager.appendMessage({ role: "user", content: "second same-tick turn", timestamp: 3 });
			await held.started.promise;
			await manager.flush();
			const content = await rowContent(db.raw, manager.getSessionFile()!);
			expect(content).toContain("first same-tick turn");
			expect(content).toContain("second same-tick turn");
			held.release.resolve();
			await loading;
		} finally {
			await manager.close();
		}
	});

	it("starts a new in-memory session without loading any metadata", async () => {
		const db = await fixture();
		const manager = SessionManager.inMemory(dirs.cwd, await db.open());
		await manager.newSession();
		expect(db.observations).toEqual([]);
	});

	it("loads only the current directory for a new session given an empty directory", async () => {
		const db = await fixture();
		const storage = await db.open();
		const directory = path.join(dirs.dir, "kept-directory");
		const manager = SessionManager.create(dirs.cwd, directory, storage);
		try {
			await manager.newSession({ sessionDir: "" });
			expect(path.dirname(manager.getSessionFile()!)).toBe(directory);
			expect(storage.listFilesSync(directory, "*.jsonl")).toEqual([manager.getSessionFile()!]);
			expect(() => storage.listFilesSync(process.cwd(), "*")).toThrow(SessionIndexScopeError);
		} finally {
			await manager.close();
		}
	});

	it("keeps the session and its pending cwd fallback when loading the new directory fails", async () => {
		const db = await fixture();
		const storage = await db.open();
		const directory = path.join(dirs.dir, "before-fallback");
		const elsewhere = path.join(dirs.dir, "elsewhere");
		await fs.mkdir(elsewhere);
		const manager = SessionManager.create(dirs.cwd, directory, storage);
		try {
			manager.setCwdWithoutRelocation(elsewhere);
			const before = { file: manager.getSessionFile(), id: manager.getSessionId() };
			// Only the new session's directory read can fail: the current file's metadata is loaded.
			await storage.load({ type: "path", path: before.file! });
			await db.raw.unsafe("DROP TABLE omp_session_files");
			await expect(manager.newSession()).rejects.toThrow("no such table");
			expect({ dir: manager.getSessionDir(), file: manager.getSessionFile(), id: manager.getSessionId() }).toEqual({
				dir: directory,
				...before,
			});
			await db.raw.unsafe(SCHEMA);
			await manager.newSession();
			expect(manager.getSessionDir()).toBe(SessionManager.getDefaultSessionDir(elsewhere, undefined, storage));
		} finally {
			await manager.close();
		}
	});

	it("keeps the session, its pending cwd fallback and its write failure when loading a fork's directory fails", async () => {
		const db = await fixture();
		const storage = await db.open();
		const directory = path.join(dirs.dir, "before-fallback");
		const elsewhere = path.join(dirs.dir, "elsewhere");
		await fs.mkdir(elsewhere);
		const manager = SessionManager.create(dirs.cwd, directory, storage);
		try {
			manager.setCwdWithoutRelocation(elsewhere);
			// The store refuses the session's first publish, which latches the manager's write failure.
			await db.rejectPublishes("refused session publish");
			manager.appendMessage(assistant([{ type: "text", text: "turn the store refused" }]));
			const failure = await manager.flush().catch((error: unknown) => error);
			expect(failure).toMatchObject({ message: expect.stringContaining("refused session publish") });
			const before = { file: manager.getSessionFile(), id: manager.getSessionId() };
			// Only the fork's directory read can fail: the current file's metadata is loaded.
			await storage.load({ type: "path", path: before.file! });
			await db.raw.unsafe("DROP TABLE omp_session_files");
			await expect(manager.fork()).rejects.toThrow("no such table");
			expect({ dir: manager.getSessionDir(), file: manager.getSessionFile(), id: manager.getSessionId() }).toEqual({
				dir: directory,
				...before,
			});
			await expect(manager.flush()).rejects.toBe(failure);
			await db.raw.unsafe(SCHEMA);
			await manager.fork();
			expect(manager.getSessionDir()).toBe(SessionManager.getDefaultSessionDir(elsewhere, undefined, storage));
		} finally {
			await manager.close();
		}
	});
});

describe("subagent transcript consumers on a fresh scoped store", () => {
	function resetRegistry() {
		InternalUrlRouter.resetForTests();
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
	}
	beforeEach(resetRegistry);
	afterEach(resetRegistry);

	/** A stored root session with one stored subagent transcript beside it, none of it loaded yet. */
	async function storedSubagent() {
		const db = await fixture();
		const root = path.join(dirs.dir, "subagents", "root.jsonl");
		const worker = path.join(root.slice(0, -6), "Worker.jsonl");
		await db.seed(root, sessionBody(localId, "root turn"));
		await db.seed(worker, sessionBody(peerId, "stored worker turn"));
		return { db, root, worker, storage: await db.open() };
	}

	it("restores a stored subagent transcript for history://", async () => {
		const { root, storage } = await storedSubagent();
		const resource = await InternalUrlRouter.instance().resolve("history://Worker", {
			sessionFile: root,
			sessionStorage: storage,
		});
		expect(resource.content).toContain("stored worker turn");
	});

	it("collects a stored subagent transcript and its kill marker for export", async () => {
		const { db, root, worker, storage } = await storedSubagent();
		await db.seed(getAgentTombstonePath(worker), "");
		const collected = await collectSubSessions(root, { storage });
		expect(Object.keys(collected)).toEqual(["Worker"]);
		expect(collected.Worker.aborted).toBe(true);
		expect(collected.Worker.entries).toContainEqual(
			expect.objectContaining({ message: expect.objectContaining({ content: "stored worker turn" }) }),
		);
	});

	it("does not hand out a subagent output id a stored transcript already uses", async () => {
		const { root, storage } = await storedSubagent();
		const manager = new AgentOutputManager(() => root.slice(0, -6), { sessionStorage: storage });
		expect(await manager.allocate("Worker")).toBe("Worker-2");
	});
});

describe("legacy SessionStorageBackend compatibility", () => {
	it("loads the whole index once for synchronous callers and reloads on explicit scoped refresh", async () => {
		const memory = new MemorySessionStorage();
		const existing = path.join(dirs.dir, "legacy", "existing.jsonl");
		await memory.writeText(existing, "existing legacy session\n");
		let loads = 0;
		const backend: SessionStorageBackend = {
			init: async () => {},
			async loadIndex() {
				loads++;
				// Every file this fixture stores is a direct child of the one legacy directory.
				const files = memory.listFilesSync(path.dirname(existing), "*");
				return files.map(file => ({ path: file, ...memory.statSync(file) }));
			},
			readFull: file =>
				memory.readText(file).catch((error: unknown) => {
					if (isEnoent(error)) return null;
					throw error;
				}),
			readSlices: (file, head, tail) => memory.readTextSlices(file, head, tail),
			writeFull: (file, content) => memory.writeText(file, content),
			async append(file, line) {
				const writer = memory.openWriter(file);
				try {
					await writer.append(line);
				} finally {
					await writer.close();
				}
			},
			updateSessionTitle: (file, title) => memory.updateSessionTitle(file, title),
			truncate: file => memory.writeText(file, ""),
			remove: async files => {
				for (const file of files) await memory.unlink(file);
			},
			move: (source, destination) => memory.rename(source, destination),
		};
		const storage = new IndexedSessionStorage(backend, { scopedMetadata: true });
		await storage.initialize();
		expect(storage.statSync(existing).size).toBe(Buffer.byteLength("existing legacy session\n"));
		await storage.load({ type: "path", path: path.join(dirs.dir, "other", "missing") });
		await storage.load({ type: "directory", path: path.join(dirs.dir, "third") });
		const writer = storage.openWriter(existing);
		await writer.append("legacy append\n");
		await writer.close();
		expect(await memory.readText(existing)).toBe("existing legacy session\nlegacy append\n");
		expect(loads).toBe(1);
		await memory.writeText(existing, "peer changed legacy session\n");
		await storage.refresh({ type: "path", path: existing });
		expect(storage.statSync(existing).size).toBe(Buffer.byteLength("peer changed legacy session\n"));
		expect(loads).toBe(2);
	});
});
