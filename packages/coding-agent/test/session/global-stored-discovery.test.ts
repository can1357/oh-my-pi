/**
 * Sessions kept only in a session store (memory, SQL, Redis), never in a local transcript file, must be found by every
 * listing and lookup across projects: `listAllSessions`, the all-projects picker, the global fallback of resume by id
 * and its continuations, the cross-project check of an explicit id, RPC `open_session`, and ACP list/load/`/pin`
 * through a real `AcpAgent`, including what another store wrote after this one opened. Memory and SQLite always run;
 * PostgreSQL, MariaDB/MySQL and Redis run when `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and
 * `OMP_TEST_REDIS_URL` name a server. Each case uses a table or key prefix of its own. A gated backend drives
 * `IndexedSessionStorage` through overlapping metadata reloads, whose mixed refresh and reconcile calls serialize,
 * and through mutations that commit, fail or abandon publication on either side of a metadata application.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@oh-my-pi/pi-ai";
import type { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import {
	findRpcOpenSessionTarget,
	handleRpcSessionChange,
	openRpcSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	listAllSessions,
	listAllSessionsForPicker,
	resolveExplicitSessionId,
	resolveResumableSession,
	resolveResumeTarget,
	SessionIdError,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { loadPinnedSessionIds } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import {
	MemorySessionStorage,
	type SessionStorage,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, type SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { RedisClient, SQL } from "bun";
import { flush } from "../helpers/fake-clock";
import { closeTransport, sessionOver } from "../helpers/protocol-session";
import { assistant, useTempAgentDir } from "../helpers/session-dirs-3";
import {
	createTestRegistry,
	createTestSession,
	disposeTestSessions,
	type TestSession,
} from "../helpers/t-agent-session-7";

type BackendName = "memory" | "sqlite" | "postgres" | "mysql" | "redis";

const BACKENDS: ReadonlyArray<{ name: BackendName; url: string | undefined }> = [
	{ name: "memory", url: "memory" },
	{ name: "sqlite", url: "sqlite::memory:" },
	{ name: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL || undefined },
	{ name: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL || undefined },
	{ name: "redis", url: process.env.OMP_TEST_REDIS_URL || undefined },
];

const TIMEOUT_MS = 60_000;
const STAMP = "2026-12-01T00-00-00-000Z";
const WRITE_REFUSED = "the test store refused the write";
const INDEX_READ_FAILED = "the test store failed the metadata read";

// Listing.
const PRIVATE_ID = "019ea530-5e55-7000-8000-00000000a101";
const NEIGHBOR_ID = "019ea530-5e55-7000-8000-00000000a102";
const ALIAS_ID = "019ea530-5e55-7000-8000-00000000a103";
const NESTED_ID = "019ea530-5e55-7000-8000-00000000a104";
const ROOT_LEVEL_ID = "019ea530-5e55-7000-8000-00000000a105";
const CUSTOM_DIR_ID = "019ea530-5e55-7000-8000-00000000a106";
const LOCAL_FILE_ID = "019ea530-5e55-7000-8000-00000000a107";
const ROOT_CHILD_ID = "019ea530-5e55-7000-8000-00000000a108";
// Another store's writes after this one opened, and this store's own queued writes.
const MOVED_ID = "019ea530-5e55-7000-8000-00000000a201";
const REMOVED_ID = "019ea530-5e55-7000-8000-00000000a202";
const CREATED_ID = "019ea530-5e55-7000-8000-00000000a203";
const OWN_ID = "019ea530-5e55-7000-8000-00000000a204";
const REFUSED_ID = "019ea530-5e55-7000-8000-00000000a205";
// Resume: the first two share a prefix with a local and a cross-project match, the next two with two others.
const LOCAL_MATCH_ID = "019ea530-5e55-7000-8000-00000000b101";
const GLOBAL_MATCH_ID = "019ea530-5e55-7000-8000-00000000b102";
const OLDER_ID = "019ea530-5e55-7000-8000-00000000b201";
const NEWER_ID = "019ea530-5e55-7000-8000-00000000b202";
// No session carries it.
const UNSAVED_ID = "019ea530-5e55-7000-8000-00000000b401";
// Continuations.
const ORIGINAL_ID = "019ea530-5e55-7000-8000-00000000c101";
const CONTINUED_ID = "019ea530-5e55-7000-8000-00000000c102";
const REPLACED_ID = "019ea530-5e55-7000-8000-00000000c201";
const SUCCESSOR_ID = "019ea530-5e55-7000-8000-00000000c202";
// Explicit ids.
const TAKEN_ID = "019ea530-5e55-7000-8000-00000000d101";
const SHORTER_ID = "019ea530-5e55-7000-8000-00000000d201";
const SAVED_FILE_ID = "019ea530-5e55-7000-8000-00000000d301";
// Consumers.
const RPC_ID = "019ea530-5e55-7000-8000-00000000e101";
const THREAD_ORIGINAL_ID = "019ea530-5e55-7000-8000-00000000e201";
const THREAD_COPY_ID = "019ea530-5e55-7000-8000-00000000e202";
const ACP_ID = "019ea530-5e55-7000-8000-00000000f101";
const ACP_OTHER_ID = "019ea530-5e55-7000-8000-00000000f102";

interface IndexReadHold {
	captured: Promise<SqlSessionStorageResult>;
	release(): void;
}

interface BodyWriteHold {
	captured: Promise<void>;
	release(): void;
}

interface Store {
	/** The storage the sessions are saved through. */
	writer: SessionStorage;
	/** Another storage over the same rows, opened as another process opens it; the writer itself for memory. */
	reopen(): Promise<SessionStorage>;
	/** Make the backend reject every write of a session body while `refuse` holds (SQL and Redis only). */
	refuseWrites(refuse: boolean): void;
	/** Hold the next real SQL index result after its rows have been read. */
	holdNextIndexRead?(): IndexReadHold;
	/** Hold the next SQL body write before it reaches the real backend. */
	holdNextBodyWrite?(): BodyWriteHold;
	/** Actual SQL content queries or Redis GET/GETRANGE requests for this path. */
	bodyReads(path: string): number;
	/**
	 * Whole-index reads the backend was asked for so far, failed ones included (SQL `SELECT path, mtime_ms, …`, Redis
	 * `HGETALL <prefix>meta`).
	 */
	indexReads(): number;
	/** Make the backend's next whole-index read fail, once (SQL and Redis only). */
	failNextIndexRead(): void;
	close(): Promise<void>;
}

/**
 * `RedisSessionStorage`'s client surface over Bun's client; a refused write rejects its script. `onHgetall` sees the
 * key of every `HGETALL`; a throw rejects that `HGETALL`.
 */
function redisClient(
	raw: RedisClient,
	refused: () => boolean,
	onHgetall: (key: string) => void,
	onContentRead: (key: string) => void,
): RedisSessionStorageClient {
	return {
		send: (command, args) =>
			refused() && /OMP_(WRITE_FULL|APPEND)/.test(args[0] ?? "")
				? Promise.reject(new Error(WRITE_REFUSED))
				: raw.send(command, args),
		get: key => {
			onContentRead(key);
			return raw.get(key);
		},
		getrange: (key, start, end) => {
			onContentRead(key);
			return raw.getrange(key, start, end);
		},
		strlen: key => raw.strlen(key),
		set: (key, value) => raw.set(key, value),
		append: (key, value) => raw.append(key, value),
		del: (...keys) => raw.del(...keys),
		rename: (src, dst) => raw.rename(src, dst),
		scan: (cursor, ...args) => raw.scan(cursor, ...args),
		hset: (key, field, value) => raw.hset(key, field, value),
		hgetall: async key => {
			onHgetall(key);
			return raw.hgetall(key);
		},
		hdel: (key, ...fields) => raw.send("HDEL", [key, ...fields]),
	};
}

async function openStore(name: BackendName, url: string): Promise<Store> {
	if (name === "memory") {
		const memory = new MemorySessionStorage();
		return {
			writer: memory,
			reopen: async () => memory,
			refuseWrites: () => {},
			indexReads: () => 0,
			bodyReads: () => 0,
			failNextIndexRead: () => {},
			close: async () => {},
		};
	}
	const tag = `omp_global_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
	const opened: SessionStorage[] = [];
	const contentReads = new Map<string, number>();
	const readContent = (path: string): void => {
		contentReads.set(path, (contentReads.get(path) ?? 0) + 1);
	};
	const bodyReads = (path: string): number => contentReads.get(path) ?? 0;
	let refusing = false;
	const refuseWrites = (refuse: boolean): void => {
		refusing = refuse;
	};
	let indexReadCount = 0;
	let failingIndexReads = 0;
	const failNextIndexRead = (): void => {
		failingIndexReads++;
	};
	/** Counts a whole-index read and fails it when {@link Store.failNextIndexRead} asked for that. */
	const readIndex = (): void => {
		indexReadCount++;
		if (failingIndexReads === 0) return;
		failingIndexReads--;
		throw new Error(INDEX_READ_FAILED);
	};
	if (name === "redis") {
		const raw = new RedisClient(url);
		const client = redisClient(
			raw,
			() => refusing,
			key => {
				if (key === `${tag}:meta`) readIndex();
			},
			key => readContent(key.slice(`${tag}:file:`.length)),
		);
		const reopen = async (): Promise<SessionStorage> => {
			const storage = await RedisSessionStorage.create({ client, prefix: `${tag}:` });
			opened.push(storage);
			return storage;
		};
		const close = async (): Promise<void> => {
			await Promise.allSettled(opened.map(storage => storage.drain()));
			const keys = await raw.keys(`${tag}:*`);
			if (keys.length > 0) await raw.del(...keys);
			raw.close();
		};
		try {
			return {
				writer: await reopen(),
				reopen,
				refuseWrites,
				indexReads: () => indexReadCount,
				bodyReads,
				failNextIndexRead,
				close,
			};
		} catch (err) {
			await close();
			throw err;
		}
	}
	const raw = new SQL(url);
	const heldIndexReads: Array<(rows: SqlSessionStorageResult) => Promise<void>> = [];
	const releaseIndexReads = new Set<() => void>();
	const holdNextIndexRead = (): IndexReadHold => {
		const captured = Promise.withResolvers<SqlSessionStorageResult>();
		const gate = Promise.withResolvers<void>();
		const release = (): void => {
			gate.resolve();
			releaseIndexReads.delete(release);
		};
		releaseIndexReads.add(release);
		heldIndexReads.push(async rows => {
			captured.resolve(rows);
			await gate.promise;
		});
		return { captured: captured.promise, release };
	};
	const heldBodyWrites: Array<() => Promise<void>> = [];
	const releaseBodyWrites = new Set<() => void>();
	const holdNextBodyWrite = (): BodyWriteHold => {
		const captured = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const release = (): void => {
			gate.resolve();
			releaseBodyWrites.delete(release);
		};
		releaseBodyWrites.add(release);
		heldBodyWrites.push(async () => {
			captured.resolve();
			await gate.promise;
		});
		return { captured: captured.promise, release };
	};
	const run = async (executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) => {
		if (/^(INSERT|UPDATE) /.test(query) && query.includes("content")) {
			const hold = heldBodyWrites.shift();
			if (hold) await hold();
		}
		if (query.startsWith("SELECT content AS content") || query.includes(" AS head, ")) {
			const path = values?.at(-1);
			if (typeof path === "string") readContent(path);
		}
		if (refusing && /^(INSERT|UPDATE) /.test(query)) throw new Error(WRITE_REFUSED);
		const isIndexRead = query.startsWith("SELECT path, mtime_ms, ");
		if (isIndexRead) readIndex();
		const hold = isIndexRead ? heldIndexReads.shift() : undefined;
		const rows = await executor.unsafe(query, values);
		await hold?.(rows);
		return rows;
	};
	const client: SqlSessionStorageClient = {
		options: raw.options,
		unsafe: (query, values) => run(raw, query, values),
		transaction: callback =>
			raw.transaction(transaction => callback({ unsafe: (query, values) => run(transaction, query, values) })),
	};
	const adapter: SqlSessionStorageAdapter = name;
	const reopen = async (): Promise<SessionStorage> => {
		const storage = await SqlSessionStorage.create({ client, adapter, table: tag });
		opened.push(storage);
		return storage;
	};
	const close = async (): Promise<void> => {
		for (const release of releaseIndexReads) release();
		for (const release of releaseBodyWrites) release();
		await Promise.allSettled(opened.map(storage => storage.drain()));
		if (name !== "sqlite") await raw.unsafe(`DROP TABLE IF EXISTS ${tag}`).catch(() => undefined);
		await raw.end();
	};
	try {
		return {
			writer: await reopen(),
			reopen,
			refuseWrites,
			holdNextIndexRead,
			holdNextBodyWrite,
			bodyReads,
			indexReads: () => indexReadCount,
			failNextIndexRead,
			close,
		};
	} catch (err) {
		await close();
		throw err;
	}
}

function reply(text: string, timestamp = Date.now()): AssistantMessage {
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return assistant([{ type: "text", text }], { usage, timestamp });
}

/**
 * Saves one answered turn under `sessionId` in `sessionDir` through `store`, as another process would. The question
 * is saved as given: a plain string, or content blocks.
 */
async function save(
	store: SessionStorage,
	where: { cwd: string; sessionDir: string },
	sessionId: string,
	question: UserMessage["content"],
	answer: string,
): Promise<string> {
	const manager = SessionManager.create(where.cwd, where.sessionDir, store, { sessionId });
	manager.appendMessage({ role: "user", content: question, timestamp: Date.now() });
	manager.appendMessage(reply(answer));
	await manager.flush();
	await manager.close();
	await store.drain();
	return manager.getSessionFile()!;
}

/** A raw transcript: the header, then each turn as a message entry parented on the one before. */
function transcript(
	header: { id: string; cwd: string; timestamp: string; continuationOf?: string },
	turns: ReadonlyArray<{ id: string; text: string; at: string; role: "user" | "assistant" }>,
): string {
	let parentId: string | null = null;
	let body = `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, ...header })}\n`;
	for (const turn of turns) {
		const timestamp = Date.parse(turn.at);
		const user = { role: "user", content: turn.text, timestamp };
		const message = turn.role === "user" ? user : reply(turn.text, timestamp);
		body += `${JSON.stringify({ type: "message", id: turn.id, parentId, timestamp: turn.at, message })}\n`;
		parentId = turn.id;
	}
	return body;
}

/** A raw transcript of one answered turn. */
function answered(id: string, cwd: string, question: string, answer: string): string {
	const at = "2026-12-01T00:00:00.000Z";
	return transcript({ id, cwd, timestamp: at }, [
		{ id: "u1", text: question, at, role: "user" },
		{ id: "a1", text: answer, at, role: "assistant" },
	]);
}

const fileName = (stamp: string, sessionId: string): string => `${stamp}_${sessionId}.jsonl`;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const part of content) {
		if (part && typeof part === "object" && "text" in part && typeof part.text === "string") text += part.text;
	}
	return text;
}

const idsOf = (sessions: ReadonlyArray<{ id: string }>): string[] => sessions.map(session => session.id).sort();

/** The text of each message, `""` for one without content. */
const textsOf = (messages: readonly AgentMessage[]): string[] =>
	messages.map(message => ("content" in message ? textOf(message.content) : ""));

/** Real ACP agent and transport, shared by listing-only and load/turn tests. */
async function connectAcp(storage: SessionStorage) {
	const registry = createTestRegistry();
	const created: TestSession[] = [];
	const factory = async (cwd: string) => {
		const opened = createTestSession({
			sessionManager: SessionManager.create(cwd, undefined, storage),
			registry,
			responses: [{ content: ["acp follow-up answer"], stopReason: "stop" }],
		});
		created.push(opened);
		return opened.session;
	};
	const updates: SessionNotification[] = [];
	const client: Client = {
		requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
		sessionUpdate: async notification => {
			updates.push(notification);
		},
		extNotification: async () => {},
	};
	const clientToAgent = new TransformStream();
	const agentToClient = new TransformStream();
	const connection = new ClientSideConnection(() => client, {
		writable: clientToAgent.writable,
		readable: agentToClient.readable,
	});
	let agent: AcpAgent | undefined;
	const server = createAcpConnection(
		{ writable: agentToClient.writable, readable: clientToAgent.readable },
		factory,
		undefined,
		acp => {
			agent = acp;
		},
		{ sessionStorage: storage },
	);
	const close = async (): Promise<void> => {
		await agent?.dispose();
		await closeTransport(clientToAgent.writable);
		await closeTransport(agentToClient.writable);
		await Promise.allSettled([connection.closed, server.closed]);
	};
	try {
		await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
		if (!agent) throw new Error("Expected the ACP agent");
		return { connection, agent, created, updates, close };
	} catch (err) {
		await close();
		throw err;
	}
}

describe("raw stored session directories across cwd changes", () => {
	const dirs = useTempAgentDir("omp-raw-key-cwd-");
	for (const adopt of [false, true]) {
		it(
			`keeps new and forked sessions discoverable after a raw-key cwd change (adopt=${adopt})`,
			async () => {
				const child = Bun.spawn(
					[
						process.execPath,
						path.join(import.meta.dir, "../fixtures/raw-key-cwd-agent.ts"),
						dirs.dir,
						String(adopt),
					],
					{
						cwd: dirs.cwd,
						env: { ...process.env, PI_CODING_AGENT_DIR: dirs.dir },
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				try {
					const [status, output, error] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					expect(status, error).toBe(0);
					const observed: {
						adoptedKey: string;
						raw: string;
						adoptedCwd: string;
						recordedCwd: string;
						forkMessages: string[] | null;
						freshMessages: string[] | null;
						rawMessages: string[];
						siblingBody: string;
						expectedSiblingBody: string;
					} = JSON.parse(output);
					expect(observed.forkMessages !== null).toBe(true);
					expect(observed.forkMessages).toEqual(["raw question", "raw follow-up"]);
					expect(observed.freshMessages).toEqual(["new question"]);
					expect(observed.adoptedKey).toBe(observed.raw);
					expect(observed.adoptedCwd).toBe(observed.recordedCwd);
					expect(observed.rawMessages).toEqual(["raw question", "raw follow-up"]);
					expect(observed.siblingBody).toBe(observed.expectedSiblingBody);
				} finally {
					child.kill();
					await child.exited;
				}
			},
			TIMEOUT_MS,
		);
	}
});

for (const { name: backend, url } of BACKENDS) {
	describe.skipIf(!url)(`sessions kept only in a ${backend} store, across projects`, () => {
		const dirs = useTempAgentDir(`omp-global-stored-${backend}-`);
		let store: Store;
		let root = "";
		let projectA = { cwd: "", sessionDir: "" };
		let projectB = { cwd: "", sessionDir: "" };
		let projectC = { cwd: "", sessionDir: "" };

		beforeEach(async () => {
			store = await openStore(backend, url ?? "");
			root = getSessionsDir();
			const cwdB = path.join(dirs.dir, "project-b");
			const cwdC = path.join(dirs.dir, "project-c");
			await fs.mkdir(cwdB, { recursive: true });
			await fs.mkdir(cwdC, { recursive: true });
			projectA = { cwd: dirs.cwd, sessionDir: sessionDirForCwd(dirs.cwd) };
			projectB = { cwd: cwdB, sessionDir: sessionDirForCwd(cwdB) };
			projectC = { cwd: cwdC, sessionDir: sessionDirForCwd(cwdC) };
		});

		afterEach(async () => {
			setSystemTime();
			store.refuseWrites(false);
			await disposeTestSessions();
			await store.close();
		});

		/** Whole-index reads the backend is asked for while `lookup` runs. */
		const indexReadsDuring = async (lookup: () => Promise<unknown>): Promise<number> => {
			const before = store.indexReads();
			await lookup();
			return store.indexReads() - before;
		};

		it(
			"lists a stored-only session in every cross-project listing, by the bucket rule of its raw key",
			async () => {
				const sep = path.sep;
				const privateKey = await save(store.writer, projectB, PRIVATE_ID, "private question", "private answer");
				await save(store.writer, projectA, NEIGHBOR_ID, "neighbor question", "neighbor answer");
				// A raw spelling lists in the bucket its directory resolves to, under the key as stored.
				const aliasKey = [root, "-alias-bucket", "sub", "..", fileName(STAMP, ALIAS_ID)].join(sep);
				await store.writer.writeText(aliasKey, answered(ALIAS_ID, "/alias", "alias question", "alias answer"));
				// Below a bucket (a subagent transcript in a session's artifact directory), directly in the root, in that
				// session's artifact directory, and in a custom directory outside it: none is a project bucket's session.
				const looseKey = [root, fileName(STAMP, ROOT_LEVEL_ID)].join(sep);
				const outside: Array<[string, string]> = [
					[NESTED_ID, [privateKey.slice(0, -".jsonl".length), fileName(STAMP, NESTED_ID)].join(sep)],
					[ROOT_LEVEL_ID, looseKey],
					[ROOT_CHILD_ID, [looseKey.slice(0, -".jsonl".length), fileName(STAMP, ROOT_CHILD_ID)].join(sep)],
					[CUSTOM_DIR_ID, path.join(dirs.dir, "custom", "thread", fileName(STAMP, CUSTOM_DIR_ID))],
				];
				for (const [id, key] of outside) {
					await store.writer.writeText(key, answered(id, "/x", "question", "answer"));
				}
				// A local transcript file is not the store's session: the store cannot open it.
				const localFile = path.join(projectA.sessionDir, fileName(STAMP, LOCAL_FILE_ID));
				await Bun.write(localFile, answered(LOCAL_FILE_ID, projectA.cwd, "on disk", "answer"));
				const reader = await store.reopen();
				const expected = [PRIVATE_ID, NEIGHBOR_ID, ALIAS_ID];

				const listed = await listAllSessions(reader, root);
				expect(idsOf(listed)).toEqual(expected);
				expect(listed.find(session => session.id === PRIVATE_ID)).toMatchObject({
					path: privateKey,
					cwd: path.resolve(projectB.cwd),
					firstMessage: "private question",
					assistantTurns: 1,
					status: "complete",
				});
				expect(listed.find(session => session.id === ALIAS_ID)).toMatchObject({
					path: aliasKey,
					firstMessage: "alias question",
				});

				const rows = await (await listAllSessionsForPicker(reader, new Set())).complete;
				expect(idsOf(rows)).toEqual(expected);
				expect(rows.find(session => session.id === PRIVATE_ID)?.firstMessage).toBe("private question");
				// The same directory given by name is a root of its own, whose loose transcripts belong to the listing.
				const named = await (await listAllSessionsForPicker(reader, new Set(), root)).complete;
				expect(idsOf(named)).toEqual([...expected, ROOT_LEVEL_ID]);

				// The SessionManager wrappers read the managed sessions root.
				expect(idsOf(await SessionManager.listAll(reader))).toEqual(expected);
				expect(idsOf(await (await SessionManager.listAllForPicker(reader)).complete)).toEqual(expected);
			},
			TIMEOUT_MS,
		);

		for (const sibling of [false, true]) {
			it(
				`opens a listed raw stored key without creating an absolute alias or changing its sibling (sibling=${sibling})`,
				async () => {
					const bucket = path.relative(process.cwd(), path.join(root, "-raw-open-bucket"));
					const raw = [bucket, "sub", "..", "raw.jsonl"].join(path.sep);
					const absolute = path.resolve(raw);
					await store.writer.writeText(raw, answered(RPC_ID, projectA.cwd, "raw question", "raw answer"));
					const siblingBody = answered(NEIGHBOR_ID, projectA.cwd, "absolute question", "absolute answer");
					if (sibling) await store.writer.writeText(absolute, siblingBody);
					const reader = await store.reopen();
					const listed = (await listAllSessions(reader, root)).find(session => session.id === RPC_ID);
					expect(listed?.path).toBe(raw);
					const manager = SessionManager.create(projectA.cwd, undefined, reader);
					if (sibling) await manager.setSessionFile(absolute);
					const { session } = createTestSession({ sessionManager: manager });
					const target = await findRpcOpenSessionTarget(session, { sessionId: RPC_ID }, reader);
					const opened = await openRpcSession(session, target);
					expect(session.sessionFile).toBe(raw);
					expect(opened).toMatchObject({ cancelled: false, resumed: true, sessionId: RPC_ID, sessionFile: raw });
					expect(textsOf(session.messages)).toEqual(["raw question", "raw answer"]);
					manager.appendMessage({ role: "user", content: "raw follow-up", timestamp: Date.now() });
					await manager.flush();
					await reader.drain();
					expect(await reader.readText(raw)).toContain("raw follow-up");
					expect(reader.existsSync(absolute)).toBe(sibling);
					if (sibling) expect(await reader.readText(absolute)).toBe(siblingBody);
					// Static open must retain the same key when it passes a preloaded transcript to the manager.
					const reopened = await SessionManager.open(raw, undefined, reader);
					try {
						expect(reopened.getSessionFile()).toBe(raw);
						expect(textsOf(reopened.buildSessionContext().messages)).toEqual([
							"raw question",
							"raw answer",
							"raw follow-up",
						]);
					} finally {
						await reopened.close();
					}
				},
				TIMEOUT_MS,
			);
		}

		it(
			"keeps a preloaded raw transcript bound to its selected key after a peer deletes that row",
			async () => {
				const bucket = path.relative(process.cwd(), path.join(root, "-raw-preloaded-bucket"));
				const raw = [bucket, "sub", "..", "preloaded.jsonl"].join(path.sep);
				const absolute = path.resolve(raw);
				await store.writer.writeText(raw, answered(RPC_ID, projectA.cwd, "raw question", "raw answer"));
				const siblingBody = answered(NEIGHBOR_ID, projectA.cwd, "absolute question", "absolute answer");
				await store.writer.writeText(absolute, siblingBody);
				const reader = await store.reopen();
				const captured = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const readText = reader.readText.bind(reader);
				let held = false;
				const read = vi.spyOn(reader, "readText").mockImplementation(async key => {
					const content = await readText(key);
					if (key === raw && !held) {
						held = true;
						captured.resolve();
						await release.promise;
					}
					return content;
				});
				const opening = SessionManager.open(raw, undefined, reader);
				let manager: SessionManager | undefined;
				try {
					await captured.promise;
					await store.writer.unlink(raw);
					await store.writer.drain();
					await reader.reconcile?.();
					expect(reader.existsSync(raw)).toBe(false);
					release.resolve();
					manager = await opening;
					expect(manager.getSessionFile()).toBe(raw);
					expect(manager.getSessionId()).toBe(RPC_ID);
					expect(textsOf(manager.buildSessionContext().messages)).toEqual(["raw question", "raw answer"]);
				} finally {
					release.resolve();
					read.mockRestore();
					await (manager ?? (await opening)).close();
				}
				expect(await reader.readText(absolute)).toBe(siblingBody);
				expect(reader.existsSync(raw)).toBe(false);
			},
			TIMEOUT_MS,
		);

		it(
			"opens only the raw key's continuation when its absolute sibling has another conversation",
			async () => {
				const bucket = path.relative(process.cwd(), path.join(root, "-raw-continuation-bucket"));
				const raw = [bucket, "sub", "..", fileName(STAMP, ORIGINAL_ID)].join(path.sep);
				const copy = [bucket, "sub", "..", fileName("2026-12-01T01-00-00-000Z", CONTINUED_ID)].join(path.sep);
				const ancestor = [bucket, "sub", "..", fileName(STAMP, ACP_ID)].join(path.sep);
				const absolute = path.resolve(raw);
				const absoluteCopy = path.resolve(copy);
				const first = [
					{ id: "raw-u1", text: "raw question", at: "2026-12-01T00:00:01.000Z", role: "user" },
					{ id: "raw-a1", text: "raw answer", at: "2026-12-01T00:00:02.000Z", role: "assistant" },
				] as const;
				const continued = [
					...first,
					{ id: "raw-u2", text: "raw child question", at: "2026-12-01T02:00:00.000Z", role: "user" },
					{ id: "raw-a2", text: "raw child answer", at: "2026-12-01T02:00:01.000Z", role: "assistant" },
				] as const;
				const siblingBody = answered(NEIGHBOR_ID, projectA.cwd, "absolute question", "absolute answer");
				const siblingCopyBody = transcript(
					{
						id: SUCCESSOR_ID,
						cwd: projectA.cwd,
						timestamp: "2026-12-01T01:00:00.000Z",
						continuationOf: NEIGHBOR_ID,
					},
					[
						{ id: "u1", text: "absolute question", at: "2026-12-01T00:00:00.000Z", role: "user" },
						{ id: "a1", text: "absolute answer", at: "2026-12-01T00:00:00.000Z", role: "assistant" },
						{ id: "u2", text: "absolute child", at: "2026-12-01T04:00:00.000Z", role: "user" },
					],
				);
				const ancestorHeader = { id: ACP_ID, cwd: projectA.cwd, timestamp: "2026-12-01T00:00:00.000Z" };
				const originalHeader = {
					id: ORIGINAL_ID,
					cwd: projectA.cwd,
					timestamp: "2026-12-01T00:00:00.000Z",
					continuationOf: ACP_ID,
				};
				const copyBody = transcript(
					{
						id: CONTINUED_ID,
						cwd: projectA.cwd,
						timestamp: "2026-12-01T01:00:00.000Z",
						continuationOf: ORIGINAL_ID,
					},
					continued,
				);
				// ID and directory selection both start at the raw original, not its filename-matching sibling.
				setSystemTime(new Date("2026-12-10T00:00:00.000Z"));
				await store.writer.writeText(ancestor, transcript(ancestorHeader, first));
				setSystemTime(new Date("2026-12-10T00:01:00.000Z"));
				await store.writer.writeText(absolute, siblingBody);
				setSystemTime(new Date("2026-12-10T00:02:00.000Z"));
				await store.writer.writeText(absoluteCopy, siblingCopyBody);
				setSystemTime(new Date("2026-12-10T00:03:00.000Z"));
				await store.writer.writeText(copy, copyBody);
				setSystemTime(new Date("2026-12-10T00:04:00.000Z"));
				await store.writer.writeText(raw, transcript(originalHeader, first));
				const reader = await store.reopen();
				const manager = SessionManager.create(projectA.cwd, undefined, reader);
				const { session } = createTestSession({ sessionManager: manager });
				const byId = await findRpcOpenSessionTarget(session, { sessionId: ORIGINAL_ID }, reader);
				expect(byId.resume).toBe(copy);
				expect(await openRpcSession(session, byId)).toMatchObject({ cancelled: false, sessionFile: copy });
				expect(textsOf(session.messages)).toEqual([
					"raw question",
					"raw answer",
					"raw child question",
					"raw child answer",
				]);
				// Opening records activation on the child; make the raw original the directory's pick again.
				setSystemTime(new Date("2026-12-10T00:04:30.000Z"));
				await store.writer.writeText(raw, transcript(originalHeader, first));
				const byDirectory = await findRpcOpenSessionTarget(session, { sessionDir: path.dirname(absolute) }, reader);
				expect(byDirectory.resume).toBe(copy);
				expect(byDirectory.alreadyOpen).toBe(true);
				// The raw ancestor then goes on without its children. Keep the original's file newest:
				// directory continuation must read its generated-name parent under that parent's raw key.
				setSystemTime(new Date("2026-12-10T00:05:00.000Z"));
				await store.writer.writeText(
					ancestor,
					transcript(ancestorHeader, [
						...first,
						{ id: "raw-u3", text: "raw original went on", at: "2026-12-01T05:00:00.000Z", role: "user" },
						{ id: "raw-a3", text: "raw original answer", at: "2026-12-01T05:00:01.000Z", role: "assistant" },
					]),
				);
				setSystemTime(new Date("2026-12-10T00:06:00.000Z"));
				await store.writer.writeText(raw, transcript(originalHeader, first));
				const backToParent = await findRpcOpenSessionTarget(
					session,
					{ sessionDir: path.dirname(absolute) },
					reader,
				);
				expect(backToParent.resume).toBe(ancestor);
				expect(await openRpcSession(session, backToParent)).toMatchObject({
					cancelled: false,
					sessionFile: ancestor,
				});
				expect(textsOf(session.messages)).toEqual([
					"raw question",
					"raw answer",
					"raw original went on",
					"raw original answer",
				]);
				await manager.flush();
				await reader.drain();
				expect(await reader.readText(absolute)).toBe(siblingBody);
				expect(await reader.readText(absoluteCopy)).toBe(siblingCopyBody);
				expect(reader.existsSync(path.resolve(ancestor))).toBe(false);
			},
			TIMEOUT_MS,
		);

		it(
			"opens an absolute sibling by id after the active raw key's stored row is deleted",
			async () => {
				const bucket = path.relative(process.cwd(), path.join(root, "-raw-current-bucket"));
				const raw = [bucket, "sub", "..", "current.jsonl"].join(path.sep);
				const absolute = path.resolve(raw);
				await store.writer.writeText(raw, answered(OWN_ID, projectA.cwd, "raw question", "raw answer"));
				await store.writer.writeText(
					absolute,
					answered(CREATED_ID, projectA.cwd, "absolute question", "absolute answer"),
				);
				const reader = await store.reopen();
				const manager = SessionManager.create(projectA.cwd, undefined, reader);
				const { session } = createTestSession({ sessionManager: manager });
				const rawTarget = await findRpcOpenSessionTarget(session, { sessionId: OWN_ID }, reader);
				expect(await openRpcSession(session, rawTarget)).toMatchObject({ cancelled: false, sessionFile: raw });
				expect(textsOf(session.messages)).toEqual(["raw question", "raw answer"]);
				await manager.flush();
				await reader.drain();
				// Another process deletes the active raw row; its absolute spelling still names a different session.
				await store.writer.unlink(raw);
				await store.writer.drain();
				// The current key is read before the lookup reconciles: make this view miss the row first.
				await reader.reconcile?.();
				expect(reader.existsSync(raw)).toBe(false);
				const target = await findRpcOpenSessionTarget(session, { sessionId: CREATED_ID }, reader);
				expect(target.resume).toBe(absolute);
				expect(target.alreadyOpen).toBe(false);
				expect(await openRpcSession(session, target)).toMatchObject({
					cancelled: false,
					resumed: true,
					sessionId: CREATED_ID,
					sessionFile: absolute,
				});
				expect(textsOf(session.messages)).toEqual(["absolute question", "absolute answer"]);
			},
			TIMEOUT_MS,
		);

		it(
			"refuses an indexed target from another cwd before aborting the real AgentSession turn",
			async () => {
				const reader = await store.reopen();
				const saved = await save(store.writer, projectB, RPC_ID, "other question", "other answer");
				const manager = SessionManager.create(projectA.cwd, undefined, reader);
				const reached = Promise.withResolvers<void>();
				let signal: AbortSignal | undefined;
				const { session } = createTestSession({
					sessionManager: manager,
					mock: {
						handler: (_context, options) => {
							signal = options?.signal;
							reached.resolve();
							return { content: ["running answer"], delayMs: 600_000 };
						},
					},
				});
				const previousId = manager.getSessionId();
				const previousFile = session.sessionFile;
				const admitted = Promise.withResolvers<void>();
				const unsubscribe = session.subscribe(event => {
					if (event.type === "message_end" && event.message.role === "user") admitted.resolve();
				});
				const turn = session.prompt("keep answering");
				try {
					await Promise.all([reached.promise, admitted.promise]);
					const previousMessages = [...session.messages];
					const target = await findRpcOpenSessionTarget(session, { sessionId: RPC_ID }, reader);
					expect(target.resume).toBe(saved);
					expect(await openRpcSession(session, target)).toMatchObject({ cancelled: true, resumed: false });
					expect(session.isStreaming).toBe(true);
					expect(signal?.aborted).toBe(false);
					expect(manager.getSessionId()).toBe(previousId);
					expect(session.sessionFile).toBe(previousFile);
					expect(session.messages).toEqual(previousMessages);
				} finally {
					unsubscribe();
					await session.abort();
					await turn;
				}
			},
			TIMEOUT_MS,
		);

		it(
			"lists what another store created, moved or deleted after this one opened, and this one's queued write",
			async () => {
				const moving = await save(store.writer, projectB, MOVED_ID, "moved question", "moved answer");
				const removing = await save(store.writer, projectB, REMOVED_ID, "removed question", "removed answer");
				const reader = await store.reopen();
				// Another process, after the reader opened: a new session, one moved to another project, one deleted.
				const created = await save(store.writer, projectB, CREATED_ID, "created question", "created answer");
				const moved = path.join(projectC.sessionDir, path.basename(moving));
				await store.writer.rename(moving, moved);
				await store.writer.unlink(removing);
				await store.writer.drain();
				// The reader's own write, queued and not yet confirmed when it lists.
				const own = path.join(projectA.sessionDir, fileName(STAMP, OWN_ID));
				reader.writeTextSync(own, answered(OWN_ID, projectA.cwd, "own question", "own answer"));

				const listed = await listAllSessions(reader, root);
				expect(idsOf(listed)).toEqual([MOVED_ID, CREATED_ID, OWN_ID]);
				expect(listed.find(session => session.id === MOVED_ID)?.path).toBe(moved);
				expect(listed.find(session => session.id === CREATED_ID)?.path).toBe(created);
				const rows = await (await listAllSessionsForPicker(reader, new Set(), root)).complete;
				expect(idsOf(rows)).toEqual([MOVED_ID, CREATED_ID, OWN_ID]);

				const cwd = projectA.cwd;
				expect(await resolveResumableSession(MOVED_ID, cwd, undefined, reader)).toMatchObject({
					scope: "global",
					session: { path: moved, firstMessage: "moved question" },
				});
				expect(await resolveResumableSession(REMOVED_ID, cwd, undefined, reader)).toBeUndefined();
				const createdId = resolveExplicitSessionId(CREATED_ID, { resume: "never" }, reader);
				await expect(createdId).rejects.toThrow(SessionIdError);
				expect(await resolveExplicitSessionId(REMOVED_ID, { resume: "never" }, reader)).toBe("create");
				await reader.drain();
			},
			TIMEOUT_MS,
		);

		it.skipIf(backend === "memory")(
			"leaves this store's failed queued write for its own drain to report after a cross-project listing",
			async () => {
				const refused = path.join(projectA.sessionDir, fileName(STAMP, REFUSED_ID));
				store.refuseWrites(true);
				store.writer.writeTextSync(refused, answered(REFUSED_ID, projectA.cwd, "refused question", "answer"));
				expect(idsOf(await listAllSessions(store.writer, root))).toEqual([]);
				await expect(store.writer.drain()).rejects.toThrow(WRITE_REFUSED);
			},
			TIMEOUT_MS,
		);

		it.skipIf(backend === "memory" || backend === "redis")(
			"omits a peer-deleted path when overlapping listings first apply a changed SQL snapshot",
			async () => {
				const saved = await save(store.writer, projectB, REMOVED_ID, "row0 question", "row0 answer");
				const reader = await store.reopen();
				const row0Size = reader.statSync(saved).size;
				const row1 = answered(REMOVED_ID, projectB.cwd, "row1 has a longer question", "row1 answer");
				await store.writer.writeText(saved, row1);
				await store.writer.updateSessionTitle(saved, {
					title: "row1 title",
					source: "user",
					updatedAt: "2026-12-03T01:00:00.000Z",
				});
				expect(reader.statSync(saved).size).toBe(row0Size);

				const olderRead = store.holdNextIndexRead!();
				const older = reader.listBucketFiles!(root, "*.jsonl");
				let newerRead: IndexReadHold | undefined;
				let newer: Promise<string[]> | undefined;
				try {
					expect(await olderRead.captured).toEqual(
						expect.arrayContaining([expect.objectContaining({ path: saved, title: "row1 title" })]),
					);
					await store.writer.unlink(saved);
					newerRead = store.holdNextIndexRead!();
					newer = reader.listBucketFiles!(root, "*.jsonl");
					// The second read may start now or wait for serialization. It must apply after the older read.
					olderRead.release();
					expect(await older).toEqual([saved]);
					expect(reader.statSync(saved).size).toBe(Buffer.byteLength(row1));
					// Its SQL result is held too, so the older reload really changes the cached row before it applies.
					expect(await newerRead.captured).toHaveLength(0);
					newerRead.release();
					expect(await newer).toEqual([]);
					expect(reader.existsSync(saved)).toBe(false);
				} finally {
					olderRead.release();
					newerRead?.release();
					await Promise.allSettled([older, ...(newer ? [newer] : [])]);
				}
			},
			TIMEOUT_MS,
		);

		it.skipIf(backend === "memory" || backend === "redis")(
			"keeps local writes and removals that commit while a SQL listing snapshot is held",
			async () => {
				const updating = await save(store.writer, projectB, MOVED_ID, "old question", "old answer");
				const removing = await save(store.writer, projectB, REMOVED_ID, "removed question", "answer");
				const reader = await store.reopen();
				const held = store.holdNextIndexRead!();
				const listing = reader.listBucketFiles!(root, "*.jsonl");
				try {
					expect(await held.captured).toHaveLength(2);
					const body = answered(MOVED_ID, projectB.cwd, "new and longer question", "new answer");
					await reader.writeText(updating, body);
					await reader.updateSessionTitle(updating, {
						title: "locally committed title",
						source: "user",
						updatedAt: "2026-12-03T02:00:00.000Z",
					});
					await reader.unlink(removing);
					const created = path.join(projectA.sessionDir, fileName(STAMP, OWN_ID));
					await reader.writeText(created, answered(OWN_ID, projectA.cwd, "created during read", "answer"));
					// All optimistic frames have settled before the stale SQL rows return.
					await reader.drain();
					held.release();
					expect((await listing).sort()).toEqual([updating, created].sort());
					expect(reader.statSync(updating).size).toBe(Buffer.byteLength(body));
					expect(await reader.readText(updating)).toContain("locally committed title");
					expect(reader.existsSync(removing)).toBe(false);
					expect(reader.existsConfirmedSync!(created)).toBe(true);
				} finally {
					held.release();
					await Promise.allSettled([listing]);
				}
			},
			TIMEOUT_MS,
		);

		it.skipIf(backend === "memory" || backend === "redis")(
			"lists a peer's session after this store's conflicting create of it rolls back while a SQL listing snapshot is held",
			async () => {
				const reader = await store.reopen();
				// Another process saves the session after the reader opened, so only the held read carries its row.
				const peer = await save(store.writer, projectB, CREATED_ID, "peer question", "peer answer");
				const held = store.holdNextIndexRead!();
				const listing = reader.listBucketFiles!(root, "*.jsonl");
				try {
					expect(await held.captured).toEqual(expect.arrayContaining([expect.objectContaining({ path: peer })]));
					// The reader creates the same file: the store's insert-if-missing refuses it and the reader rolls back.
					const own = answered(CREATED_ID, projectB.cwd, "own question", "own answer");
					const create = reader.writeTextAtomic(peer, own, { expectedSize: null });
					await expect(create).rejects.toBeInstanceOf(SessionWriteConflictError);
					expect(reader.existsSync(peer)).toBe(false);
					held.release();
					expect(await listing).toEqual([peer]);
					expect(reader.statSync(peer).size).toBe(store.writer.statSync(peer).size);
					expect(await reader.readText(peer)).toContain("peer question");
				} finally {
					held.release();
					await Promise.allSettled([listing]);
				}
			},
			TIMEOUT_MS,
		);

		for (const outcome of ["commits", "fails"] as const) {
			it.skipIf(backend === "memory" || backend === "redis")(
				`refresh drains a queued SQL publication that ${outcome} before reading metadata`,
				async () => {
					const reader = await store.reopen();
					if (!(reader instanceof IndexedSessionStorage)) throw new Error("Expected an indexed store");
					const saved = path.join(projectB.sessionDir, fileName(STAMP, OWN_ID));
					const body = answered(OWN_ID, projectB.cwd, "queued question", "queued answer");
					const write = store.holdNextBodyWrite!();
					store.refuseWrites(outcome === "fails");
					reader.writeTextSync(saved, body, { expectedSize: null });
					const reads = store.indexReads();
					const refreshed = reader.refresh();
					let settled = false;
					void refreshed.then(
						() => {
							settled = true;
						},
						() => {
							settled = true;
						},
					);
					try {
						await write.captured;
						await flush();
						expect(settled).toBe(false);
						expect(store.indexReads()).toBe(reads);
						write.release();
						if (outcome === "fails") {
							await expect(refreshed).rejects.toThrow(WRITE_REFUSED);
							expect(reader.existsSync(saved)).toBe(false);
							expect(store.indexReads()).toBe(reads);
						} else {
							await refreshed;
							expect(reader.listBucketFilesSync(root, "*.jsonl")).toEqual([saved]);
							expect(reader.statSync(saved).size).toBe(Buffer.byteLength(body));
							expect(await reader.readText(saved)).toBe(body);
						}
					} finally {
						write.release();
						await Promise.allSettled([refreshed]);
						store.refuseWrites(false);
					}
				},
				TIMEOUT_MS,
			);
		}

		it.skipIf(backend === "memory" || backend === "redis")(
			"keeps a peer's session when a conflicting SQL create rolls back after its listing snapshot applies",
			async () => {
				const reader = await store.reopen();
				const peer = await save(store.writer, projectB, CREATED_ID, "peer question", "peer answer");
				const held = store.holdNextIndexRead!();
				const listing = reader.listBucketFiles!(root, "*.jsonl");
				const write = store.holdNextBodyWrite!();
				let create: Promise<void> | undefined;
				try {
					expect(await held.captured).toEqual(expect.arrayContaining([expect.objectContaining({ path: peer })]));
					const own = answered(CREATED_ID, projectB.cwd, "own longer conflicting question", "own answer");
					create = reader.writeTextAtomic(peer, own, { expectedSize: null });
					await write.captured;
					held.release();
					expect(await listing).toEqual([peer]);
					expect(reader.statSync(peer).size).toBe(Buffer.byteLength(own));
					write.release();
					await expect(create).rejects.toBeInstanceOf(SessionWriteConflictError);
					expect(reader.listBucketFilesSync!(root, "*.jsonl")).toEqual([peer]);
					expect(reader.statSync(peer).size).toBe(store.writer.statSync(peer).size);
					expect(reader.existsConfirmedSync!(peer)).toBe(true);
					expect(await reader.readText(peer)).toBe(await store.writer.readText(peer));
				} finally {
					held.release();
					write.release();
					await Promise.allSettled([listing, ...(create ? [create] : [])]);
				}
			},
			TIMEOUT_MS,
		);

		it.skipIf(backend === "memory" || backend === "redis")(
			"keeps a local SQL write that commits after its older listing snapshot applies",
			async () => {
				const saved = await save(store.writer, projectB, MOVED_ID, "old question", "old answer");
				const reader = await store.reopen();
				const held = store.holdNextIndexRead!();
				const listing = reader.listBucketFiles!(root, "*.jsonl");
				const write = store.holdNextBodyWrite!();
				let update: Promise<void> | undefined;
				try {
					expect(await held.captured).toHaveLength(1);
					const own = answered(MOVED_ID, projectB.cwd, "new longer local question", "new local answer");
					update = reader.writeTextAtomic(saved, own, { expectedSize: reader.statSync(saved).size });
					await write.captured;
					held.release();
					expect(await listing).toEqual([saved]);
					expect(reader.statSync(saved).size).toBe(Buffer.byteLength(own));
					write.release();
					await update;
					expect(reader.statSync(saved).size).toBe(Buffer.byteLength(own));
					expect(reader.existsConfirmedSync!(saved)).toBe(true);
					expect(await reader.readText(saved)).toBe(own);
				} finally {
					held.release();
					write.release();
					await Promise.allSettled([listing, ...(update ? [update] : [])]);
				}
			},
			TIMEOUT_MS,
		);

		for (const settlement of ["before", "after"] as const) {
			it.skipIf(backend === "memory" || backend === "redis")(
				`keeps a peer's SQL session when a queued publication is abandoned ${settlement} its listing snapshot applies`,
				async () => {
					const reader = await store.reopen();
					const peer = await save(store.writer, projectB, CREATED_ID, "peer question", "peer answer");
					const held = store.holdNextIndexRead!();
					const listing = reader.listBucketFiles!(root, "*.jsonl");
					const write = store.holdNextBodyWrite!();
					let atomic: Promise<void> | undefined;
					let publicationAllowed = true;
					let queuePredecessor = false;
					try {
						expect(await held.captured).toEqual(
							expect.arrayContaining([expect.objectContaining({ path: peer })]),
						);
						const own = answered(CREATED_ID, projectB.cwd, "abandoned local question", "local answer");
						const predecessor = answered(CREATED_ID, projectB.cwd, "refused predecessor", "answer");
						atomic = reader.writeTextAtomic(peer, own, {
							commitGuard: () => {
								if (queuePredecessor) {
									queuePredecessor = false;
									// Queue while the atomic caller resumes from awaitPath, before it installs its frame.
									reader.writeTextSync(peer, predecessor, { expectedSize: null });
								}
								return publicationAllowed;
							},
						});
						queuePredecessor = true;
						await write.captured;
						// The atomic frame is visible but its final guard is still queued behind the held CAS.
						expect(reader.statSync(peer).size).toBe(Buffer.byteLength(own));
						if (settlement === "after") {
							held.release();
							expect(await listing).toEqual([peer]);
						}
						publicationAllowed = false;
						write.release();
						await atomic;
						await expect(reader.drain()).rejects.toBeInstanceOf(SessionWriteConflictError);
						if (settlement === "before") {
							held.release();
							expect(await listing).toEqual([peer]);
						}
						expect(reader.listBucketFilesSync!(root, "*.jsonl")).toEqual([peer]);
						expect(reader.statSync(peer).size).toBe(store.writer.statSync(peer).size);
						expect(reader.existsConfirmedSync!(peer)).toBe(true);
						expect(await reader.readText(peer)).toBe(await store.writer.readText(peer));
					} finally {
						publicationAllowed = false;
						held.release();
						write.release();
						await Promise.allSettled([listing, ...(atomic ? [atomic] : [])]);
					}
				},
				TIMEOUT_MS,
			);
		}

		for (const reload of ["reconcile", "refresh"] as const) {
			it.skipIf(backend === "memory")(
				`shows an equal-stat peer title after ${reload} without rereading an unchanged neighbor`,
				async () => {
					setSystemTime(new Date("2026-12-03T04:00:00.000Z"));
					// This peer opened before the initial write, so both independent clocks allocate the same mtime.
					const peer = await store.reopen();
					const saved = path.join(projectB.sessionDir, fileName(STAMP, PRIVATE_ID));
					const neighbor = path.join(projectB.sessionDir, fileName(STAMP, NEIGHBOR_ID));
					const body = answered(PRIVATE_ID, projectB.cwd, "title question", "title answer");
					const title = { source: "user", updatedAt: "2026-12-03T04:00:00.000Z" } as const;
					await store.writer.writeText(saved, serializeTitleSlot({ ...title, title: "old title" }) + body);
					await store.writer.writeText(
						neighbor,
						answered(NEIGHBOR_ID, projectB.cwd, "neighbor question", "neighbor answer"),
					);
					const reader = await store.reopen();
					if (!(reader instanceof IndexedSessionStorage)) throw new Error("Expected an indexed store");
					const previous = reader.statSync(saved);
					const warm = await listAllSessions(reader, root);
					expect(idsOf(warm)).toEqual([PRIVATE_ID, NEIGHBOR_ID]);
					expect(warm.find(session => session.path === saved)?.title).toBe("old title");
					const savedReads = store.bodyReads(saved);
					const neighborReads = store.bodyReads(neighbor);
					expect(savedReads).toBeGreaterThan(0);
					expect(neighborReads).toBeGreaterThan(0);
					await listAllSessions(reader, root);
					expect(store.bodyReads(saved)).toBe(savedReads);
					expect(store.bodyReads(neighbor)).toBe(neighborReads);

					await peer.writeText(saved, serializeTitleSlot({ ...title, title: "new title" }) + body);
					expect(peer.statSync(saved)).toMatchObject({ size: previous.size, mtimeMs: previous.mtimeMs });
					await reader[reload]();
					expect(reader.statSync(saved)).toMatchObject({ size: previous.size, mtimeMs: previous.mtimeMs });
					const listed = await listAllSessions(reader, root, { reconciled: true });
					expect(idsOf(listed)).toEqual([PRIVATE_ID, NEIGHBOR_ID]);
					expect(listed.find(session => session.path === saved)?.title).toBe("new title");
					expect(store.bodyReads(saved)).toBeGreaterThan(savedReads);
					expect(store.bodyReads(neighbor)).toBe(neighborReads);
				},
				TIMEOUT_MS,
			);
		}

		it(
			"resumes by id or prefix locally first, then across projects unless an explicit directory excludes them",
			async () => {
				// A store stamps each write with the clock; set it so the saves are ordered oldest first.
				const saveAt = (minute: number, where: { cwd: string; sessionDir: string }, id: string, text: string) => {
					setSystemTime(new Date(Date.UTC(2026, 11, 3, 0, minute)));
					return save(store.writer, where, id, `${text} question`, `${text} answer`);
				};
				const local = await saveAt(1, projectA, LOCAL_MATCH_ID, "local");
				const global = await saveAt(2, projectB, GLOBAL_MATCH_ID, "global");
				await saveAt(3, projectB, OLDER_ID, "older");
				const newer = await saveAt(4, projectC, NEWER_ID, "newer");
				setSystemTime();
				const reader = await store.reopen();
				const cwd = projectA.cwd;

				// The local match wins over a newer one in another project.
				const sharedPrefix = LOCAL_MATCH_ID.slice(0, -1);
				expect(await resolveResumableSession(sharedPrefix, cwd, undefined, reader)).toMatchObject({
					scope: "local",
					session: { path: local },
				});
				const crossProject = {
					scope: "global",
					session: { path: global, cwd: path.resolve(projectB.cwd), firstMessage: "global question" },
				};
				expect(await resolveResumableSession(GLOBAL_MATCH_ID, cwd, undefined, reader)).toMatchObject(crossProject);
				const inDirectory = await resolveResumableSession(GLOBAL_MATCH_ID, cwd, projectA.sessionDir, reader);
				expect(inDirectory).toBeUndefined();
				const fallback = await resolveResumableSession(GLOBAL_MATCH_ID, cwd, projectA.sessionDir, reader, {
					allowGlobalFallback: true,
				});
				expect(fallback).toMatchObject(crossProject);
				// Among matches in other projects the newest wins.
				expect(await resolveResumableSession(OLDER_ID.slice(0, -1), cwd, undefined, reader)).toMatchObject({
					scope: "global",
					session: { path: newer, firstMessage: "newer question" },
				});
				const unknown = "019ea530-5e55-7000-8000-00000000b3";
				expect(await resolveResumableSession(unknown, cwd, undefined, reader)).toBeUndefined();
			},
			TIMEOUT_MS,
		);

		it(
			"resumes a local prefix match another store saved after this one opened over a newer match in another project",
			async () => {
				// Both stores open before the saves, so the matches are behind their metadata views.
				const reader = await store.reopen();
				const resumeReader = await store.reopen();
				// A store stamps each write with the clock; the cross-project match is saved last, so it is the newest.
				setSystemTime(new Date("2026-12-03T00:01:00.000Z"));
				const local = await save(store.writer, projectA, LOCAL_MATCH_ID, "local question", "local answer");
				setSystemTime(new Date("2026-12-03T00:02:00.000Z"));
				await save(store.writer, projectB, GLOBAL_MATCH_ID, "global question", "global answer");
				setSystemTime();
				const cwd = projectA.cwd;
				const sharedPrefix = LOCAL_MATCH_ID.slice(0, -1);

				expect(await resolveResumableSession(sharedPrefix, cwd, undefined, reader)).toMatchObject({
					scope: "local",
					session: { path: local },
				});
				// `/resume` looks in the session's directory with the global fallback allowed.
				const fallback = { allowGlobalFallback: true };
				const target = await resolveResumeTarget(sharedPrefix, cwd, projectA.sessionDir, fallback, resumeReader);
				expect(target?.session.path).toBe(local);
			},
			TIMEOUT_MS,
		);

		it.skipIf(backend === "memory")(
			"finds no session, never a newer match in another project, when a resume lookup's one metadata read fails",
			async () => {
				// Both stores open before the saves, so only a fresh view holds either match.
				const reader = await store.reopen();
				const resumeReader = await store.reopen();
				setSystemTime(new Date("2026-12-03T00:01:00.000Z"));
				const local = await save(store.writer, projectA, LOCAL_MATCH_ID, "local question", "local answer");
				setSystemTime(new Date("2026-12-03T00:02:00.000Z"));
				await save(store.writer, projectB, GLOBAL_MATCH_ID, "global question", "global answer");
				setSystemTime();
				const cwd = projectA.cwd;
				const sharedPrefix = LOCAL_MATCH_ID.slice(0, -1);
				const fallback = { allowGlobalFallback: true };
				const resume = () => resolveResumeTarget(sharedPrefix, cwd, projectA.sessionDir, fallback, resumeReader);

				// The failed read is each lookup's only one: no directory is read from the stale view, none is retried.
				store.failNextIndexRead();
				const listed = await indexReadsDuring(async () => {
					expect(await resolveResumableSession(sharedPrefix, cwd, undefined, reader)).toBeUndefined();
				});
				expect(listed).toBe(1);
				store.failNextIndexRead();
				const resumed = await indexReadsDuring(async () => {
					await expect(resume()).rejects.toThrow(INDEX_READ_FAILED);
				});
				expect(resumed).toBe(1);

				// The failure was transient: the next lookups read a fresh view and find the local match.
				expect(await resolveResumableSession(sharedPrefix, cwd, undefined, reader)).toMatchObject({
					scope: "local",
					session: { path: local },
				});
				expect((await resume())?.session.path).toBe(local);
			},
			TIMEOUT_MS,
		);

		it.skipIf(backend === "memory")(
			"reads the metadata index once for each lookup that can reach other projects, a missing resume key included",
			async () => {
				await save(store.writer, projectA, LOCAL_MATCH_ID, "local question", "local answer");
				await save(store.writer, projectB, GLOBAL_MATCH_ID, "global question", "global answer");
				const reader = await store.reopen();
				const manager = SessionManager.create(projectA.cwd, undefined, reader);
				const { session } = sessionOver(manager);
				const cwd = projectA.cwd;
				try {
					expect({
						missing: await indexReadsDuring(async () => {
							expect(await resolveResumeTarget(UNSAVED_ID, cwd, undefined, {}, reader)).toBeUndefined();
						}),
						global: await indexReadsDuring(() =>
							resolveResumeTarget(GLOBAL_MATCH_ID, cwd, undefined, {}, reader),
						),
						local: await indexReadsDuring(() => resolveResumeTarget(LOCAL_MATCH_ID, cwd, undefined, {}, reader)),
						inDirectory: await indexReadsDuring(() =>
							resolveResumeTarget(LOCAL_MATCH_ID, cwd, projectA.sessionDir, {}, reader),
						),
						idCheck: await indexReadsDuring(() => manager.assertSessionIdAvailable(UNSAVED_ID)),
						rpcOpenNewId: await indexReadsDuring(() =>
							findRpcOpenSessionTarget(session, { sessionId: UNSAVED_ID }, reader),
						),
					}).toEqual({ missing: 1, global: 1, local: 1, inDirectory: 0, idCheck: 1, rpcOpenNewId: 1 });
				} finally {
					await manager.close();
				}
			},
			TIMEOUT_MS,
		);

		it(
			"follows a stored session to the copy its conversation went on in, across projects and in its own directory",
			async () => {
				const bucket = projectB.sessionDir;
				const original = path.join(bucket, fileName("2026-12-01T00-00-00-000Z", ORIGINAL_ID));
				const continued = path.join(bucket, fileName("2026-12-01T01-00-00-000Z", CONTINUED_ID));
				const firstTurn = [
					{ id: "u1", text: "first question", at: "2026-12-01T00:00:01.000Z", role: "user" },
					{ id: "a1", text: "first answer", at: "2026-12-01T00:00:02.000Z", role: "assistant" },
				] as const;
				const cwd = projectB.cwd;
				await store.writer.writeText(
					original,
					transcript({ id: ORIGINAL_ID, cwd, timestamp: "2026-12-01T00:00:00.000Z" }, firstTurn),
				);
				const continuedHeader = {
					id: CONTINUED_ID,
					cwd,
					timestamp: "2026-12-01T01:00:00.000Z",
					continuationOf: ORIGINAL_ID,
				};
				await store.writer.writeText(
					continued,
					transcript(continuedHeader, [
						...firstTurn,
						{ id: "u2", text: "continued question", at: "2026-12-01T01:00:01.000Z", role: "user" },
						{ id: "a2", text: "continued answer", at: "2026-12-01T01:00:02.000Z", role: "assistant" },
					]),
				);
				// A file replaced under its session no longer reads as one; only its name and the copy that continues
				// it still carry the id.
				const replaced = path.join(bucket, fileName("2026-12-02T00-00-00-000Z", REPLACED_ID));
				const successor = path.join(bucket, fileName("2026-12-02T01-00-00-000Z", SUCCESSOR_ID));
				await store.writer.writeText(replaced, "not a session\n");
				const successorHeader = {
					id: SUCCESSOR_ID,
					cwd,
					timestamp: "2026-12-02T01:00:00.000Z",
					continuationOf: REPLACED_ID,
				};
				await store.writer.writeText(
					successor,
					transcript(successorHeader, [
						{ id: "u1", text: "successor question", at: "2026-12-02T01:00:01.000Z", role: "user" },
					]),
				);
				const reader = await store.reopen();

				const target = await resolveResumeTarget(ORIGINAL_ID, projectA.cwd, undefined, {}, reader);
				expect(target?.session).toMatchObject({ path: continued, firstMessage: "first question" });
				expect(target?.continuation).toMatchObject({ from: original, copies: 2 });
				const unlisted = await resolveResumeTarget(REPLACED_ID, projectA.cwd, undefined, {}, reader);
				expect(unlisted?.session).toMatchObject({ path: successor, firstMessage: "successor question" });
				// Looked up only in the session's own directory, the replaced file is found by its name there too.
				const local = await resolveResumeTarget(REPLACED_ID, cwd, bucket, {}, reader);
				expect(local?.session.path).toBe(successor);
			},
			TIMEOUT_MS,
		);

		it(
			"refuses an explicit id a stored session in another project carries, by its exact file-name id",
			async () => {
				await save(store.writer, projectB, TAKEN_ID, "taken question", "taken answer");
				// A longer id that starts with the requested one is another id.
				const longer = `${SHORTER_ID}0`;
				const longerKey = path.join(projectB.sessionDir, fileName(STAMP, longer));
				await store.writer.writeText(longerKey, answered(longer, projectB.cwd, "longer question", "longer answer"));
				const reader = await store.reopen();
				const taken = `Session id ${TAKEN_ID} is already in use.`;
				const elsewhere = projectA.sessionDir;

				await expect(resolveExplicitSessionId(TAKEN_ID, { resume: "never" }, reader)).rejects.toThrow(taken);
				const local = resolveExplicitSessionId(TAKEN_ID, { sessionDir: elsewhere, resume: "local" }, reader);
				await expect(local).rejects.toThrow(taken);
				const global = resolveExplicitSessionId(TAKEN_ID, { sessionDir: elsewhere, resume: "global" }, reader);
				expect(await global).toBe("resume");
				expect(await resolveExplicitSessionId(SHORTER_ID, { resume: "never" }, reader)).toBe("create");

				const manager = SessionManager.create(projectA.cwd, undefined, reader);
				try {
					await expect(manager.assertSessionIdAvailable(TAKEN_ID)).rejects.toThrow(SessionIdError);
				} finally {
					await manager.close();
				}
				// A manager that persists nothing writes no stored session; its id still must not name a saved file.
				const saved = SessionManager.create(projectA.cwd, projectA.sessionDir, undefined, {
					sessionId: SAVED_FILE_ID,
				});
				saved.appendMessage({ role: "user", content: "saved file question", timestamp: Date.now() });
				saved.appendMessage(reply("saved file answer"));
				await saved.flush();
				await saved.close();
				const unsaved = SessionManager.inMemory(projectA.cwd, reader);
				await expect(unsaved.assertSessionIdAvailable(SAVED_FILE_ID)).rejects.toThrow(SessionIdError);
			},
			TIMEOUT_MS,
		);

		it(
			"resumes an explicit id locally in its own custom directory",
			async () => {
				const custom = { cwd: projectA.cwd, sessionDir: path.join(dirs.dir, "threads", "own-custom-directory") };
				const saved = await save(store.writer, custom, TAKEN_ID, "custom question", "custom answer");
				const reader = await store.reopen();
				const options = { sessionDir: custom.sessionDir, resume: "local" } as const;
				expect(await resolveExplicitSessionId(TAKEN_ID, options, reader)).toBe("resume");
				await expect(resolveExplicitSessionId(TAKEN_ID, { ...options, resume: "never" }, reader)).rejects.toThrow(
					`Session id ${TAKEN_ID} is already in use.`,
				);

				const manager = SessionManager.create(custom.cwd, custom.sessionDir, reader);
				const { session, transitions } = sessionOver(manager);
				try {
					const target = await findRpcOpenSessionTarget(
						session,
						{ sessionId: TAKEN_ID, sessionDir: custom.sessionDir },
						reader,
					);
					expect(await openRpcSession(session, target)).toMatchObject({
						cancelled: false,
						resumed: true,
						sessionId: TAKEN_ID,
						sessionFile: saved,
					});
					expect(transitions).toEqual(["switch"]);
					expect(textsOf(session.messages)).toEqual(["custom question", "custom answer"]);
				} finally {
					await manager.close();
				}
			},
			TIMEOUT_MS,
		);

		it(
			"refuses a taken explicit id through real newSession in its own custom directory",
			async () => {
				const custom = { cwd: projectA.cwd, sessionDir: path.join(dirs.dir, "threads", "new-session-collision") };
				const saved = await save(store.writer, custom, TAKEN_ID, "custom question", "custom answer");
				const reader = await store.reopen();
				const manager = SessionManager.create(custom.cwd, custom.sessionDir, reader);
				const messages: AgentMessage[] = [
					{ role: "user", content: "keep current conversation", timestamp: Date.now() },
				];
				const { session } = createTestSession({ sessionManager: manager, messages });
				const previousId = manager.getSessionId();
				const previousFile = manager.getSessionFile();
				try {
					await expect(
						handleRpcSessionChange(session, { type: "new_session", sessionId: TAKEN_ID }),
					).rejects.toBeInstanceOf(SessionIdError);
					await expect(session.newSession({ sessionId: TAKEN_ID })).rejects.toBeInstanceOf(SessionIdError);
					await expect(
						session.newSession({ sessionId: TAKEN_ID, sessionDir: custom.sessionDir }),
					).rejects.toBeInstanceOf(SessionIdError);
					expect(manager.getSessionId()).toBe(previousId);
					expect(manager.getSessionFile()).toBe(previousFile);
					expect(session.messages).toEqual(messages);
					expect(reader.listFilesSync(custom.sessionDir, "*.jsonl")).toEqual([saved]);
				} finally {
					await manager.close();
				}
			},
			TIMEOUT_MS,
		);

		it(
			"refuses an id another store saved in a custom directory after this one opened, before starting a duplicate",
			async () => {
				const custom = { cwd: projectA.cwd, sessionDir: path.join(dirs.dir, "threads", "peer-custom-directory") };
				// Each caller reads its own store, opened before the peer's save, so none reads a view another refreshed.
				const looked = await store.reopen();
				const checked = await store.reopen();
				const started = await store.reopen();
				const changed = await store.reopen();
				const saved = await save(store.writer, custom, TAKEN_ID, "peer question", "peer answer");
				const taken = `Session id ${TAKEN_ID} is already in use.`;

				const local = { sessionDir: custom.sessionDir, resume: "local" } as const;
				expect(await resolveExplicitSessionId(TAKEN_ID, local, looked)).toBe("resume");
				const manager = SessionManager.create(custom.cwd, custom.sessionDir, checked);
				try {
					await expect(manager.assertSessionIdAvailable(TAKEN_ID)).rejects.toThrow(taken);
				} finally {
					await manager.close();
				}

				// A real AgentSession start, called directly and as RPC `new_session` runs it, keeps the current session.
				const starts: Array<[SessionStorage, (session: TestSession["session"]) => Promise<unknown>]> = [
					[started, session => session.newSession({ sessionId: TAKEN_ID })],
					[changed, session => handleRpcSessionChange(session, { type: "new_session", sessionId: TAKEN_ID })],
				];
				for (const [reader, start] of starts) {
					const current = SessionManager.create(custom.cwd, custom.sessionDir, reader);
					const messages: AgentMessage[] = [
						{ role: "user", content: "keep current conversation", timestamp: Date.now() },
					];
					const { session } = createTestSession({ sessionManager: current, messages });
					const previousId = current.getSessionId();
					try {
						await expect(start(session)).rejects.toThrow(taken);
						expect(current.getSessionId()).toBe(previousId);
						expect(session.messages).toEqual(messages);
						expect(reader.listFilesSync(custom.sessionDir, "*.jsonl")).toEqual([saved]);
					} finally {
						await current.close();
					}
				}
			},
			TIMEOUT_MS,
		);

		it(
			"opens a session another store saved after this one opened over RPC open_session; refuses its id elsewhere",
			async () => {
				const reader = await store.reopen();
				const saved = await save(store.writer, projectB, RPC_ID, "rpc stored question", "rpc stored answer");

				const manager = SessionManager.create(projectA.cwd, undefined, reader);
				const { session, transitions } = sessionOver(manager);
				try {
					const target = await findRpcOpenSessionTarget(session, { sessionId: RPC_ID }, reader);
					expect(await openRpcSession(session, target)).toEqual({
						cancelled: false,
						resumed: true,
						sessionId: RPC_ID,
						sessionFile: saved,
					});
					expect(transitions).toEqual(["switch"]);
					expect(textsOf(session.messages)).toEqual(["rpc stored question", "rpc stored answer"]);
					manager.appendMessage({ role: "user", content: "rpc next question", timestamp: Date.now() });
					await manager.flush();
				} finally {
					await manager.close();
				}
				await reader.drain();
				const after = await store.reopen();
				const body = await after.readText(saved);
				const texts = ["rpc stored question", "rpc stored answer", "rpc next question"];
				expect(texts.filter(text => body.includes(text))).toEqual(texts);
				expect((await listAllSessions(after, root)).filter(listed => listed.id === RPC_ID)).toHaveLength(1);

				// Looked up only in that directory, the id is not found there, but a stored session elsewhere carries it.
				const scoped = SessionManager.create(projectA.cwd, undefined, after);
				const other = sessionOver(scoped);
				try {
					const sessionDir = path.join(dirs.dir, "threads", "thread-a");
					const refused = findRpcOpenSessionTarget(other.session, { sessionId: RPC_ID, sessionDir }, after);
					await expect(refused).rejects.toBeInstanceOf(SessionIdError);
					expect(other.transitions).toEqual([]);
				} finally {
					await scoped.close();
				}
			},
			TIMEOUT_MS,
		);

		it(
			"continues a stored thread over RPC open_session by directory, back to the copy that went on after a move",
			async () => {
				const reader = await store.reopen();
				const threadDir = path.join(dirs.dir, "threads", "thread-b");
				const original = path.join(threadDir, fileName("2026-12-01T00-00-00-000Z", THREAD_ORIGINAL_ID));
				const copy = path.join(threadDir, fileName("2026-12-01T01-00-00-000Z", THREAD_COPY_ID));
				const firstTurn = [
					{ id: "u1", text: "thread question", at: "2026-12-01T00:00:01.000Z", role: "user" },
					{ id: "a1", text: "thread answer", at: "2026-12-01T00:00:02.000Z", role: "assistant" },
				] as const;
				const cwd = projectA.cwd;
				// The original went on after its copy moved off it: its last turn is newer than any the copy holds,
				// though the copy was written last.
				await store.writer.writeText(
					original,
					transcript({ id: THREAD_ORIGINAL_ID, cwd, timestamp: "2026-12-01T00:00:00.000Z" }, [
						...firstTurn,
						{ id: "u3", text: "original went on", at: "2026-12-01T03:00:00.000Z", role: "user" },
					]),
				);
				const copyHeader = {
					id: THREAD_COPY_ID,
					cwd,
					timestamp: "2026-12-01T01:00:00.000Z",
					continuationOf: THREAD_ORIGINAL_ID,
				};
				await store.writer.writeText(
					copy,
					transcript(copyHeader, [
						...firstTurn,
						{ id: "u2", text: "copy question", at: "2026-12-01T01:00:01.000Z", role: "user" },
					]),
				);

				const manager = SessionManager.create(projectA.cwd, undefined, reader);
				const { session } = sessionOver(manager);
				try {
					const target = await findRpcOpenSessionTarget(session, { sessionDir: threadDir }, reader);
					expect(await openRpcSession(session, target)).toEqual({
						cancelled: false,
						resumed: true,
						sessionId: THREAD_ORIGINAL_ID,
						sessionFile: original,
					});
					expect(textsOf(session.messages)).toEqual(["thread question", "thread answer", "original went on"]);
				} finally {
					await manager.close();
				}
			},
			TIMEOUT_MS,
		);

		it(
			"opens the current stored thread over RPC by directory after another store creates, renames and deletes",
			async () => {
				const thread = { cwd: projectA.cwd, sessionDir: path.join(dirs.dir, "threads", "fresh") };
				setSystemTime(new Date("2026-12-03T00:01:00.000Z"));
				const older = await save(store.writer, thread, RPC_ID, "older question", "older answer");
				setSystemTime(new Date("2026-12-03T00:02:00.000Z"));
				const moving = await save(store.writer, projectC, MOVED_ID, "moving question", "moving answer");
				const reader = await store.reopen();
				const openDirectory = async () => {
					const manager = SessionManager.create(projectA.cwd, undefined, reader);
					const { session } = sessionOver(manager);
					try {
						const target = await findRpcOpenSessionTarget(session, { sessionDir: thread.sessionDir }, reader);
						const result = await openRpcSession(session, target);
						const texts = textsOf(session.messages);
						return { result, texts };
					} finally {
						await manager.close();
					}
				};
				// No global lookup primes the reader before any directory lookup.
				setSystemTime(new Date("2026-12-03T00:03:00.000Z"));
				const created = await save(store.writer, thread, CREATED_ID, "created question", "created answer");
				expect(await openDirectory()).toEqual({
					result: { cancelled: false, resumed: true, sessionId: CREATED_ID, sessionFile: created },
					texts: ["created question", "created answer"],
				});
				const moved = path.join(thread.sessionDir, path.basename(moving));
				await store.writer.rename(moving, moved);
				await store.writer.unlink(created);
				await store.writer.drain();
				expect(await openDirectory()).toEqual({
					result: { cancelled: false, resumed: true, sessionId: MOVED_ID, sessionFile: moved },
					texts: ["moving question", "moving answer"],
				});
				await store.writer.unlink(moved);
				await store.writer.drain();
				expect(await openDirectory()).toEqual({
					result: { cancelled: false, resumed: true, sessionId: RPC_ID, sessionFile: older },
					texts: ["older question", "older answer"],
				});
				// An explicit directory with an id must also see a peer's new session before trying to create it.
				const scopedReader = await store.reopen();
				const scoped = await save(store.writer, thread, OWN_ID, "scoped question", "scoped answer");
				const manager = SessionManager.create(projectA.cwd, undefined, scopedReader);
				const { session } = sessionOver(manager);
				try {
					const params = { sessionId: OWN_ID, sessionDir: thread.sessionDir };
					const target = await findRpcOpenSessionTarget(session, params, scopedReader);
					expect(await openRpcSession(session, target)).toMatchObject({
						cancelled: false,
						resumed: true,
						sessionId: OWN_ID,
						sessionFile: scoped,
					});
					expect(textsOf(session.messages)).toEqual(["scoped question", "scoped answer"]);
				} finally {
					await manager.close();
				}
			},
			TIMEOUT_MS,
		);

		for (const route of ["session/list", "_omp/chats/byCwd"] as const) {
			it(
				`lists current stored sessions through ACP ${route} by cwd without an earlier global lookup`,
				async () => {
					const moving = await save(store.writer, projectC, MOVED_ID, "moving question", "moving answer");
					await store.writer.updateSessionTitle(moving, {
						title: "moving title",
						source: "user",
						updatedAt: new Date().toISOString(),
					});
					const removing = await save(store.writer, projectB, REMOVED_ID, "removed question", "removed answer");
					const departing = await save(store.writer, projectB, NEIGHBOR_ID, "departing question", "answer");
					const reader = await store.reopen();
					const { connection, agent, close } = await connectAcp(reader);
					try {
						const created = await save(store.writer, projectB, CREATED_ID, "created question", "created answer");
						await store.writer.updateSessionTitle(created, {
							title: "created title",
							source: "user",
							updatedAt: new Date().toISOString(),
						});
						await store.writer.rename(moving, path.join(projectB.sessionDir, path.basename(moving)));
						await store.writer.rename(departing, path.join(projectC.sessionDir, path.basename(departing)));
						await store.writer.unlink(removing);
						await store.writer.drain();
						const own = path.join(projectB.sessionDir, fileName(STAMP, OWN_ID));
						reader.writeTextSync(own, answered(OWN_ID, projectB.cwd, "own question", "own answer"));
						const list = () =>
							route === "session/list"
								? connection.listSessions({ cwd: projectB.cwd })
								: agent.extMethod(route, { cwd: projectB.cwd });
						const expected = [
							{ sessionId: MOVED_ID, cwd: projectC.cwd, title: "moving title" },
							{ sessionId: CREATED_ID, cwd: projectB.cwd, title: "created title" },
							{ sessionId: OWN_ID, cwd: projectB.cwd },
						].map(info => expect.objectContaining(info));
						const listed = await list();
						expect(listed.sessions).toHaveLength(3);
						expect(listed.sessions).toEqual(expect.arrayContaining(expected));
						if (backend !== "memory") {
							store.refuseWrites(true);
							const refused = path.join(projectB.sessionDir, fileName(STAMP, REFUSED_ID));
							reader.writeTextSync(refused, answered(REFUSED_ID, projectB.cwd, "refused question", "answer"));
							const afterFailure = await list();
							expect(afterFailure.sessions).toHaveLength(3);
							expect(afterFailure.sessions).toEqual(expect.arrayContaining(expected));
							await expect(reader.drain()).rejects.toThrow(WRITE_REFUSED);
						}
					} finally {
						store.refuseWrites(false);
						await close();
					}
				},
				TIMEOUT_MS,
			);
		}

		it(
			"lists, loads, continues and pins stored sessions through a real AcpAgent given the store",
			async () => {
				const reader = await store.reopen();
				const legacy = { cwd: projectA.cwd, sessionDir: path.join(root, "-legacy-acp-bucket") };
				// The stored user turn holds content blocks, which ACP replays on load.
				const question = [{ type: "text" as const, text: "acp stored question" }];
				const stored = await save(store.writer, legacy, ACP_ID, question, "acp stored answer");
				const other = await save(store.writer, projectB, ACP_OTHER_ID, "other question", "other answer");
				const both = [ACP_ID, ACP_OTHER_ID];

				const { connection, agent: acp, created, updates, close } = await connectAcp(reader);
				try {
					const listed = await connection.listSessions({});
					expect(listed.sessions.map(info => info.sessionId).sort()).toEqual(both);
					// The session sits in a bucket other than its cwd's, so only the lookup across projects finds it.
					expect((await connection.listSessions({ cwd: projectA.cwd })).sessions).toEqual([]);
					// Another process moves the other session to another project after the first listing.
					await store.writer.rename(other, path.join(projectC.sessionDir, path.basename(other)));
					await store.writer.drain();
					expect(await acp.extMethod("_omp/sessions/listAll", {})).toMatchObject({
						total: 2,
						sessions: expect.arrayContaining(both.map(sessionId => expect.objectContaining({ sessionId }))),
					});

					await connection.loadSession({ sessionId: ACP_ID, cwd: projectA.cwd, mcpServers: [] });
					let user = "";
					let agent = "";
					for (const { sessionId, update } of updates) {
						if (sessionId !== ACP_ID) continue;
						if (update.sessionUpdate === "user_message_chunk" && update.content.type === "text") {
							user += update.content.text;
						} else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
							agent += update.content.text;
						}
					}
					expect({ user, agent }).toEqual({ user: "acp stored question", agent: "acp stored answer" });

					const prompt = [{ type: "text" as const, text: "acp follow-up question" }];
					expect((await connection.prompt({ sessionId: ACP_ID, prompt })).stopReason).toBe("end_turn");
					// The turn ran on the loaded conversation: the model saw the stored exchange before the new prompt.
					expect(created).toHaveLength(1);
					const seen = created[0]!.mock.calls[0]!.context.messages.map(message => textOf(message.content));
					const conversation = ["acp stored question", "acp stored answer", "acp follow-up question"];
					expect(seen).toEqual(expect.arrayContaining(conversation));

					// `/pin` finds the other project's moved session through the same store.
					const pin = [{ type: "text" as const, text: `/pin ${ACP_OTHER_ID}` }];
					expect((await connection.prompt({ sessionId: ACP_ID, prompt: pin })).stopReason).toBe("end_turn");
					expect((await loadPinnedSessionIds()).has(ACP_OTHER_ID)).toBe(true);
				} finally {
					await close();
				}

				await reader.drain();
				const after = await store.reopen();
				const body = await after.readText(stored);
				const texts = ["acp stored question", "acp follow-up question", "acp follow-up answer"];
				expect(texts.filter(text => body.includes(text))).toEqual(texts);
				expect((await listAllSessions(after, root)).filter(listed => listed.id === ACP_ID)).toHaveLength(1);
			},
			TIMEOUT_MS,
		);
	});
}

/**
 * A backend whose index reads take their snapshot when called and, while `gate` holds, return when released. While
 * `refuseRemovals` holds, every removal rejects.
 */
class GatedBackend implements SessionStorageBackend {
	/** The backend's rows now; a read snapshots them when it starts. */
	rows: SessionStorageIndexEntry[];
	gate = false;
	refuseRemovals = false;
	removalGate: Promise<void> | undefined;
	/** Releases of the outstanding index reads, oldest first. */
	readonly reads: Array<() => void> = [];

	constructor(rows: SessionStorageIndexEntry[]) {
		this.rows = rows;
	}

	async init(): Promise<void> {}
	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		const snapshot = this.rows.map(row => ({ ...row }));
		if (!this.gate) return Promise.resolve(snapshot);
		const { promise, resolve } = Promise.withResolvers<Iterable<SessionStorageIndexEntry>>();
		this.reads.push(() => resolve(snapshot));
		return promise;
	}
	async readFull(): Promise<string | null> {
		return null;
	}
	async readSlices(): Promise<[string, string]> {
		return ["", ""];
	}
	async writeFull(): Promise<void> {}
	async append(): Promise<void> {}
	async updateSessionTitle(): Promise<void> {}
	async truncate(): Promise<void> {}
	async remove(paths: string[]): Promise<void> {
		if (this.removalGate) await this.removalGate;
		if (this.refuseRemovals) throw new Error(WRITE_REFUSED);
		this.rows = this.rows.filter(row => !paths.includes(row.path));
	}
	async move(): Promise<void> {}
}

describe("overlapping metadata reloads of an indexed store", () => {
	it("keeps a path another process deleted absent when the newer read returns first", async () => {
		const root = "/sessions";
		const key = `${root}/-bucket-/${fileName(STAMP, REMOVED_ID)}`;
		const backend = new GatedBackend([{ path: key, size: 10, mtimeMs: 1 }]);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		expect(storage.existsSync(key)).toBe(true);

		backend.gate = true;
		const older = storage.reconcile();
		await flush();
		// Another process deletes the session after the older read took its snapshot.
		backend.rows = [];
		const newer = storage.reconcile();
		await flush();
		// Release the newest outstanding read first, as a faster second query returns first.
		while (backend.reads.length > 0) {
			backend.reads.pop()!();
			await flush();
		}
		await Promise.all([older, newer]);

		expect(storage.existsSync(key)).toBe(false);
		expect(storage.listBucketFilesSync(root, "*.jsonl")).toEqual([]);
	});

	for (const [older, newer] of [
		["refresh", "reconcile"],
		["reconcile", "refresh"],
	] as const) {
		it(`keeps a path another process deleted absent when a newer ${newer} read returns before an older ${older} read`, async () => {
			const root = "/sessions";
			const key = `${root}/-bucket-/${fileName(STAMP, REMOVED_ID)}`;
			const backend = new GatedBackend([{ path: key, size: 10, mtimeMs: 1 }]);
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			expect(storage.existsSync(key)).toBe(true);

			backend.gate = true;
			const first = storage[older]();
			await flush();
			// Another process deletes the session after the older read took its snapshot.
			backend.rows = [];
			const second = storage[newer]();
			await flush();
			// Release the newest outstanding read first, as a faster second query returns first.
			while (backend.reads.length > 0) {
				backend.reads.pop()!();
				await flush();
			}
			await Promise.all([first, second]);

			expect(storage.existsSync(key)).toBe(false);
			expect(storage.listBucketFilesSync(root, "*.jsonl")).toEqual([]);
		});
	}

	it("keeps a local removal absent when it commits after its older metadata snapshot applies", async () => {
		const root = "/sessions";
		const key = `${root}/-bucket-/${fileName(STAMP, REMOVED_ID)}`;
		const backend = new GatedBackend([{ path: key, size: 10, mtimeMs: 1 }]);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		backend.gate = true;
		const reload = storage.reconcile();
		const removal = Promise.withResolvers<void>();
		backend.removalGate = removal.promise;
		let unlink: Promise<void> | undefined;
		try {
			await flush();
			unlink = storage.unlink(key);
			await flush();
			backend.reads.pop()!();
			await reload;
			expect(storage.existsSync(key)).toBe(false);
			removal.resolve();
			await unlink;
			expect(storage.listBucketFilesSync(root, "*.jsonl")).toEqual([]);
			expect(backend.rows).toEqual([]);
		} finally {
			removal.resolve();
			backend.gate = false;
			for (const release of backend.reads.splice(0)) release();
			await Promise.allSettled([reload, ...(unlink ? [unlink] : [])]);
		}
	});
});

describe("a metadata reload over an indexed store's failed removal", () => {
	it("keeps an earlier failed removal unconfirmed across later metadata and title reloads", async () => {
		const root = "/sessions";
		const key = `${root}/-bucket-/${fileName(STAMP, REMOVED_ID)}`;
		const backend = new GatedBackend([{ path: key, size: 10, mtimeMs: 1 }]);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();

		backend.refuseRemovals = true;
		await expect(storage.unlink(key)).rejects.toThrow(WRITE_REFUSED);
		expect(storage.existsConfirmedSync(key)).toBe(false);
		backend.rows = [{ path: key, size: 10, mtimeMs: 1, title: "peer title", titleUpdatedAt: "2026-12-03" }];
		await storage.reconcile();
		expect(storage.listBucketFilesSync(root, "*.jsonl")).toEqual([key]);
		expect(storage.existsConfirmedSync(key)).toBe(false);
		await storage.refresh();
		expect(storage.existsConfirmedSync(key)).toBe(false);

		// Only a successful full-body publication can confirm content the removal may have deleted.
		await storage.writeText(key, "restored body");
		expect(storage.existsConfirmedSync(key)).toBe(true);
	});

	it("keeps a removal that fails after metadata application unconfirmed", async () => {
		const root = "/sessions";
		const key = `${root}/-bucket-/${fileName(STAMP, REMOVED_ID)}`;
		const backend = new GatedBackend([{ path: key, size: 10, mtimeMs: 1 }]);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		backend.gate = true;
		const reload = storage.reconcile();
		const removal = Promise.withResolvers<void>();
		backend.removalGate = removal.promise;
		backend.refuseRemovals = true;
		let unlink: Promise<void> | undefined;
		try {
			await flush();
			unlink = storage.unlink(key);
			await flush();
			expect(storage.existsSync(key)).toBe(false);
			backend.reads.pop()!();
			await reload;
			expect(storage.existsConfirmedSync(key)).toBe(false);
			removal.resolve();
			await expect(unlink).rejects.toThrow(WRITE_REFUSED);
			expect(storage.listBucketFilesSync(root, "*.jsonl")).toEqual([key]);
			expect(storage.existsConfirmedSync(key)).toBe(false);
			backend.gate = false;
			await storage.reconcile();
			expect(storage.existsConfirmedSync(key)).toBe(false);
		} finally {
			removal.resolve();
			backend.gate = false;
			for (const release of backend.reads.splice(0)) release();
			await Promise.allSettled([reload, ...(unlink ? [unlink] : [])]);
		}
	});

	it("keeps a path whose removal failed during a reconcile read unconfirmed after the read applies", async () => {
		const root = "/sessions";
		const key = `${root}/-bucket-/${fileName(STAMP, REMOVED_ID)}`;
		const backend = new GatedBackend([{ path: key, size: 10, mtimeMs: 1 }]);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		// The backend no longer lists the path, so the reconcile's held snapshot omits it while the local index still
		// holds it. Only the failed removal, which the reconcile counts as committed, keeps it when that snapshot applies.
		backend.rows = [];

		backend.gate = true;
		const reload = storage.reconcile();
		await flush();
		// The removal fails after the read took its snapshot; a store may have deleted part of the path before failing.
		backend.refuseRemovals = true;
		await expect(storage.unlink(key)).rejects.toThrow(WRITE_REFUSED);
		expect(storage.existsConfirmedSync(key)).toBe(false);
		backend.reads.pop()!();
		await reload;

		expect(storage.existsSync(key)).toBe(true);
		expect(storage.existsConfirmedSync(key)).toBe(false);
	});
});
