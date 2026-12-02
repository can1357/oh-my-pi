import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

async function corruptDatabase(dbPath: string): Promise<Uint8Array<ArrayBuffer>> {
	const db = new Database(dbPath);
	db.run("CREATE TABLE IF NOT EXISTS preserved (value TEXT)");
	// An unfinalized prepared statement would leave the closed connection a zombie
	// still holding the files, which Windows then refuses to quarantine.
	db.run("INSERT INTO preserved (value) VALUES (?)", ["salvage this data"]);
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();

	const damaged = await Bun.file(dbPath).bytes();
	// Keep the SQLite header valid while corrupting the first b-tree page type.
	// Opening the file succeeds, but reading its schema raises SQLITE_CORRUPT.
	damaged[100] = 0xff;
	await Bun.write(dbPath, damaged);
	return damaged;
}

async function expectQuarantinedDamage(dbPath: string, damaged: Uint8Array<ArrayBuffer>): Promise<void> {
	const prefix = `${path.basename(dbPath)}.corrupt-`;
	const backupNames = (await fs.readdir(path.dirname(dbPath))).filter(
		name => name.startsWith(prefix) && !name.endsWith("-wal") && !name.endsWith("-shm") && !name.endsWith("-journal"),
	);
	expect(backupNames).toHaveLength(1);
	expect(await Bun.file(path.join(path.dirname(dbPath), backupNames[0]!)).bytes()).toEqual(damaged);
}

async function recover<T>(
	file: string,
	open: (path: string) => T | Promise<T>,
	close: (storage: T) => void,
	seed: (storage: T, recovered: boolean) => unknown | Promise<unknown>,
	verifyEmpty: (storage: T) => void,
	verifyReopened: (storage: T) => void,
): Promise<void> {
	await using temp = await TempDir.create("@omp-storage-errors-");
	const dbPath = temp.join(file);
	async function withOpen(run: (storage: T) => unknown | Promise<unknown>) {
		const storage = await open(dbPath);
		try {
			await run(storage);
		} finally {
			close(storage);
		}
	}
	await withOpen(storage => seed(storage, false));
	const damaged = await corruptDatabase(dbPath);
	await withOpen(async storage => {
		verifyEmpty(storage);
		await seed(storage, true);
	});
	await withOpen(verifyReopened);
	await expectQuarantinedDamage(dbPath, damaged);
}

test("agent startup quarantines corruption and persists new usage", async () => {
	AgentStorage.close();
	await recover(
		"agent.db",
		path => AgentStorage.open(path),
		() => AgentStorage.close(),
		(storage, recovered) => storage.recordModelUsage(recovered ? "openai/recovered" : "openai/damaged"),
		storage => expect(storage.getModelUsageOrder()).toEqual([]),
		storage => expect(storage.getModelUsageOrder()).toEqual(["openai/recovered"]),
	);
});

test("history startup quarantines corruption and persists searchable prompts", async () => {
	HistoryStorage.close();
	await recover(
		"history.db",
		path => HistoryStorage.open(path),
		() => HistoryStorage.close(),
		(storage, recovered) =>
			recovered
				? storage.add("recovered searchable prompt", "/recovered", "recovered-session")
				: storage.add("damaged history prompt", "/damaged", "damaged-session"),
		storage => expect(storage.getRecent(10)).toEqual([]),
		storage =>
			expect(storage.search("searchable", 10)).toMatchObject([
				{ prompt: "recovered searchable prompt", cwd: "/recovered", sessionId: "recovered-session" },
			]),
	);
});

test("auth startup quarantines corruption and persists new credentials", async () => {
	await recover(
		"auth.db",
		path => SqliteAuthCredentialStore.open(path),
		storage => storage.close(),
		(storage, recovered) =>
			recovered
				? storage.saveApiKey("recovered-provider", "recovered-secret")
				: storage.saveApiKey("damaged-provider", "damaged-secret"),
		storage => {
			expect(storage.listProviders()).toEqual([]);
			expect(storage.getApiKey("damaged-provider")).toBeNull();
		},
		storage => expect(storage.getApiKey("recovered-provider")).toBe("recovered-secret"),
	);
});

test("concurrent agent and auth startup share one private recovered database", async () => {
	await using tempDir = await TempDir.create("@omp-storage-errors-");
	const dbPath = tempDir.join("agent.db");
	const damaged = await corruptDatabase(dbPath);

	AgentStorage.close();
	let auth: SqliteAuthCredentialStore | undefined;
	try {
		const [agent, openedAuth] = await Promise.all([
			AgentStorage.open(dbPath),
			SqliteAuthCredentialStore.open(dbPath),
		]);
		auth = openedAuth;
		agent.recordModelUsage("openai/concurrent-recovery");
		await auth.saveApiKey("concurrent-provider", "concurrent-secret");
		expect(agent.getModelUsageOrder()).toEqual(["openai/concurrent-recovery"]);
		expect(await agent.listAuthCredentials("concurrent-provider")).toMatchObject([
			{ credential: { type: "api_key", key: "concurrent-secret" } },
		]);
		if (process.platform !== "win32") {
			expect((await fs.stat(dbPath)).mode & 0o777).toBe(0o600);
		}
	} finally {
		auth?.close();
		AgentStorage.close();
	}
	await expectQuarantinedDamage(dbPath, damaged);
});
