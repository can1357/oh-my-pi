/**
 * The idle recap journal under each session store. A session journals its recaps in history.db, which the
 * archive prelude's `recaps()` view and a resumed session's recap line read, whichever store keeps the session:
 * file storage and `SqlSessionStorage` on SQLite. File storage is the control. An in-memory session journals none.
 * A session `createAgentSession` roots in an agent dir of its own journals in that dir's history.db, never in the
 * process agent dir's.
 *
 * PostgreSQL and MySQL take the same class-check branch; upstream's SQL tests intentionally use no live database
 * (or environment database URL) in CI, so the SQLite row is the regression test for this condition.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type {
	ArchiveProject,
	ArchiveRecap,
	ArchiveSession,
	ArchiveSessionDetail,
} from "@oh-my-pi/pi-coding-agent/archive/archive";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getHistoryDbPath } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "../session-manager/helpers";

const RECAP = "Fixed the login form validation; its tests pass.";
let sqliteClient: SQL | undefined;

beforeEach(() => HistoryStorage.close());
// Registered before `useTempAgentDir` so history.db closes before its temp dir is removed.
afterEach(async () => {
	vi.restoreAllMocks();
	HistoryStorage.close();
	try {
		await sqliteClient?.end();
	} finally {
		sqliteClient = undefined;
	}
});

/** A `SqlSessionStorage` on a temporary SQLite database. */
async function sqliteStore(): Promise<SessionStorage> {
	sqliteClient = new SQL(`sqlite://${path.join(dirs.dir, "s.db")}`);
	return SqlSessionStorage.create({ client: sqliteClient });
}

const dirs = useTempAgentDir("omp-recap-journal-");

const STORES: ReadonlyArray<{ name: string; open: () => Promise<SessionStorage> }> = [
	{ name: "file storage", open: async () => new FileSessionStorage() },
	{ name: "SqlSessionStorage on SQLite", open: sqliteStore },
];

function addTurn(manager: SessionManager): void {
	manager.appendMessage({ role: "user", content: "fix the login form", timestamp: Date.now() });
	manager.appendMessage(makeAssistantMessage());
}

/** Recaps of `sessionId` in the history.db at `dbPath`, read from the file itself, oldest first. */
function recapsIn(dbPath: string, sessionId: string): string[] {
	closeSessionIndex();
	if (!fs.existsSync(dbPath)) return [];
	const db = new Database(dbPath, { readonly: true });
	try {
		const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_recaps'").get();
		if (!table) return [];
		return db
			.query<{ recap: string }, [string]>("SELECT recap FROM session_recaps WHERE session_id = ? ORDER BY id")
			.all(sessionId)
			.map(row => row.recap);
	} finally {
		db.close();
	}
}

/** The records an `archive` call returns to an eval cell of a session at `cwd` kept by `sessionManager`. */
async function archive<T>(
	parameters: Record<string, unknown>,
	cwd: string,
	sessionManager?: ToolSession["sessionManager"],
): Promise<T> {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		sessionManager,
	};
	const result = await createArchivePrelude(session).invoke(parameters, { session, toolCallId: "recap-journal" });
	return result.details as T;
}

/** The recaps `archive.recaps()` lists to an eval cell of a session at `cwd` kept by `sessionManager`. */
async function archiveRecaps(cwd: string, sessionManager?: ToolSession["sessionManager"]): Promise<string[]> {
	return (await archive<ArchiveRecap[]>({ action: "recaps" }, cwd, sessionManager)).map(recap => recap.text);
}

describe("the idle recap journal", () => {
	it.each<{ name: string; journals: boolean; open: () => Promise<SessionManager> }>([
		{
			name: "a file-stored session",
			journals: true,
			open: async () => SessionManager.create(dirs.cwd, undefined, new FileSessionStorage()),
		},
		{
			name: "a session in SqlSessionStorage on SQLite",
			journals: true,
			open: async () => SessionManager.create(dirs.cwd, undefined, await sqliteStore()),
		},
		{
			name: "an in-memory session, even on a file store",
			journals: false,
			open: async () => SessionManager.inMemory(dirs.cwd, new FileSessionStorage()),
		},
		{
			name: "a session kept in a memory store",
			journals: false,
			open: async () => SessionManager.create(dirs.cwd, path.join(dirs.dir, "sessions"), new MemorySessionStorage()),
		},
	])("journals and lists in archive.recaps() the recap of $name only if it persists", async ({ journals, open }) => {
		const manager = await open();
		addTurn(manager);
		await manager.flush();
		manager.recordRecap(RECAP);
		await manager.close();
		const journal = recapsIn(getHistoryDbPath(), manager.getSessionId());
		const listed = await archiveRecaps(dirs.cwd);
		const expected = journals ? [RECAP] : [];
		expect({ journal, listed }).toEqual({ journal: expected, listed: expected });
	});
});

/** An SDK session `createAgentSession` roots in `<agent dir>/scoped-agent`, kept by `storage`, with one turn on disk. */
async function scopedSession(storage: SessionStorage) {
	const agentDir = path.join(dirs.dir, "scoped-agent");
	const sessionManager = SessionManager.create(
		dirs.cwd,
		SessionManager.getDefaultSessionDir(dirs.cwd, agentDir, storage),
		storage,
	);
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("managed-primary", "test-key");
	const { session } = await createAgentSession({
		cwd: dirs.cwd,
		agentDir,
		sessionManager,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, path.join(dirs.dir, "models.yml"), { cacheDbPath: ":memory:" }),
		settings: Settings.isolated({ "compaction.enabled": false }),
		model: buildModel({
			id: "recap-journal-model",
			name: "Recap Journal Model",
			api: "openai-completions",
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	addTurn(sessionManager);
	await sessionManager.flush();
	const dispose = async () => {
		try {
			await session.dispose();
		} finally {
			authStorage.close();
		}
	};
	return { agentDir, session, sessionManager, dispose };
}

describe("the idle recap journal of a session with an agent dir of its own", () => {
	for (const store of STORES) {
		it(`journals in that agent dir's history.db, not the process agent dir's, under ${store.name}`, async () => {
			const { agentDir, session, sessionManager, dispose } = await scopedSession(await store.open());
			const sessionId = sessionManager.getSessionId();
			let listed: string[];
			let listedByDefault: string[];
			try {
				sessionManager.recordRecap(RECAP);
				listed = await archiveRecaps(dirs.cwd, session.sessionManager);
				listedByDefault = await archiveRecaps(dirs.cwd);
			} finally {
				await dispose();
			}
			expect({
				own: recapsIn(getHistoryDbPath(agentDir), sessionId),
				listed,
				default: recapsIn(getHistoryDbPath(), sessionId),
				listedByDefault,
			}).toEqual({ own: [RECAP], listed: [RECAP], default: [], listedByDefault: [] });
		});

		it(`drops a deleted session's recaps from that agent dir's history.db under ${store.name}`, async () => {
			const { agentDir, sessionManager, dispose } = await scopedSession(await store.open());
			const sessionId = sessionManager.getSessionId();
			const sessionFile = sessionManager.getSessionFile();
			let beforeDelete: string[];
			try {
				sessionManager.recordRecap(RECAP);
				beforeDelete = recapsIn(getHistoryDbPath(agentDir), sessionId);
				// `/delete`: move to a new session, then drop the one it left.
				await sessionManager.newSession({ drop: true });
				if (sessionFile) await sessionManager.dropSession(sessionFile);
			} finally {
				await dispose();
			}
			expect({
				sessionFile: typeof sessionFile,
				beforeDelete,
				afterDelete: recapsIn(getHistoryDbPath(agentDir), sessionId),
			}).toEqual({ sessionFile: "string", beforeDelete: [RECAP], afterDelete: [] });
		});
	}

	it("reads no more than the header of the transcript it deletes", async () => {
		const storage = new FileSessionStorage();
		const { sessionManager, dispose } = await scopedSession(storage);
		const sessionFile = sessionManager.getSessionFile();
		let wholeReads: number | undefined;
		try {
			sessionManager.recordRecap(RECAP);
			await sessionManager.newSession({ drop: true });
			if (sessionFile) {
				const readText = vi.spyOn(storage, "readText");
				await sessionManager.dropSession(sessionFile);
				wholeReads = readText.mock.calls.length;
			}
		} finally {
			await dispose();
		}
		expect(wholeReads).toBe(0);
	});

	it("drops the recaps of a deleted session whose artifacts dir outlives its transcript", async () => {
		const { agentDir, sessionManager, dispose } = await scopedSession(new FileSessionStorage());
		const sessionId = sessionManager.getSessionId();
		const sessionFile = sessionManager.getSessionFile();
		let firstDrop: string | undefined;
		try {
			sessionManager.recordRecap(RECAP);
			await sessionManager.newSession({ drop: true });
			if (sessionFile) {
				// A locked file keeps the artifacts dir after the transcript is unlinked; `/delete` then retries.
				vi.spyOn(fsp, "rm").mockRejectedValueOnce(new Error("EBUSY: resource busy or locked"));
				firstDrop = await sessionManager.dropSession(sessionFile).then(
					() => "deleted",
					(error: unknown) => String(error),
				);
				await sessionManager.dropSession(sessionFile);
			}
		} finally {
			await dispose();
		}
		expect({ firstDrop, afterDelete: recapsIn(getHistoryDbPath(agentDir), sessionId) }).toEqual({
			firstDrop: expect.stringContaining("failed to remove artifacts directory"),
			afterDelete: [],
		});
	});

	it("drops from that agent dir's history.db the recaps of a session the TUI's /session delete removes", async () => {
		const { agentDir, session, sessionManager, dispose } = await scopedSession(new FileSessionStorage());
		const sessionId = sessionManager.getSessionId();
		const sessionFile = sessionManager.getSessionFile();
		let beforeDelete: string[];
		try {
			sessionManager.recordRecap(RECAP);
			beforeDelete = recapsIn(getHistoryDbPath(agentDir), sessionId);
			// The TUI host of the SDK session: `/session delete` detaches it onto a new
			// session, deletes the file it left, and opens the selector (not drawn here).
			vi.spyOn(SelectorController.prototype, "showSessionSelector").mockResolvedValue(undefined);
			const ctx = {
				sessionManager,
				session,
				showError: (message: string) => {
					throw new Error(message);
				},
				showStatus: () => {},
				showHookConfirm: async () => true,
				prepareSessionSwitch: async () => {},
				unfocusSession: async () => {},
				eventController: { resetTranscriptAnchors: () => {} },
				resetObserverRegistry: () => {},
				clearTransientSessionUi: () => {},
				statusLine: { refresh: () => {}, resetActiveTime: () => {} },
				updateEditorBorderColor: () => {},
				renderInitialMessages: async () => {},
				reloadTodos: async () => {},
			};
			await new SelectorController(ctx as unknown as InteractiveModeContext).handleSessionDeleteCommand();
		} finally {
			await dispose();
		}
		expect({
			deleted: sessionFile !== undefined && !fs.existsSync(sessionFile),
			beforeDelete,
			afterDelete: recapsIn(getHistoryDbPath(agentDir), sessionId),
		}).toEqual({ deleted: true, beforeDelete: [RECAP], afterDelete: [] });
	});

	it("lists the process agent dir's sessions with the recaps of that dir's journal", async () => {
		const processRecap = "Moved the login form to the new router.";
		const local = SessionManager.create(dirs.cwd, undefined, new FileSessionStorage());
		addTurn(local);
		await local.flush();
		local.recordRecap(processRecap);
		const localId = local.getSessionId();
		await local.close();
		const { session, sessionManager, dispose } = await scopedSession(new FileSessionStorage());
		let projects: ArchiveProject[];
		let sessions: ArchiveSession[];
		let detail: ArchiveSessionDetail;
		try {
			sessionManager.recordRecap(RECAP);
			projects = await archive<ArchiveProject[]>({ action: "projects" }, dirs.cwd, session.sessionManager);
			sessions = await archive<ArchiveSession[]>({ action: "sessions" }, dirs.cwd, session.sessionManager);
			detail = await archive<ArchiveSessionDetail>(
				{ action: "session", id: localId },
				dirs.cwd,
				session.sessionManager,
			);
		} finally {
			await dispose();
		}
		expect({
			projects: projects.map(project => [project.latest.id, project.latest.recap]),
			sessions: sessions.map(listed => [listed.id, listed.recap]),
			session: detail.recaps.map(recap => recap.text),
		}).toEqual({
			projects: [[localId, processRecap]],
			sessions: [[localId, processRecap]],
			session: [processRecap],
		});
	});
});
