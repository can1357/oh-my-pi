import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import type { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	listAllSessions,
	listAllSessionsForPicker,
	resolveExplicitSessionId,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { assistant, useTempAgentDir } from "../helpers/session-dirs-3";

const dirs = useTempAgentDir("omp-scoped-compatibility-");
const parentId = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
const childId = "019e84ed-b4cc-7000-9c87-5afe6df992c2";
const leftId = "019e84ed-b4cc-7000-9c87-5afe6df992c3";
const rightId = "019e84ed-b4cc-7000-9c87-5afe6df992c4";

function transcript(id: string, text: string, branchOf?: string): string {
	return `${JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp: "2026-12-01T00:00:00.000Z",
		cwd: dirs.cwd,
		...(branchOf ? { forkTrigger: "retry", forkedAt: null, branchOf } : {}),
	})}\n${JSON.stringify({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-12-01T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	})}\n`;
}

interface Engine {
	name: string;
	adapter?: SqlSessionStorageAdapter;
	url?: string;
}

// SQLite runs everywhere; the other engines run when their URL is set. Both PostgreSQL collations matter.
const engines: Engine[] = [
	{ name: "SQLite", adapter: "sqlite", url: "sqlite::memory:" },
	{ name: "PostgreSQL en_US.UTF-8", adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "PostgreSQL C", adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_C_URL },
	{ name: "MariaDB", adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ name: "Redis", url: process.env.OMP_TEST_REDIS_URL },
];

/** Every case uses real storage and removes only its own table or exact Redis keys. */
async function fixture(engine: Engine) {
	const tag = `omp_scope_${Bun.randomUUIDv7().replaceAll("-", "")}`;
	if (engine.adapter) {
		const client = new SQL(engine.url!);
		return {
			open: (scopedMetadata: boolean): Promise<IndexedSessionStorage> =>
				SqlSessionStorage.create({
					client,
					adapter: engine.adapter,
					table: tag,
					...(scopedMetadata ? { scopedMetadata: true } : {}),
				}),
			async close() {
				try {
					await client.unsafe(`DROP TABLE IF EXISTS ${tag}`);
				} finally {
					await client.end();
				}
			},
		};
	}
	const client = new RedisClient(engine.url!);
	const prefix = `${tag}:`;
	return {
		open: (scopedMetadata: boolean): Promise<IndexedSessionStorage> =>
			RedisSessionStorage.create({
				client,
				prefix,
				...(scopedMetadata ? { scopedMetadata: true } : {}),
			}),
		async close() {
			try {
				const keys = new Set<string>([`${prefix}meta`, `${prefix}title`]);
				let cursor = "0";
				do {
					const [next, batch] = await client.scan(cursor, "MATCH", `${prefix}file:*`, "COUNT", "500");
					cursor = next;
					for (const key of batch) keys.add(key);
				} while (cursor !== "0");
				await client.del(...keys);
			} finally {
				client.close();
			}
		},
	};
}

for (const engine of engines) {
	for (const scopedMetadata of [false, true]) {
		describe.skipIf(!engine.url)(
			`${engine.name}, ${scopedMetadata ? "explicit scoped opt-in" : "default eager API"}`,
			() => {
				it("persists synchronous create/append/flush/close and reopens the stored conversation", async () => {
					const f = await fixture(engine);
					try {
						const storage = await f.open(scopedMetadata);
						const directory = path.join(dirs.dir, "sync");
						const manager = SessionManager.create(dirs.cwd, directory, storage);
						try {
							manager.appendMessage(assistant([{ type: "text", text: "synchronous SDK turn" }]));
							await manager.flush();
						} finally {
							await manager.close();
						}
						const reopened = await SessionManager.open(
							manager.getSessionFile()!,
							directory,
							await f.open(scopedMetadata),
							{ suppressBreadcrumb: true },
						);
						try {
							expect(reopened.getSessionId()).toBe(manager.getSessionId());
							expect(reopened.getEntries()).toContainEqual(
								expect.objectContaining({
									message: expect.objectContaining({
										content: [{ type: "text", text: "synchronous SDK turn" }],
									}),
								}),
							);
						} finally {
							await reopened.close();
						}
					} finally {
						await f.close();
					}
				});

				it("makes a synchronously allocated header-only file readable by a new manager", async () => {
					const f = await fixture(engine);
					try {
						const storage = await f.open(scopedMetadata);
						const file = SessionManager.createEmptySessionFile(dirs.cwd, storage);
						await storage.drain();
						const reopened = await SessionManager.open(file, path.dirname(file), await f.open(scopedMetadata), {
							suppressBreadcrumb: true,
							throwIfMissing: true,
						});
						try {
							expect(reopened.getEntries()).toEqual([]);
							expect(reopened.isSessionConfirmedOnDisk()).toBe(true);
						} finally {
							await reopened.close();
						}
					} finally {
						await f.close();
					}
				});

				it("persists a synchronous branch after changing runtime cwd without preloading its new bucket", async () => {
					const f = await fixture(engine);
					try {
						const storage = await f.open(scopedMetadata);
						const source = path.join(dirs.dir, "source", "current.jsonl");
						const original = transcript(parentId, "source branch turn");
						await storage.writeText(source, original);
						const manager = await SessionManager.open(
							source,
							path.dirname(source),
							await f.open(scopedMetadata),
							{ suppressBreadcrumb: true },
						);
						try {
							manager.setCwdWithoutRelocation(dirs.cwd);
							const branch = manager.createBranchedSession("u1")!;
							await manager.flush();
							expect(path.dirname(branch)).toBe(
								SessionManager.getDefaultSessionDir(dirs.cwd, undefined, storage),
							);
							await storage.refresh();
							expect(await storage.readText(branch)).toContain("source branch turn");
							expect(await storage.readText(source)).toBe(original);
						} finally {
							await manager.close();
						}
					} finally {
						await f.close();
					}
				});

				it("keeps a sync-created lazy session writable after moveTo without inventing a stored source", async () => {
					const f = await fixture(engine);
					try {
						const storage = await f.open(scopedMetadata);
						const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "lazy-source"), storage);
						const source = manager.getSessionFile()!;
						const target = path.join(dirs.dir, "lazy-target");
						try {
							await manager.moveTo(dirs.cwd, target);
							manager.appendMessage(assistant([{ type: "text", text: "first turn after lazy move" }]));
							await manager.flush();
							expect(path.dirname(manager.getSessionFile()!)).toBe(target);
							expect(await storage.exists(source)).toBe(false);
							expect(await storage.readText(manager.getSessionFile()!)).toContain("first turn after lazy move");
						} finally {
							await manager.close();
						}
					} finally {
						await f.close();
					}
				});

				// moveTo renames local files only, so neither mode moves a transcript already stored in the backend.
				it("fails moving an already-stored session with ENOENT and keeps it and its draft at the source", async () => {
					const f = await fixture(engine);
					try {
						const storage = await f.open(scopedMetadata);
						const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "stored-source"), storage);
						try {
							manager.appendMessage(assistant([{ type: "text", text: "stored source must remain" }]));
							await manager.flush();
							await manager.saveDraft("source draft must remain");
							const source = manager.getSessionFile()!;
							const original = await storage.readText(source);
							const target = path.join(dirs.dir, "stored-target");
							await expect(manager.moveTo(dirs.cwd, target)).rejects.toMatchObject({ code: "ENOENT" });
							expect(manager.getSessionFile()).toBe(source);
							expect(await storage.readText(source)).toBe(original);
							expect(await storage.exists(path.join(target, path.basename(source)))).toBe(false);
							expect(await manager.consumeDraft()).toBe("source draft must remain");
						} finally {
							await manager.close();
						}
					} finally {
						await f.close();
					}
				});

				it("saves and consumes drafts and draft-only markers outside the loaded session directory", async () => {
					const f = await fixture(engine);
					try {
						const storage = await f.open(scopedMetadata);
						const directory = path.join(dirs.dir, "own-session");
						const outside = path.join(dirs.dir, "borrowed-artifacts");
						const artifacts = new ArtifactManager(path.join(outside, "local"), outside);
						const manager = SessionManager.create(dirs.cwd, directory, storage);
						manager.adoptArtifactManager(artifacts);
						try {
							await manager.saveDraft("draft outside session scope");
						} finally {
							await manager.close();
						}
						const readerStorage = await f.open(scopedMetadata);
						const reader = await SessionManager.open(manager.getSessionFile()!, directory, readerStorage, {
							suppressBreadcrumb: true,
						});
						reader.adoptArtifactManager(artifacts);
						try {
							expect(await reader.consumeDraft()).toBe("draft outside session scope");
						} finally {
							await reader.close();
						}
						expect(await readerStorage.exists(path.join(outside, "draft.txt"))).toBe(false);
						// Indexed stores deliberately skip opportunistic GC without an atomic delete predicate.
						expect(await readerStorage.exists(manager.getSessionFile()!)).toBe(true);
					} finally {
						await f.close();
					}
				});

				it("restores a snapshot into a fresh store and persists the next append instead of latching unknown metadata", async () => {
					const f = await fixture(engine);
					try {
						const first = SessionManager.create(
							dirs.cwd,
							path.join(dirs.dir, "snapshot"),
							await f.open(scopedMetadata),
						);
						try {
							first.appendMessage(assistant([{ type: "text", text: "before snapshot" }]));
							await first.flush();
						} finally {
							await first.close();
						}
						const snapshot = first.captureState();
						const storage = await f.open(scopedMetadata);
						const restored = SessionManager.create(dirs.cwd, path.join(dirs.dir, "unused"), storage);
						try {
							restored.restoreState(snapshot);
							restored.appendMessage(assistant([{ type: "text", text: "after snapshot restore" }]));
							await restored.flush();
							expect(restored.getSessionId()).toBe(first.getSessionId());
							const content = await storage.readText(first.getSessionFile()!);
							expect(content).toContain("before snapshot");
							expect(content).toContain("after snapshot restore");
						} finally {
							await restored.close();
						}
					} finally {
						await f.close();
					}
				});

				it("keeps store-only global listing, picker, global resume and collision answers unchanged", async () => {
					const f = await fixture(engine);
					try {
						const storage = await f.open(scopedMetadata);
						const root = getSessionsDir();
						const directory = path.join(root, "project");
						const file = path.join(directory, `saved_${parentId}.jsonl`);
						await storage.writeText(file, transcript(parentId, "remote-only session"));
						expect(
							(await SessionManager.list(dirs.cwd, directory, storage)).map(session => session.path),
						).toEqual([file]);
						expect(await listAllSessions(storage, root)).toEqual([]);
						expect(await (await listAllSessionsForPicker(storage, new Set(), root)).complete).toEqual([]);
						const empty = path.join(root, "empty");
						expect(
							await resolveResumableSession(parentId, dirs.cwd, empty, storage, { allowGlobalFallback: true }),
						).toBeUndefined();
						expect(
							await resolveExplicitSessionId(parentId, { sessionDir: empty, resume: "global" }, storage),
						).toBe("create");
					} finally {
						await f.close();
					}
				});

				it("keeps literal and suffix matching rather than interpreting arbitrary patterns as globs", async () => {
					const f = await fixture(engine);
					try {
						const writer = await f.open(scopedMetadata);
						const directory = path.join(dirs.dir, "patterns");
						for (const name of ["foo_id.jsonl", "x.jsonl", ".hidden.jsonl", "[x].jsonl"])
							await writer.writeText(path.join(directory, name), "body");
						const reader = await f.open(scopedMetadata);
						await reader.load({ type: "directory", path: directory });
						expect(reader.listFilesSync(directory, "*_id.jsonl")).toEqual([]);
						expect(reader.listFilesSync(directory, "[x].jsonl")).toEqual([path.join(directory, "[x].jsonl")]);
						expect(reader.listFilesSync(directory, "?.jsonl")).toEqual([]);
						expect(reader.listFilesSync(directory, "*.jsonl").sort()).toEqual(
							["foo_id.jsonl", "x.jsonl", ".hidden.jsonl", "[x].jsonl"]
								.map(name => path.join(directory, name))
								.sort(),
						);
					} finally {
						await f.close();
					}
				});

				if (engine.adapter) {
					it("retains stored alias order before canonical directory rows", async () => {
						const f = await fixture(engine);
						try {
							const writer = await f.open(scopedMetadata);
							const directory = path.join(dirs.dir, "order");
							const alias = `${directory}/child/../first.jsonl`;
							const canonical = `${directory}/second.jsonl`;
							await writer.writeText(alias, "first\n");
							await writer.writeText(canonical, "second\n");
							const reader = await f.open(scopedMetadata);
							await reader.load({ type: "directory", path: directory });
							expect(reader.listFilesSync(directory, "*.jsonl")).toEqual([alias, canonical]);
						} finally {
							await f.close();
						}
					});

					it("does not let an exact-path pre-read reorder the next directory listing", async () => {
						const f = await fixture(engine);
						try {
							const writer = await f.open(scopedMetadata);
							const directory = path.join(dirs.dir, "observed");
							const first = `${directory}/z.jsonl`,
								second = `${directory}/a.jsonl`;
							await writer.writeText(first, "first");
							await writer.writeText(second, "second");
							const reader = await f.open(scopedMetadata);
							await reader.readText(second);
							await reader.load({ type: "directory", path: directory });
							expect(reader.listFilesSync(directory, "*.jsonl")).toEqual(
								engine.adapter === "mysql" ? [second, first] : [first, second],
							);
						} finally {
							await f.close();
						}
					});

					it("selects the same automatic fork ancestor when two raw paths carry the parent id", async () => {
						const f = await fixture(engine);
						try {
							const storage = await f.open(scopedMetadata);
							const directory = path.join(dirs.dir, "origin");
							await storage.writeText(
								`${directory}/sub/../first-copy.jsonl`,
								transcript(parentId, "left parent", leftId),
							);
							await storage.writeText(
								`${directory}/second-copy.jsonl`,
								transcript(parentId, "right parent", rightId),
							);
							const current = `${directory}/current.jsonl`;
							await storage.writeText(current, transcript(childId, "child turn", parentId));
							const manager = await SessionManager.open(current, directory, await f.open(scopedMetadata), {
								suppressBreadcrumb: true,
							});
							try {
								expect(await manager.resolveBranchOrigin(null)).toEqual({
									forkedAt: null,
									branchOf: engine.adapter === "mysql" ? rightId : leftId,
								});
							} finally {
								await manager.close();
							}
						} finally {
							await f.close();
						}
					});
				}
			},
		);
	}
}
