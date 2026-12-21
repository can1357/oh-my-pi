import { beamState, owned } from "./helpers/Umnemopi1";
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { FACT_SESSION_READ_CAP, factRecall, recallEnhanced } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import {
	exportToDict,
	forgetWorking,
	get,
	getContext,
	getGlobalWorkingStats,
	getWorkingStats,
	importFromDict,
	invalidate,
	remember,
	rememberBatch,
	scratchpadClear,
	scratchpadRead,
	scratchpadWrite,
	updateWorking,
} from "@oh-my-pi/pi-mnemopi/core/beam/store";
import type { BeamEvent, BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { EpisodicGraph } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { openDatabase, transaction } from "@oh-my-pi/pi-mnemopi/db";
import { TempDir } from "@oh-my-pi/pi-utils";

const states: BeamMemoryState[] = [];

function makeState(sessionId = "session-a", events: BeamEvent[] = []): BeamMemoryState {
	const state = beamState(sessionId);
	state.authorId = "author-a";
	state.authorType = "user";
	state.channelId = "channel-a";
	state.eventEmitter = event => {
		events.push(event);
	};
	state.pluginManager = {
		emit: event => {
			events.push({ ...event, type: `plugin:${event.type}` });
		},
	};
	states.push(state);
	return state;
}

afterEach(() => {
	while (states.length > 0) states.pop()?.db.close();
});

function seedArtifacts({ db, sessionId }: BeamMemoryState, id: string): void {
	const gist = `gist_${id}`;
	const fact = `fact-${id}`;
	db.run("INSERT INTO annotations (memory_id, kind, value) VALUES (?, 'mentions', 'Alice')", [id]);
	db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[0.1]', 't')", [id]);
	db.run(
		"INSERT INTO facts (fact_id, session_id, subject, predicate, object, source_msg_id) VALUES (?, ?, 'Alice', 'is', 'User', ?)",
		[fact, sessionId, id],
	);
	db.run(
		"INSERT INTO memoria_facts (session_id, fact_type, key, value, source_memory_id) VALUES (?, 'name', 'name', 'Alice', ?)",
		[sessionId, id],
	);
	db.run("INSERT INTO gists (id, text, memory_id) VALUES (?, 'g', ?)", [gist, id]);
	db.run("INSERT INTO graph_edges (source, target, edge_type) VALUES (?, ?, 'ctx'), (?, ?, 'rel')", [
		id,
		gist,
		gist,
		fact,
	]);
}

function artifactCount({ db }: BeamMemoryState, id: string): number {
	const gist = `gist_${id}`;
	return db
		.query<{ count: number }, [string, string]>(`SELECT
		(SELECT COUNT(*) FROM annotations WHERE memory_id = ?1) +
		(SELECT COUNT(*) FROM memory_embeddings WHERE memory_id = ?1) +
		(SELECT COUNT(*) FROM facts WHERE source_msg_id = ?1) +
		(SELECT COUNT(*) FROM memoria_facts WHERE source_memory_id = ?1) +
		(SELECT COUNT(*) FROM gists WHERE memory_id = ?1) +
		(SELECT COUNT(*) FROM graph_edges WHERE source IN (?1, ?2) OR target IN (?1, ?2)) AS count`)
		.get(id, gist)!.count;
}

describe("beam store free functions", () => {
	it("remembers one item, deduplicates exact content, emits events, and keeps FTS in sync", () => {
		const events: BeamEvent[] = [];
		const beam = makeState("session-a", events);

		const id = remember(beam, "User prefers terse answers", {
			source: "conversation",
			importance: 0.8,
			metadata: { topic: "style" },
			veracity: "stated",
		});
		const duplicate = remember(beam, "User prefers terse answers", {
			importance: 0.9,
			veracity: "unknown",
		});

		expect(duplicate).toBe(id);
		expect(events.map(event => event.type)).toEqual([
			"MEMORY_ADDED",
			"plugin:MEMORY_ADDED",
			"MEMORY_UPDATED",
			"plugin:MEMORY_UPDATED",
		]);
		expect(get(beam, id)).toMatchObject({
			memory_store: "working",
			content: "User prefers terse answers",
			importance: 0.9,
			veracity: "stated",
		});
		expect(beam.db.query("SELECT id FROM fts_working WHERE fts_working MATCH ?").all("terse")).toEqual([{ id }]);
	});

	it("batch remembers items and returns context ordered by global scope, importance, then recency", () => {
		const beam = makeState();
		// Timestamps must stay inside the 24h working-memory TTL or trimWorkingMemory
		// drops them, so anchor them to "now" rather than a fixed (and eventually
		// stale) calendar date. Order: low-priority oldest, global, high newest.
		const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
		const ids = rememberBatch(
			beam,
			[
				{ content: "Local low priority", importance: 0.1, timestamp: minutesAgo(3) },
				{
					content: "Global rule always include",
					importance: 0.2,
					scope: "global",
					timestamp: minutesAgo(2),
				},
				{ content: "Local high priority", importance: 0.9, timestamp: minutesAgo(1) },
			],
			{ veracity: "imported" },
		);

		expect(ids).toHaveLength(3);
		expect(getContext(beam, 3).map(row => row.content)).toEqual([
			"Global rule always include",
			"Local high priority",
			"Local low priority",
		]);
		expect(getWorkingStats(beam)).toMatchObject({ total: 3, count: 3 });
		expect(getGlobalWorkingStats(beam)).toMatchObject({ total: 3, count: 3 });
	});

	it("updates, invalidates, gets episodic fallback, forgets with authorized annotation cascade, and reports scoped stats", () => {
		const beam = makeState();
		const id = remember(beam, "Old wording", { importance: 0.2 });
		beam.db.prepare("INSERT INTO annotations (memory_id, kind, value) VALUES (?, 'mentions', 'Alice')").run(id);
		beam.db
			.prepare(
				"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, metadata_json, veracity) VALUES (?, ?, 'sleep', ?, ?, 0.7, '{}', 'unknown')",
			)
			.run("episodic-1", "Episodic fallback", "2026-05-30T00:00:00.000Z", beam.sessionId);

		expect(updateWorking(beam, id, "New wording", 0.6)).toBe(true);
		expect(get(beam, id)?.content).toBe("New wording");
		expect(beam.db.query("SELECT id FROM fts_working WHERE fts_working MATCH ?").all("New")).toEqual([{ id }]);
		expect(get(beam, "episodic-1")?.memory_store).toBe("episodic");
		expect(getWorkingStats(beam, "author-a", "user", "channel-a")).toMatchObject({ total: 1 });
		expect(invalidate(beam, id, "replacement-1")).toBe(true);
		expect(getContext(beam, 10).some(row => row.id === id)).toBe(false);
		expect(forgetWorking(beam, id)).toBe(true);
		expect(get(beam, id)).toBeNull();
		expect(beam.db.prepare("SELECT COUNT(*) AS count FROM annotations WHERE memory_id = ?").get(id)).toEqual({
			count: 0,
		});
		expect(forgetWorking(beam, id)).toBe(false);
	});

	it("keeps scratchpad scoped to the active session", () => {
		const first = makeState("session-a");
		const second = { ...first, sessionId: "session-b" };
		scratchpadWrite(first, "draft note");
		scratchpadWrite(second, "other session note");
		expect(scratchpadRead(first).map(row => row.content)).toEqual(["draft note"]);
		scratchpadClear(first);
		expect(scratchpadRead(first)).toEqual([]);
		expect(scratchpadRead(second).map(row => row.content)).toEqual(["other session note"]);
	});

	it("exports and imports working memory, episodic memory, scratchpad, and consolidation log idempotently", () => {
		const source = makeState("source-session");
		const id = remember(source, "Exported working memory", { veracity: "tool", importance: 0.75 });
		scratchpadWrite(source, "portable scratch");
		source.db
			.prepare(
				"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, metadata_json, summary_of) VALUES ('episode-1', 'Exported episode', 'sleep', '2026-05-30T00:00:00.000Z', 'source-session', 0.6, '{}', ?)",
			)
			.run(id);
		source.db
			.prepare(
				"INSERT INTO consolidation_log (session_id, items_consolidated, summary_preview, created_at) VALUES ('source-session', 1, 'Exported', '2026-05-30T00:00:00.000Z')",
			)
			.run();

		const exported = exportToDict(source);
		expect(exported.working_memory as unknown[]).toHaveLength(1);
		expect(exported.scratchpad as unknown[]).toHaveLength(1);

		const dest = makeState("dest-session");
		expect(importFromDict(dest, exported)).toEqual({
			working_memory: { inserted: 1, skipped: 0, overwritten: 0 },
			episodic_memory: { inserted: 1, skipped: 0, overwritten: 0, embeddings_inserted: 0 },
			scratchpad: { inserted: 1, updated: 0 },
			consolidation_log: { inserted: 1 },
		});
		expect(importFromDict(dest, exported)).toMatchObject({
			working_memory: { inserted: 0, skipped: 1, overwritten: 0 },
			episodic_memory: { inserted: 0, skipped: 1, overwritten: 0 },
			scratchpad: { inserted: 0, updated: 1 },
			consolidation_log: { inserted: 1 },
		});
		expect(importFromDict(dest, exported, true)).toMatchObject({
			working_memory: { inserted: 0, skipped: 0, overwritten: 1 },
			episodic_memory: { inserted: 0, skipped: 0, overwritten: 1 },
		});
		expect(get(dest, id)?.content).toBe("Exported working memory");
		expect(dest.db.prepare("SELECT COUNT(*) AS count FROM scratchpad").get()).toEqual({ count: 1 });
		expect(scratchpadRead(dest).map(row => row.content)).toEqual([]);
	});

	it("retains durable rows and removes artifacts on trim, overwrite and forget (#4819)", () => {
		const beam = makeState("restore");
		const { db } = beam;
		new EpisodicGraph({ db });
		const timestamp = new Date(Date.now() - 1000 * 3_600_000).toISOString();
		for (const [id, trustTier] of [
			["durable", "IMPORTED"],
			["transient", "STATED"],
		]) {
			db.run(
				"INSERT INTO working_memory (id, content, source, timestamp, session_id, trust_tier) VALUES (?, ?, 'backup', ?, 'restore', ?)",
				[id, id, timestamp, trustTier],
			);
			seedArtifacts(beam, id);
		}
		importFromDict(
			beam,
			{
				working_memory: [
					{
						id: "restored",
						content: "restored fact",
						session_id: "restore",
						timestamp,
						trust_tier: "STATED",
						consolidated_at: null,
					},
				],
			},
			true,
		);
		const restored = db
			.query<{ consolidated_at: string | null }, []>(
				"SELECT consolidated_at FROM working_memory WHERE id = 'restored'",
			)
			.get();
		expect(restored?.consolidated_at).toEqual(expect.any(String));

		remember(beam, "fresh note", { source: "conversation" });
		expect(get(beam, "restored")?.content).toBe("restored fact");
		expect(get(beam, "durable")?.content).toBe("durable");
		expect(get(beam, "transient")).toBeNull();
		expect(artifactCount(beam, "durable")).toBe(7);
		expect(artifactCount(beam, "transient")).toBe(0);

		importFromDict(
			beam,
			{
				working_memory: [
					{ id: "durable", content: "fresh replacement", session_id: "restore", trust_tier: "IMPORTED" },
				],
			},
			true,
		);
		expect(get(beam, "durable")?.content).toBe("fresh replacement");
		expect(artifactCount(beam, "durable")).toBe(0);

		seedArtifacts(beam, "durable");
		expect(forgetWorking(beam, "durable")).toBe(true);
		expect(artifactCount(beam, "durable")).toBe(0);
	});
});

describe("fact-id read path (issue #4725)", () => {
	function insertFact(beam: BeamMemoryState, id: string, session = beam.sessionId): void {
		beam.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, confidence) VALUES (?, ?, 'service', 'uses', 'postgres database', '2026-05-30T00:00:00.000Z', 0.91)",
			[id, session],
		);
	}

	it("resolves an id surfaced by fact recall to a read-only fact row", async () => {
		const beam = makeState();
		insertFact(beam, "fact-postgres");

		const results = await recallEnhanced(beam, "postgres", 5, { includeFacts: true });
		const surfaced = results.find(result => result.source === "facts");
		expect(surfaced?.id).toBe("fact-postgres");

		// memory://<id> reads and memory_edit both resolve ids via get(); a
		// surfaced fact id must not be a dead end.
		const row = get(beam, "fact-postgres");
		expect(row).toMatchObject({
			id: "fact-postgres",
			content: "service uses postgres database",
			source: "facts",
			importance: 0.91,
			session_id: beam.sessionId,
			memory_store: "fact",
		});
		expect(JSON.parse(String(row?.metadata))).toMatchObject({
			subject: "service",
			predicate: "uses",
			object: "postgres database",
		});
	});

	it("keeps fact reads session-scoped like fact recall, honoring explicit global scope", () => {
		const beam = makeState();
		insertFact(beam, "fact-other", "session-other");
		expect(get(beam, "fact-other")).toBeNull();

		beam.db.run("ALTER TABLE facts ADD COLUMN scope TEXT DEFAULT 'session'");
		beam.db.run("UPDATE facts SET scope = 'global' WHERE fact_id = 'fact-other'");
		expect(get(beam, "fact-other")?.memory_store).toBe("fact");
	});

	it("keeps working rows first on id collision and never deletes facts via forgetWorking", () => {
		const beam = makeState();
		insertFact(beam, "shared-id");
		const workingId = remember(beam, "working row shadowing a fact id");
		beam.db.prepare("UPDATE working_memory SET id = ? WHERE id = ?").run("shared-id", workingId);

		expect(get(beam, "shared-id")?.memory_store).toBe("working");

		expect(forgetWorking(beam, "shared-id")).toBe(true);
		expect(forgetWorking(beam, "shared-id")).toBe(false);
		expect(get(beam, "shared-id")?.memory_store).toBe("fact");
	});
});

describe("consolidated memory retirement", () => {
	it("keeps retired facts out of recall without retiring unrelated memories", async () => {
		using memory = owned(new Mnemopi({ dbPath: ":memory:", noEmbeddings: true, llm: false }));

		const timestamp = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
		const retired = memory.remember("Orchid deployment requires the violet release branch.", {
			source: "retired",
			timestamp,
		});
		const sibling = memory.remember("Jasmine releases require signed artifacts.", {
			source: "retired",
			timestamp,
		});
		const kept = memory.remember("Cobalt backup requires quarterly recovery drills.", {
			source: "kept",
			timestamp,
		});
		memory.sleep();
		const recall = (query: string) => memory.recallEnhanced(query, 5, { includeFacts: true });
		expect((await recall("orchid")).map(row => row.id)).toEqual([retired]);

		expect(memory.beam.invalidate(retired)).toBe(true);

		expect(await recall("orchid")).toEqual([]);
		expect((await recall("cobalt")).map(row => row.id)).toEqual([kept]);
		expect((await recall("jasmine")).map(row => row.id)).toEqual([sibling]);
	});

	it("rolls back source retirement when a linked summary cannot be retired", async () => {
		using memory = owned(new Mnemopi({ dbPath: ":memory:", noEmbeddings: true, llm: false }));

		const id = memory.remember("Orchid deployment requires the violet release branch.", {
			timestamp: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
		});
		memory.sleep();
		memory.db.run(`
				CREATE TEMP TRIGGER prevent_summary_retirement
				BEFORE UPDATE OF valid_until ON episodic_memory
				BEGIN SELECT RAISE(ABORT, 'blocked episode retirement'); END
			`);

		expect(() => memory.beam.invalidate(id)).toThrow("blocked episode retirement");
		expect((await memory.recallEnhanced("orchid")).map(row => row.id)).toEqual([id]);
	});
});

describe("reads by key", () => {
	/** The query plan of each statement `act` sends to `beam.db` whose SQL matches `table`. */
	function plansNaming(beam: BeamMemoryState, table: RegExp, act: () => void): string[] {
		const spies = [spyOn(beam.db, "query"), spyOn(beam.db, "prepare"), spyOn(beam.db, "run")];
		let statements: string[];
		try {
			act();
			statements = spies.flatMap(spy => spy.mock.calls.map(call => String(call[0])));
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		return statements
			.filter(sql => table.test(sql) && !/^\s*(PRAGMA|EXPLAIN)/i.test(sql))
			.flatMap(sql => {
				// A cached EXPLAIN of a write stays open and blocks the next COMMIT.
				using explain = beam.db.prepare<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`);
				return explain.all().map(row => row.detail);
			});
	}

	// If this regresses, storing a memory reads every stored memory of its session to look for a duplicate.
	it("looks a duplicate up by session and content opening through an index", () => {
		const beam = makeState("session-a");
		const id = remember(beam, "Orchid deploys from the violet branch");
		let again = "";

		const plans = plansNaming(beam, /\bworking_memory\b/, () => {
			again = remember(beam, "Orchid deploys from the violet branch");
		});

		expect(again).toBe(id);
		expect(plans.some(detail => /\bINDEX idx_wm_session_content\b/.test(detail))).toBe(true);
	});

	// If this regresses, a memory sharing its first 100 characters with others is stored as a duplicate of one of
	// them, or a duplicate resolves to a newer copy than the oldest.
	it("finds the oldest exact copy among memories sharing a 100-character opening", () => {
		const beam = makeState("session-a");
		const opening = "Release checklist step ".padEnd(100, ".");
		const insert = beam.db.prepare(
			"INSERT INTO working_memory (id, content, timestamp, session_id) VALUES (?, ?, ?, 'session-a')",
		);
		const timestamp = new Date().toISOString();
		for (let i = 0; i < 50; i++) insert.run(`wm-${i}`, `${opening} item ${i}`, timestamp);
		insert.run("wm-copy", `${opening} item 7`, timestamp);
		insert.finalize();

		expect(remember(beam, `${opening} item 7`)).toBe("wm-7");
		expect(remember(beam, `${opening} item 50`)).not.toMatch(/^wm-/);
		expect(remember(beam, opening)).not.toMatch(/^wm-/);
	});

	// If this regresses, invalidating a memory reads every episodic summary to find the ones built from it, or an
	// existing store's summaries are no longer retired with their sources after the upgrade.
	it("retires an existing store's summaries of a memory through an index once it opens", () => {
		const beam = makeState("session-a");
		// The schema a store had before summaries were linked to their sources.
		for (const statement of [
			"DROP TRIGGER IF EXISTS em_summary_ai",
			"DROP TRIGGER IF EXISTS em_summary_au",
			"DROP TRIGGER IF EXISTS em_summary_ad",
			"DROP TABLE IF EXISTS episodic_summary_sources",
		]) {
			beam.db.run(statement);
		}
		remember(beam, "Orchid deploys from the violet branch", { memoryId: "wm-b" });
		beam.db.run(
			"INSERT INTO episodic_memory (id, content, session_id, summary_of) VALUES ('ep-ab', 'Orchid notes', 'session-a', 'wm-a,wm-b'), ('ep-bb', 'Other notes', 'session-a', 'wm-bb')",
		);

		initBeam(beam.db);
		const plans = plansNaming(beam, /\bepisodic_memory\b/, () => {
			expect(invalidate(beam, "wm-b", "wm-b2")).toBe(true);
		});

		expect([get(beam, "ep-ab")?.superseded_by, get(beam, "ep-bb")?.superseded_by]).toEqual(["wm-b2", null]);
		expect(plans.filter(detail => /^SCAN episodic_memory\b/.test(detail))).toEqual([]);
	});

	// If this regresses, invalidating a memory whose id holds no entry (only commas) reads every episodic
	// summary, or no longer retires the summaries whose empty entries its id matches.
	it("retires the summaries an id of commas matches through the link table", () => {
		const beam = makeState("session-a");
		remember(beam, "Orchid deploys from the violet branch", { memoryId: "," });
		beam.db.run(
			"INSERT INTO episodic_memory (id, content, session_id, summary_of) VALUES ('ep-empty', 'Two empty entries', 'session-a', ',,')",
		);

		const plans = plansNaming(beam, /\bepisodic_memory\b/, () => {
			expect(invalidate(beam, ",", "replacement")).toBe(true);
		});

		expect(get(beam, "ep-empty")?.superseded_by).toBe("replacement");
		expect(plans.filter(detail => /^SCAN episodic_memory\b/.test(detail))).toEqual([]);
	});

	// If this regresses, forgetting a memory reads every row of each memoria table to drop the rows extracted from it.
	it("drops the memoria rows extracted from a forgotten memory through indexes", () => {
		const beam = makeState("session-a");
		const id = remember(beam, "Alice prefers green tea");
		const tables = [
			"memoria_facts",
			"memoria_instructions",
			"memoria_kg",
			"memoria_preferences",
			"memoria_timelines",
		];
		for (const table of tables) {
			beam.db.run(
				`INSERT INTO ${table} (session_id, source_memory_id) VALUES ('session-a', ?), ('session-a', 'other')`,
				[id],
			);
		}

		const plans = plansNaming(beam, /\bmemoria_\w+/, () => {
			expect(forgetWorking(beam, id)).toBe(true);
		});

		const left = tables.map(table =>
			beam.db
				.query<{ source_memory_id: string }, []>(`SELECT source_memory_id FROM ${table}`)
				.all()
				.map(row => row.source_memory_id),
		);
		expect(left).toEqual(tables.map(() => ["other"]));
		expect(plans.filter(detail => detail.startsWith("SCAN memoria_"))).toEqual([]);
	});

	// If this regresses, forgetting or trimming a working memory reads every gist in the store to delete its own, or an
	// existing store still does after it opens.
	it("serves the delete of a forgotten memory's gists", () => {
		const beam = makeState("session-a");
		const graph = new EpisodicGraph({ db: beam.db });
		const id = remember(beam, "Orchid deploys from the violet branch");
		graph.storeGist(graph.extractGist("Orchid deploys from the violet branch", id), id);
		// The schema a store had before its gists were indexed by memory id.
		beam.db.run("DROP INDEX IF EXISTS idx_gists_memory_id");
		new EpisodicGraph({ db: beam.db });
		const gists = beam.db.query<{ id: string }, [string]>("SELECT id FROM gists WHERE memory_id = ?");
		expect(gists.all(id)).toEqual([{ id: `gist_${id}` }]);

		const plans = plansNaming(beam, /\bgists\b/, () => {
			expect(forgetWorking(beam, id)).toBe(true);
		});

		expect(gists.all(id)).toEqual([]);
		expect(plans.filter(detail => /^SCAN gists\b/.test(detail))).toEqual([]);
		expect(plans.some(detail => /^SEARCH gists USING (COVERING )?INDEX idx_gists_memory_id\b/.test(detail))).toBe(
			true,
		);
	});

	// If this regresses, recalling facts by a word part of one or two letters reads every stored fact.
	it("reads facts for a two-letter word part through the session index", () => {
		const beam = makeState("session-a");
		beam.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-xy', 'session-a', 'team', 'ships', 'abxycd builds')",
		);

		const plans = plansNaming(beam, /\bfacts\b/, () => {
			factRecall(beam, "xy", 5);
		});

		expect(plans.some(detail => /^SEARCH facts USING (COVERING )?INDEX idx_facts_session_id\b/.test(detail))).toBe(
			true,
		);
		expect(plans.filter(detail => /^SCAN facts\b/.test(detail))).toEqual([]);
	});

	// If this regresses, recalling facts by a word part the word index cannot match reads every stored fact, or an
	// existing store's facts are not found by word part after the upgrade.
	it("recalls an existing store's facts by word part through the trigram index once it opens", () => {
		const beam = makeState("session-a");
		// The schema a store had before the trigram index.
		for (const statement of [
			"DROP TRIGGER IF EXISTS facts_trigram_ai",
			"DROP TRIGGER IF EXISTS facts_trigram_ad",
			"DROP TRIGGER IF EXISTS facts_trigram_au",
			"DROP TABLE IF EXISTS fts_facts_trigram",
		]) {
			beam.db.run(statement);
		}
		beam.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-rollout', 'session-a', 'team', 'runs', 'weekly rollouts'), ('fact-other', 'session-a', 'team', 'uses', 'tea')",
		);
		// A session over the read cap: a smaller one reads its facts through the session index instead.
		const filler = beam.db.prepare(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, 'session-a', 'team', 'runs', ?)",
		);
		beam.db.transaction(() => {
			for (let i = 0; i < FACT_SESSION_READ_CAP; i++) filler.run(`fact-filler-${i}`, `canary builds ${i}`);
		})();
		filler.finalize();

		initBeam(beam.db);
		let found: (string | undefined)[] = [];
		const plans = plansNaming(beam, /\bfacts\b/, () => {
			found = factRecall(beam, "rollout", 5).map(fact => fact.fact_id);
		});

		expect(found).toEqual(["fact-rollout"]);
		expect(plans.some(detail => detail.includes("fts_facts_trigram"))).toBe(true);
		expect(plans.filter(detail => /^SCAN facts\b/.test(detail))).toEqual([]);
	});

	/** The facts the fallback keeps: a scan of the session's facts with the `LIKE` test, in rowid order. */
	function scanned(beam: BeamMemoryState, token: string, limit: number): string[] {
		const pattern = `%${token}%`;
		return beam.db
			.query<{ fact_id: string }, [string, string, string, string, number]>(
				"SELECT fact_id FROM facts WHERE (subject LIKE ? OR predicate LIKE ? OR object LIKE ?) AND session_id = ? ORDER BY rowid LIMIT ?",
			)
			.all(pattern, pattern, pattern, beam.sessionId, limit)
			.map(row => row.fact_id);
	}

	// If this regresses, a small session's substring recall walks every posting of the token in the whole bank,
	// slower than the full scan it replaced, or a session over the cap reads all its facts.
	it("reads a small session through the session index and a session over the cap through the trigram index", () => {
		const small = makeState("session-a");
		const insert = small.db.prepare(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, ?, 'team', 'runs', ?)",
		);
		small.db.transaction(() => {
			for (let i = 0; i < FACT_SESSION_READ_CAP + 10; i++)
				insert.run(`fact-b-${i}`, "session-b", `weekly rollouts ${i}`);
			insert.run("fact-a-match", "session-a", "nightly rollouts");
			for (let i = 0; i < 20; i++) insert.run(`fact-a-${i}`, "session-a", `canary builds ${i}`);
		})();
		insert.finalize();
		const large: BeamMemoryState = { ...small, sessionId: "session-b" };
		const names = (plans: string[], index: string) => plans.some(detail => new RegExp(`\\b${index}\\b`).test(detail));

		let smallFacts: (string | undefined)[] = [];
		const smallPlans = plansNaming(small, /\bfacts\b/, () => {
			smallFacts = factRecall(small, "rollout", 5).map(fact => fact.fact_id);
		});
		let largeFacts: (string | undefined)[] = [];
		const largePlans = plansNaming(large, /\bfacts\b/, () => {
			largeFacts = factRecall(large, "rollout", 5).map(fact => fact.fact_id);
		});

		expect({
			small: [names(smallPlans, "idx_facts_session_id"), names(smallPlans, "fts_facts_trigram")],
			large: names(largePlans, "fts_facts_trigram"),
		}).toEqual({ small: [true, false], large: true });
		expect(smallFacts).toEqual(scanned(small, "rollout", 5));
		expect(largeFacts).toEqual(scanned(large, "rollout", 5));
	});

	// If this regresses, a session whose scope holds exactly the cap walks every trigram posting of the token in the
	// bank, or one holding a fact more reads all its facts through the session index; global facts count toward the
	// cap, and other sessions' private facts do not.
	it("reads a session at the cap through the session index and one fact over it through the trigram index", () => {
		const beam = makeState("session-a");
		// A bank with `scope`, whose global facts every session sees.
		beam.db.run("ALTER TABLE facts ADD COLUMN scope TEXT");
		initBeam(beam.db);
		const insert = beam.db.prepare(
			"INSERT INTO facts (fact_id, session_id, scope, subject, predicate, object) VALUES (?, ?, ?, 'team', 'runs', ?)",
		);
		beam.db.transaction(() => {
			insert.run("fact-global", "session-c", "global", "global rollouts");
			for (let i = 0; i < FACT_SESSION_READ_CAP - 1; i++)
				insert.run(`fact-a-${i}`, "session-a", null, `rollouts ${i}`);
			insert.run("fact-b-private", "session-b", null, "private rollouts");
		})();
		const readsTrigram = () =>
			plansNaming(beam, /\bfacts\b/, () => factRecall(beam, "rollout", 5)).some(detail =>
				detail.includes("fts_facts_trigram"),
			);

		const atCap = readsTrigram();
		insert.run("fact-a-over", "session-a", null, "rollouts over the cap");
		insert.finalize();
		const overCap = readsTrigram();

		expect({ atCap, overCap }).toEqual({ atCap: false, overCap: true });
	});
});

describe("graph fact writes", () => {
	const fact = {
		id: "fact-team",
		subject: "team",
		predicate: "ships",
		object: "weekly rollouts",
		timestamp: new Date().toISOString(),
		confidence: 0.7,
	};

	// If this regresses, storing a fact again under its id leaves the replaced text in the full-text indexes of
	// facts: recall still visits the replaced row for its old words, and FTS5's integrity check fails.
	it("replaces a fact's old words with its new ones when the graph stores the fact again", () => {
		const beam = makeState("session-a");
		const graph = new EpisodicGraph({ db: beam.db });
		graph.storeFact(fact, "wm-1", "session-a");
		graph.storeFact({ ...fact, object: "monthly batches" }, "wm-1", "session-a");

		const stored = beam.db
			.query<{ rowid: number }, [string]>("SELECT rowid FROM facts WHERE fact_id = ?")
			.all("fact-team")
			.map(row => row.rowid);
		for (const index of ["fts_facts", "fts_facts_trigram"]) {
			const [old, current] = ["weekly", "monthly"].map(word =>
				beam.db
					.query<{ rowid: number }, [string]>(`SELECT rowid FROM ${index} WHERE ${index} MATCH ?`)
					.all(word)
					.map(row => row.rowid),
			);
			expect({ index, old, current }).toEqual({ index, old: [], current: stored });
			beam.db.run(`INSERT INTO ${index}(${index}, rank) VALUES ('integrity-check', 1)`);
		}
	});

	// If this regresses, a caller that catches a failed store of a fact and commits its own transaction loses the
	// fact stored before under that id.
	it("keeps the stored fact when storing it again fails inside a caller's transaction", () => {
		const beam = makeState("session-a");
		const graph = new EpisodicGraph({ db: beam.db });
		graph.storeFact(fact, "wm-1", "session-a");
		beam.db.run(
			"CREATE TEMP TRIGGER block_fact_insert BEFORE INSERT ON facts BEGIN SELECT RAISE(ABORT, 'blocked fact insert'); END",
		);

		transaction(beam.db, () => {
			expect(() => graph.storeFact({ ...fact, object: "monthly batches" }, "wm-1", "session-a")).toThrow(
				"blocked fact insert",
			);
		});

		expect(graph.getFact("fact-team")?.object).toBe("weekly rollouts");
	});
});

describe("a trigram index that holds postings of replaced facts", () => {
	// SQLite preserves whitespace in stored definitions, so this matches the earlier schema's text.
	const EARLIER_TRIGRAM_DDL = `CREATE VIRTUAL TABLE fts_facts_trigram USING fts5(
			subject, predicate, object, content='facts', tokenize='trigram case_sensitive 0'
		)`;

	function trigramIntegrityCheck(db: Database): void {
		db.run("INSERT INTO fts_facts_trigram(fts_facts_trigram, rank) VALUES ('integrity-check', 1)");
	}

	function trigramMatches(db: Database, word: string): number[] {
		return db
			.query<{ rowid: number }, [string]>("SELECT rowid FROM fts_facts_trigram WHERE fts_facts_trigram MATCH ?")
			.all(`"${word}"`)
			.map(row => row.rowid);
	}

	function makeStale(db: Database): number {
		db.run("DROP TABLE fts_facts_trigram");
		db.run(EARLIER_TRIGRAM_DDL);
		db.run("INSERT INTO fts_facts_trigram(fts_facts_trigram) VALUES ('rebuild')");
		using store = db.prepare(
			"INSERT OR REPLACE INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-1', 'session-a', 'service', 'uses', ?)",
		);
		store.run("amber lantern");
		store.run("violet kettle");
		expect(() => trigramIntegrityCheck(db)).toThrow();
		expect(trigramMatches(db, "amber")).not.toEqual([]);
		return db.query<{ rowid: number }, []>("SELECT rowid FROM facts WHERE fact_id = 'fact-1'").get()?.rowid ?? -1;
	}

	function expectRepaired(db: Database, rowid: number): void {
		expect(() => trigramIntegrityCheck(db)).not.toThrow();
		expect(trigramMatches(db, "amber")).toEqual([]);
		expect(trigramMatches(db, "violet")).toEqual([rowid]);
	}

	// If this regresses, opening an older store leaves replaced facts' old words in the trigram index.
	it("is made again at the next open", () => {
		const beam = makeState("session-a");
		const rowid = makeStale(beam.db);

		initBeam(beam.db);

		expectRepaired(beam.db, rowid);
	});

	// If this regresses, a repair is lost under contention or a repaired store needs the write lock at every open.
	it("repairs after the write lock is free and later opens need no write lock", () => {
		using dir = TempDir.createSync("mnemopi-trigram-repair-");
		const dbPath = dir.join("mnemopi.db");
		using db = openDatabase(dbPath);
		initBeam(db);
		const rowid = makeStale(db);
		using writer = openDatabase(dbPath);
		db.run("PRAGMA busy_timeout = 0");
		writer.run("BEGIN IMMEDIATE");
		try {
			expect(() => initBeam(db)).toThrow(/locked/);
			expect(db.query("SELECT sql FROM sqlite_master WHERE name = 'fts_facts_trigram'").get()).toEqual({
				sql: EARLIER_TRIGRAM_DDL,
			});
		} finally {
			writer.run("ROLLBACK");
		}

		initBeam(db);
		expectRepaired(db, rowid);

		writer.run("BEGIN IMMEDIATE");
		try {
			initBeam(db);
			expect(trigramMatches(db, "amber")).toEqual([]);
			expect(trigramMatches(db, "violet")).toEqual([rowid]);
		} finally {
			writer.run("ROLLBACK");
		}
	});

	// If this regresses, a failed rebuild loses the earlier index or prevents a later open from repairing it.
	it("rolls a failed rebuild back and retries at a later open", () => {
		const beam = makeState("session-a");
		const rowid = makeStale(beam.db);
		// Unindexed rows force the rebuild to allocate pages beyond the store's current size.
		beam.db.run("DROP TRIGGER facts_trigram_ai");
		using insert = beam.db.prepare(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, 'session-a', 'team', 'keeps', ?)",
		);
		beam.db.transaction(() => {
			for (let i = 0; i < 2_000; i++) insert.run(`unindexed-${i}`, `pewter compass ${i}`);
		})();
		beam.db.run(`CREATE TRIGGER facts_trigram_ai AFTER INSERT ON facts BEGIN
			INSERT INTO fts_facts_trigram(rowid, subject, predicate, object) VALUES (new.rowid, new.subject, new.predicate, new.object);
		END`);
		const { page_count } = beam.db.query<{ page_count: number }, []>("PRAGMA page_count").get() ?? { page_count: 0 };
		beam.db.run(`PRAGMA max_page_count = ${page_count}`);

		expect(() => initBeam(beam.db)).toThrow(/full/);
		expect(beam.db.query("SELECT sql FROM sqlite_master WHERE name = 'fts_facts_trigram'").get()).toEqual({
			sql: EARLIER_TRIGRAM_DDL,
		});
		expect(() => trigramIntegrityCheck(beam.db)).toThrow();

		beam.db.run("PRAGMA max_page_count = 1073741823");
		initBeam(beam.db);
		expectRepaired(beam.db, rowid);
	});
});
