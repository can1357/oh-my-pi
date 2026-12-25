import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

let tempDir: TempDir | null = null;

async function freshStorage(prefix = "omp-history-session-"): Promise<{ storage: HistoryStorage; dbPath: string }> {
	tempDir = TempDir.createSync(`${prefix}`);
	const dbPath = tempDir.join("history.db");
	HistoryStorage.close();
	return { storage: HistoryStorage.open(dbPath), dbPath };
}

/** Drain the 100ms insert batch window, then await the pending writes. */
async function flush(...writes: Promise<void>[]): Promise<void> {
	vi.advanceTimersByTime(100);
	await Promise.all(writes);
}

beforeEach(() => {
	HistoryStorage.close();
	vi.useFakeTimers();
});

afterEach(async () => {
	HistoryStorage.close();
	vi.useRealTimers();
	if (tempDir) {
		await Bun.sleep(0);
		await tempDir.remove().catch(() => {});
		tempDir = null;
	}
});

describe("HistoryStorage session linkage", () => {
	it("persists the originating session id and surfaces it on recent + search", async () => {
		const { storage } = await freshStorage();
		await flush(storage.add("deploy the service", "/repo", "session-abc"));

		expect(storage.getRecent(10)[0]?.sessionId).toBe("session-abc");
		expect(storage.search("deploy", 10)[0]?.sessionId).toBe("session-abc");
	});

	it("falls back to the session resolver when no explicit id is passed", async () => {
		const { storage } = await freshStorage();
		storage.setSessionResolver(() => "resolved-session");
		await flush(storage.add("run the tests", "/repo"));

		expect(storage.getRecent(10)[0]?.sessionId).toBe("resolved-session");
	});

	it("prefers an explicit session id over the resolver", async () => {
		const { storage } = await freshStorage();
		storage.setSessionResolver(() => "resolved-session");
		await flush(storage.add("explicit wins", "/repo", "explicit-session"));

		expect(storage.getRecent(10)[0]?.sessionId).toBe("explicit-session");
	});

	it("captures the session active at add() time, not at flush time", async () => {
		const { storage } = await freshStorage();
		let current = "first-session";
		storage.setSessionResolver(() => current);
		// Both adds land in the same batch window; the session must be bound when
		// each prompt is submitted, not when the shared batch is written.
		const a = storage.add("prompt in first", "/repo");
		current = "second-session";
		const b = storage.add("prompt in second", "/repo");
		await flush(a, b);

		const byPrompt = new Map(storage.getRecent(10).map(e => [e.prompt, e.sessionId]));
		expect(byPrompt.get("prompt in first")).toBe("first-session");
		expect(byPrompt.get("prompt in second")).toBe("second-session");
	});

	it("normalizes an empty session id to null", async () => {
		const { storage } = await freshStorage();
		storage.setSessionResolver(() => "");
		await flush(storage.add("no session", "/repo"));

		expect(storage.getRecent(10)[0]?.sessionId).toBeUndefined();
	});

	it("adds session_id to a pre-existing schema and leaves legacy rows unstamped", async () => {
		tempDir = TempDir.createSync("omp-history-session-migrate-");
		const dbPath = tempDir.join("history.db");
		const legacyDb = new Database(dbPath);
		legacyDb.exec(`
			CREATE TABLE history (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				prompt TEXT NOT NULL,
				created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
				cwd TEXT
			);
		`);
		legacyDb.prepare("INSERT INTO history (prompt, cwd) VALUES (?, ?)").run("legacy prompt", "/legacy");
		legacyDb.close();

		HistoryStorage.close();
		const storage = HistoryStorage.open(dbPath);
		await flush(storage.add("new prompt", "/new", "session-xyz"));

		const byPrompt = new Map(storage.getRecent(10).map(e => [e.prompt, e.sessionId]));
		expect(byPrompt.get("legacy prompt")).toBeUndefined();
		expect(byPrompt.get("new prompt")).toBe("session-xyz");

		const verify = new Database(dbPath, { readonly: true });
		try {
			const columns = verify.prepare("PRAGMA table_info(history)").all() as Array<{ name: string }>;
			expect(columns.some(col => col.name === "session_id")).toBe(true);
		} finally {
			verify.close();
		}
	});
});

describe("HistoryStorage.matchingSessionExcerpts", () => {
	it("returns matching session ids ordered by recency, de-duplicated", async () => {
		const { storage } = await freshStorage();
		await flush(
			storage.add("deploy alpha", "/r", "sess-1"),
			storage.add("deploy beta", "/r", "sess-1"),
			storage.add("deploy gamma", "/r", "sess-2"),
		);

		// Most recent matching prompt first; sess-1 appears once despite two prompts.
		expect([...storage.matchingSessionExcerpts("deploy", 100)]).toEqual([
			["sess-2", "deploy gamma"],
			["sess-1", "deploy beta"],
		]);
	});

	it("shows the later matching passage before and after it is written", async () => {
		const { storage } = await freshStorage();
		await flush(storage.add("unrelated first request", "/r", "session"));
		const write = storage.add(`${"background ".repeat(100)}diagnose latency`, "/r", "session");
		const queued = storage.matchingSessionExcerpts("latency").get("session");
		expect(queued).toMatch(/^….{0,100}diagnose latency$/);
		await flush(write);
		expect(storage.matchingSessionExcerpts("latency").get("session")).toBe(queued);
	});

	it("counts sessions, not prompts, toward the limit", async () => {
		const { storage } = await freshStorage();
		await flush(
			storage.add("apple docs", "/r", "older"),
			storage.add("apple notes", "/r", "recent"),
			storage.add("apple guide", "/r", "recent"),
			storage.add("apple orphan", "/r"),
		);
		expect([...storage.matchingSessionExcerpts("app", 2)]).toEqual([
			["recent", "apple guide"],
			["older", "apple docs"],
		]);
	});

	it("merges pending word-prefix matches and suppresses their superseded provenance", async () => {
		const { storage } = await freshStorage();
		await flush(
			storage.add("apple documentation", "/r", "former"),
			storage.add("apple docset", "/r", "stored"),
			storage.add("pineapple doctor", "/r", "infix"),
		);
		const writes = [
			storage.add("apple documentation", "/r", "intermediate"),
			storage.add("apple documentation", "/r"),
			storage.add("Apple documents", "/r", "pending"),
		];
		expect([...storage.matchingSessionExcerpts("apple-doc")]).toEqual([
			["pending", "Apple documents"],
			["stored", "apple docset"],
		]);
		await flush(...writes);
		expect([...storage.matchingSessionExcerpts("apple-doc")]).toEqual([
			["pending", "Apple documents"],
			["stored", "apple docset"],
		]);
	});

	it("keeps a waiting resubmission that only the full-text index matches, under its new session", async () => {
		const { storage } = await freshStorage();
		// The lowercase query ends in a final sigma, the prompts have a medial one there.
		const same = "διόρθωσε το οδοστρωμα";
		const moved = "καθάρισε το οδοστρωμα";
		await flush(storage.add(same, "/r", "same"), storage.add(moved, "/r", "former"));
		const writes = [storage.add(same, "/r", "same"), storage.add(moved, "/r", "latter")];
		const expected: [string, string][] = [
			["latter", moved],
			["same", same],
		];
		expect([...storage.matchingSessionExcerpts("ΟΔΟΣ")]).toEqual(expected);
		expect([...storage.matchingSessionExcerpts("ΟΔΟΣ", 10, new Set(["former", "same"]))]).toEqual([["same", same]]);
		expect([...storage.matchingSessionExcerpts("absent")]).toEqual([]);
		await flush(...writes);
		expect([...storage.matchingSessionExcerpts("ΟΔΟΣ")]).toEqual(expected);
	});

	it("limits matches and prompt reads to the requested session ids when scoped", async () => {
		const { storage } = await freshStorage();
		await flush(
			storage.add("apple design in other repo", "/other", "other-1"),
			storage.add("apple design in another repo", "/other", "other-2"),
			storage.add("apple design in target repo", "/target", "target-1"),
		);
		expect([...storage.matchingSessionExcerpts("apple design", 1, new Set(["target-1"]))]).toEqual([
			["target-1", "apple design in target repo"],
		]);
	});

	it("skips prompts that have no recorded session", async () => {
		const { storage } = await freshStorage();
		await flush(storage.add("orphan prompt", "/r"));

		expect([...storage.matchingSessionExcerpts("orphan", 100)]).toEqual([]);
	});

	it("returns no session ids when nothing matches", async () => {
		const { storage } = await freshStorage();
		await flush(storage.add("deploy alpha", "/r", "sess-1"));

		expect([...storage.matchingSessionExcerpts("nonexistent", 100)]).toEqual([]);
	});
});
