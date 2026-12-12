import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	consolidateToEpisodic,
	degradeEpisodic,
	extractAndStoreFacts,
	getConsolidationLog,
	getContaminated,
	getEpisodicStats,
	getMemoriaStats,
	memoriaRetrieve,
	sleep,
	sleepAllSessions,
} from "@oh-my-pi/pi-mnemopi/core/beam/consolidate";
import { recall } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { REGEX_EXTRACTION_MAX_INPUT_CHARS } from "@oh-my-pi/pi-mnemopi/core/entities";
import { closeQuietly } from "@oh-my-pi/pi-mnemopi/db";
import { beamState } from "./helpers/Umnemopi1";

function oldIso(hours = 20): string {
	return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function insertWorking(
	db: Database,
	id: string,
	sessionId: string,
	content: string,
	source = "conversation",
	memoryType = "unknown",
): void {
	db.run(
		`INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, veracity, scope, memory_type, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[id, content, source, oldIso(), sessionId, 0.7, "true", "session", memoryType, oldIso()],
	);
}

const opened: Database[] = [];

function trackedState(sessionId = "s1"): BeamMemoryState {
	const beam = beamState(sessionId);
	beam.authorId = "author-1";
	beam.authorType = "user";
	opened.push(beam.db);
	return beam;
}

afterEach(() => {
	while (opened.length > 0) {
		const db = opened.pop();
		if (db !== undefined) closeQuietly(db);
	}
});

describe("beam consolidation free functions", () => {
	it("consolidates the episode, source attribution and graph in the same write (#2435)", () => {
		const beam = trackedState();
		const content = "Alice deployed the staging cluster checklist";
		insertWorking(beam.db, "wm1", "s1", content);
		const id = consolidateToEpisodic(beam, content, ["wm1"], "consolidation", 0.8, { veracity: "true" });
		expect(
			beam.db.query("SELECT content, summary_of, session_id, veracity FROM episodic_memory WHERE id = ?").get(id),
		).toEqual({
			content,
			summary_of: "wm1",
			session_id: "s1",
			veracity: "true",
		});
		expect(getEpisodicStats(beam).total).toBe(1);
		const gist = `gist_${id}`;
		expect(beam.db.query("SELECT id FROM gists WHERE memory_id = ?").get(id)).toEqual({ id: gist });
		expect(
			beam.db.query("SELECT target FROM graph_edges WHERE source = ? AND edge_type = 'ctx'").all(id),
		).toContainEqual({ target: gist });
	});

	it("consolidates all eligible sessions and indexes each resulting episodic gist (#2435)", () => {
		const beam = trackedState("maintenance");
		for (const session of ["alpha", "beta"])
			insertWorking(beam.db, `wm-${session}`, session, `${session} launch checklist`);
		expect(sleepAllSessions(beam, false)).toMatchObject({
			status: "consolidated",
			sessions_scanned: 2,
			items_consolidated: 2,
		});
		const sessions = beam.db
			.query(`SELECT DISTINCT episode.session_id FROM episodic_memory AS episode
			JOIN gists ON gists.memory_id = episode.id
			JOIN graph_edges ON graph_edges.source = episode.id AND graph_edges.target = gists.id
			ORDER BY episode.session_id`)
			.all();
		expect(sessions).toEqual([{ session_id: "alpha" }, { session_id: "beta" }]);
	});

	it("sleep dry-run is side-effect-free and real sleep marks originals, writes summary and log", () => {
		const beam = trackedState();
		insertWorking(beam.db, "wm1", "s1", "task alpha", "conversation");
		insertWorking(beam.db, "wm2", "s1", "task beta", "conversation");

		const dry = sleep(beam, true);
		expect(dry.status).toBe("dry_run");
		expect(dry.items_consolidated).toBe(2);
		expect(beam.db.query("SELECT COUNT(*) AS count FROM episodic_memory").get()).toEqual({
			count: 0,
		});
		expect(
			beam.db.query("SELECT COUNT(*) AS count FROM working_memory WHERE consolidated_at IS NOT NULL").get(),
		).toEqual({ count: 0 });

		const real = sleep(beam, false);
		expect(real.status).toBe("consolidated");
		expect(real.items_consolidated).toBe(2);
		expect(beam.db.query("SELECT COUNT(*) AS count FROM working_memory").get()).toEqual({
			count: 2,
		});
		expect(
			beam.db.query("SELECT COUNT(*) AS count FROM working_memory WHERE consolidated_at IS NOT NULL").get(),
		).toEqual({ count: 2 });
		expect(beam.db.query("SELECT COUNT(*) AS count FROM episodic_memory").get()).toEqual({
			count: 1,
		});
		expect(getConsolidationLog(beam, 1)[0]?.items_consolidated).toBe(2);
	});

	it("recalls sleep-consolidated transcript prose and commands verbatim (#19477)", async () => {
		const beam = trackedState();
		const source = "coding-agent-transcript";
		const transcript = [
			"[role: user]",
			"Посмотри, что там пишут 🔐",
			"[user:end]",
			"[role: assistant]",
			"Someone could be eavesdropping on you right now.",
			"The fingerprint for the RSA key sent by the remote host is ...",
			"grep -r -- 'foo in src and docs or tests' .",
			"[assistant:end]",
		].join("\n");
		insertWorking(beam.db, "wm-transcript", "s1", transcript, source, "episode");

		expect(sleep(beam)).toMatchObject({ status: "consolidated", method: "verbatim" });
		const results = await recall(beam, "eavesdropping", 10, { includeWorking: false, queryEmbedding: null });
		expect(results).toContainEqual(
			expect.objectContaining({
				tier: "episodic",
				source: "sleep_consolidation",
				content: `[${source}] ${transcript}`,
			}),
		);
	});

	it("compacts only explicitly typed fact lines in a mixed sleep episode", () => {
		const beam = trackedState();
		const source = "coding-agent-retain";
		insertWorking(beam.db, "wm-fact", "s1", "TASK: backup working correctly", source, "fact");
		expect(sleep(beam, true)).toMatchObject({ method: "aaak" });
		const plain = "The run completed on Friday";
		const multiline = "Check the server in staging:\n  printf '%s, %s' one two";
		insertWorking(beam.db, "wm-plain", "s1", plain, source);
		insertWorking(beam.db, "wm-multiline", "s1", multiline, source, "fact");

		expect(sleep(beam)).toMatchObject({ method: "mixed", summaries_created: 1 });
		const row = beam.db
			.query<{ content: string }, []>("SELECT content FROM episodic_memory WHERE source = 'sleep_consolidation'")
			.get();
		expect(row?.content).toContain("TASK: backup OK");
		expect(row?.content).toContain(plain);
		expect(row?.content).toContain(multiline);
		expect(getConsolidationLog(beam, 1)[0]?.summary_preview).toContain("(mixed)");
	});

	it.each([
		["with marker", "\n[... sleep_consolidation episode truncated by maxEpisodeChars ...]"],
		["without marker", ""],
	] as const)("sleep caps oversized episodes without splitting Unicode (%s)", (_label, marker) => {
		const beam = trackedState();
		const source = "conversation";
		const opening = "🔐 progress ";
		const transcript = `${opening}🧪${"x".repeat(120)}`;
		const expected = `[${source}] ${opening}${marker}`;
		const maxChars = expected.length + 1; // The cut falls between the two code units of 🧪.
		beam.config.maxEpisodeChars = maxChars;
		insertWorking(beam.db, "wm-big", "s1", transcript, source);

		expect(sleep(beam).status).toBe("consolidated");
		const row = beam.db
			.query(
				`SELECT content, json_extract(metadata_json, '$.truncated') AS truncated,
				 json_extract(metadata_json, '$.original_chars') AS original_chars,
				 json_extract(metadata_json, '$.max_chars') AS max_chars
				 FROM episodic_memory WHERE source = 'sleep_consolidation'`,
			)
			.get();
		expect(row).toEqual({
			content: expected,
			truncated: 1,
			original_chars: transcript.length,
			max_chars: maxChars,
		});
	});

	it("sleep consolidates embedText projections instead of raw working content", () => {
		const beam = trackedState();
		const raw =
			"[role: user]\nI always prefer tabs, even in tests\n[user:end]\n\n[role: assistant]\nthe parser never initializes\n[assistant:end]";
		const clean = "I always prefer tabs, even in tests\n\nthe parser never initializes";
		beam.db.run(
			`INSERT INTO working_memory
			 (id, content, embed_text, source, timestamp, session_id, importance, veracity, scope, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			["wm-projected", raw, clean, "coding-agent-transcript", oldIso(), "s1", 0.7, "unknown", "session", oldIso()],
		);

		const result = sleep(beam, false);
		const row = beam.db.query("SELECT content FROM episodic_memory WHERE source = 'sleep_consolidation'").get() as {
			content: string;
		} | null;

		expect(result.status).toBe("consolidated");
		expect(row?.content).toBe(`[coding-agent-transcript] ${clean}`);
		expect(row?.content).not.toContain("[role:");
		expect(row?.content).not.toContain(":end]");
		expect(beam.db.query("SELECT rowid FROM fts_episodes WHERE fts_episodes MATCH ?").all("tabs")).toHaveLength(1);
		expect(beam.db.query("SELECT rowid FROM fts_episodes WHERE fts_episodes MATCH ?").all("role")).toEqual([]);
	});
	it("sleep splits capped source groups without dropping row ids", () => {
		const beam = trackedState();
		beam.config.maxEpisodeChars = 100;
		insertWorking(beam.db, "wm-one", "s1", `first ${"a".repeat(70)}`, "conversation");
		insertWorking(beam.db, "wm-two", "s1", `second ${"b".repeat(70)}`, "conversation");
		insertWorking(beam.db, "wm-three", "s1", `third ${"c".repeat(70)}`, "conversation");

		const result = sleep(beam, false);
		const rows = beam.db
			.query("SELECT summary_of, length(content) AS chars FROM episodic_memory WHERE source = 'sleep_consolidation'")
			.all() as { summary_of: string; chars: number }[];

		expect(result.status).toBe("consolidated");
		expect(result.items_consolidated).toBe(3);
		expect(result.summaries_created).toBe(3);
		expect(rows).toHaveLength(3);
		expect(rows.every(row => row.chars <= 100)).toBe(true);
		expect(rows.map(row => row.summary_of).sort()).toEqual(["wm-one", "wm-three", "wm-two"]);
	});

	it("previews tier degradation and then updates tiers without deleting memories", () => {
		const beam = trackedState();
		for (const [tier, days] of [
			[1, 31],
			[2, 181],
		]) {
			const id = consolidateToEpisodic(beam, `Tier ${tier} release facts`.repeat(100), [`wm${tier}`]);
			beam.db.run("UPDATE episodic_memory SET tier = ?, created_at = ? WHERE id = ?", [tier, oldIso(days * 24), id]);
		}
		const tiers = () => beam.db.query("SELECT tier FROM episodic_memory ORDER BY tier").all();
		expect(degradeEpisodic(beam, true)).toMatchObject({ tier1_to_tier2: 1, tier2_to_tier3: 1 });
		expect(tiers()).toEqual([{ tier: 1 }, { tier: 2 }]);
		expect(degradeEpisodic(beam, false).status).toBe("degraded");
		expect(tiers()).toEqual([{ tier: 2 }, { tier: 3 }]);
	});

	it("returns contaminated episodes above the importance threshold in score order", () => {
		const beam = trackedState();
		for (const [content, veracity, importance] of [
			["High inferred", "inferred", 0.9],
			["High unknown", "unknown", 0.8],
			["High false", "false", 0.85],
			["Low unknown", "unknown", 0.1],
			["High true", "true", 0.95],
		] as const)
			consolidateToEpisodic(beam, content, [content], "test", importance, { veracity });
		expect(getContaminated(beam, 10, 0.5).map(row => row.content)).toEqual([
			"High inferred",
			"High false",
			"High unknown",
		]);
	});

	it("extracts/stores MEMORIA facts and retrieves them with stats", () => {
		const beam = trackedState();
		const counts = extractAndStoreFacts(
			beam,
			"My name is Ada. I prefer Rust. Dashboard API latency is 250ms. Release is v1.2.3 on 2026-05-30. ProjectX uses SQLite.",
			7,
			"wm-facts",
		);

		expect(counts.metric).toBeGreaterThanOrEqual(1);
		expect(counts.version).toBeGreaterThanOrEqual(1);
		expect(counts.date).toBeGreaterThanOrEqual(1);
		expect(counts.entity).toBeGreaterThanOrEqual(1);
		const stats = getMemoriaStats(beam);
		expect(stats.memoria_facts).toBeGreaterThanOrEqual(4);
		expect(stats.memoria_preferences).toBeGreaterThanOrEqual(1);
		expect(stats.memoria_kg).toBeGreaterThanOrEqual(1);

		const metrics = memoriaRetrieve(beam, "what was dashboard api latency", "IE", 5);
		expect(metrics.results.some(row => String((row as Record<string, unknown>).value).includes("250ms"))).toBe(true);
		const facts = beam.db.query("SELECT COUNT(*) AS count FROM facts WHERE source_msg_id = ?").get("wm-facts") as {
			count: number;
		};
		expect(facts.count).toBeGreaterThanOrEqual(4);
	});

	it("skips pattern fact extraction for oversized raw transcripts", () => {
		const beam = trackedState();
		const line = "progress boot done 615014ms downloading gapps its@66% priv-app files done 221MB version 1.2.3\n";
		const text = line.repeat(Math.ceil((REGEX_EXTRACTION_MAX_INPUT_CHARS + 1) / line.length));
		const counts = extractAndStoreFacts(beam, text, 7, "large-transcript");

		expect(counts).toEqual({
			metric: 0,
			date: 0,
			version: 0,
			entity: 0,
			sequence: 0,
			timeline: 0,
			negation: 0,
			decision: 0,
		});
		const facts = beam.db.query("SELECT COUNT(*) AS count FROM memoria_facts").get() as { count: number };
		expect(facts.count).toBe(0);
	});

	it.each([
		["standard metric", "The p99 response time is 250ms under load.", "p99_response_time_ms", "250ms"],
		["technical metric", "The imdsv2 max lifetime is 15 days by policy.", "imdsv2_max_lifetime_day", "15days"],
		[
			"non-boundary version dot",
			"Deployed v1.2 migration finished in 30 seconds flat.",
			"v12_migration_finished_second",
			"30seconds",
		],
		[
			"sentence-ending period",
			"Deployed v1.2. Migration finished in 30 seconds flat.",
			"migration_finished_second",
			"30seconds",
		],
		["symbols (#18886)", "Upload must stay below max→ 25 MB.", "stay_below_max_mb", "25MB"],
	] as const)("extracts the metric key and value for %s", (_label, text, subject, object) => {
		const beam = trackedState();
		extractAndStoreFacts(beam, text, 1, "metric-source");
		expect(beam.db.query("SELECT subject, object FROM facts WHERE predicate = 'metric'").all()).toEqual([
			{ subject, object },
		]);
	});

	it.each([
		[
			"table pipe",
			"| iam-role | smrx/sm-secrets | ssm-parameters | uses 2 APIs |",
			/iam-role|secrets|ssm-parameters/,
			"uses_api",
		],
		[
			"sentence boundary",
			"Alice owns both services. Bob rewrote the migration step in 30 seconds flat.",
			/owns|both/,
			undefined,
		],
		[
			"backtick span",
			"Run `npm install --legacy-peer-deps` then wait about 30 seconds for it to finish.",
			/npm|install|run/,
			undefined,
		],
	] as const)(
		"does not leak prior context across a %s into metric keys",
		(_label, text, priorContext, expectedKey) => {
			const beam = trackedState();
			extractAndStoreFacts(beam, text, 1, "metric-source");
			const keys = beam.db
				.query<{ subject: string }, []>("SELECT subject FROM facts WHERE predicate = 'metric'")
				.all()
				.map(row => row.subject);
			expect(keys).toHaveLength(1);
			expect(keys[0]).not.toMatch(priorContext);
			if (expectedKey !== undefined) expect(keys).toEqual([expectedKey]);
		},
	);

	it("stores version facts only for version-shaped mentions, not decimals (regression #18886)", () => {
		const beam = trackedState();
		const text =
			"Total cost came to 3.9949820000000003 dollars and 12.50 per seat. Host 192.168.1.20 is up. " +
			"Upgraded bun to 1.3.2 and pinned release 2.4 of the SDK, now on v18.18.8. " +
			"Schema version (3.1) and protocol version `5.0` ship together.\n";
		extractAndStoreFacts(beam, text, 1, "version-source");

		const rows = beam.db
			.query("SELECT value FROM memoria_facts WHERE fact_type = 'version' ORDER BY id")
			.all() as Array<{ value: string }>;
		expect(rows.map(row => row.value)).toEqual(["1.3.2", "2.4", "v18.18.8", "3.1", "5.0"]);
	});
});
