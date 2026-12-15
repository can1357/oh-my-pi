import { beamState, owned } from "./helpers/Umnemopi1";
import { describe, expect, it, spyOn } from "bun:test";
import {
	clipRecallContent,
	factRecall,
	formatContext,
	recall,
	recallEnhanced,
} from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { invalidate } from "@oh-my-pi/pi-mnemopi/core/beam/store";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { currentLoopPhase } from "@oh-my-pi/pi-utils";

function makeBeam() {
	const beam = beamState("s1");
	return owned(Object.assign(beam, { close: () => beam.db.close() }));
}

function insertWorking(
	beam: BeamMemoryState,
	id: string,
	content: string,
	options: { timestamp?: string; importance?: number; sessionId?: string; scope?: string } = {},
): void {
	beam.db.run(
		"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, scope, veracity, memory_type) VALUES (?, ?, 'test', ?, ?, ?, ?, 'unknown', 'general')",
		[
			id,
			content,
			options.timestamp ?? "2026-05-30T12:00:00.000Z",
			options.sessionId ?? beam.sessionId,
			options.importance ?? 0.5,
			options.scope ?? "global",
		],
	);
}

function insertEpisodic(
	beam: BeamMemoryState,
	id: string,
	content: string,
	options: { timestamp?: string; importance?: number; eventDate?: string } = {},
): void {
	beam.db.run(
		"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, scope, veracity, memory_type, event_date) VALUES (?, ?, 'test', ?, ?, ?, 'global', 'unknown', 'general', ?)",
		[
			id,
			content,
			options.timestamp ?? "2026-05-30T12:00:00.000Z",
			beam.sessionId,
			options.importance ?? 0.5,
			options.eventDate ?? null,
		],
	);
}

const FACT_RANKING = { includeFacts: true, queryEmbedding: null, useMmr: false };

function insertFact(
	beam: BeamMemoryState,
	id: string,
	subject: string,
	predicate: string,
	object: string,
	confidence: number,
): void {
	beam.db.run(
		"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, confidence) VALUES (?, ?, ?, ?, ?, '2026-05-30T00:00:00.000Z', ?)",
		[id, beam.sessionId, subject, predicate, object, confidence],
	);
}

describe("beam recall free functions", () => {
	it("does not crowd an older shared identifier out with recent substring-only project hits", async () => {
		using shared = makeBeam();
		using project = makeBeam();
		insertWorking(shared, "account-rule", "Use the personal 1Password account for credentials.", {
			timestamp: "2026-05-23T12:00:00.000Z",
			importance: 0.75,
		});
		shared.db.run("UPDATE working_memory SET veracity = 'tool' WHERE id = 'account-rule'");
		insertWorking(project, "gate-status", "The qualification gates pass with green checks.", { importance: 0.75 });
		insertWorking(project, "word-choice", "Keep the word concise in the summary.", { importance: 0.75 });
		for (const [beam, ids] of [
			[shared, ["account-rule"]],
			[project, ["gate-status", "word-choice"]],
		] as const) {
			for (const id of ids) {
				beam.db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)", [
					id,
					JSON.stringify([0.5, Math.sqrt(0.75)]),
					currentEmbeddingModel(),
				]);
			}
		}
		const options = { queryEmbedding: [1, 0], queryTime: "2026-05-30T12:00:00.000Z", updateRecallCounts: false };
		const sharedHits = await recallEnhanced(shared, "1Password", 2, options);
		const projectHits = await recallEnhanced(project, "1Password", 2, options);
		const merged = [...sharedHits, ...projectHits].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 2);
		expect(merged.map(result => result.id)).toEqual(["account-rule"]);
	});

	it("rejects substring-only lexical matches in either direction and across phrase boundaries", async () => {
		using beam = makeBeam();
		insertWorking(beam, "substring", "A predisposition to word games about bobcat dogma.");
		for (const query of ["redis", "password", "cat dog"]) {
			expect(await recall(beam, query, 5, { queryEmbedding: null })).toEqual([]);
		}
		beam.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object, confidence) VALUES ('noise', 's1', 'entity', 'fact', 'A predisposition to word games.', 1)",
		);
		expect(factRecall(beam, "redis", 5)).toEqual([]);
	});

	it("labels linear ranking queries and enhanced recall-count writes with facts included", async () => {
		using beam = makeBeam();
		beam.config.polyphonicRecall = false;
		beam.config.enhancedRecall = false;
		insertWorking(beam, "build", "The build succeeded.");
		insertEpisodic(beam, "build-runbook", "The build rollback plan is in the runbook.");
		insertFact(beam, "build-fact", "build", "status", "succeeded", 1);
		const { db } = beam;
		for (const method of ["query", "run"] as const) {
			const original = db[method];
			const phases = new Set<string | undefined>();
			const spy = spyOn(db, method).mockImplementation(((sql: string, ...params: unknown[]) => {
				phases.add(currentLoopPhase());
				return Reflect.apply(original, db, [sql, ...params]);
			}) as typeof original);
			try {
				const hits =
					method === "query"
						? await recall(beam, "build", 5, { queryEmbedding: null })
						: await recallEnhanced(beam, "build", 5, { ...FACT_RANKING, useCache: false });
				const expected = method === "query" ? ["build", "build-runbook"] : ["build", "build-fact", "build-runbook"];
				expect(hits.map(hit => hit.id).sort()).toEqual(expected);
				expect(phases).toEqual(new Set(["mnemopi.recall"]));
				expect(currentLoopPhase()).toBeUndefined();
			} finally {
				spy.mockRestore();
			}
		}
	});

	it("keeps compound synonym aliases and queried identifiers intact", async () => {
		using beam = makeBeam();
		insertWorking(beam, "generic-data", "Raw data is retained for the audit.");
		insertWorking(beam, "generic-build", "The build succeeded.");
		expect(await recall(beam, "database", 5, { queryEmbedding: null })).toEqual([]);
		expect(await recall(beam, "build_id", 5, { queryEmbedding: null })).toEqual([]);
		insertWorking(beam, "compound-alias", "The data_store persists records.");
		insertWorking(beam, "compound-id", "The build_id is recorded.");
		expect((await recall(beam, "database", 5, { queryEmbedding: null })).map(result => result.id)).toEqual([
			"compound-alias",
		]);
		expect((await recall(beam, "build_id", 5, { queryEmbedding: null })).map(result => result.id)).toEqual([
			"compound-id",
		]);
	});

	it("matches other forms of a query word but not longer words that merely start with it", async () => {
		using beam = makeBeam();
		insertWorking(beam, "backups", "Nightly backups run at 03:00.");
		insertWorking(beam, "deployment", "The deployment finished yesterday.");
		insertWorking(beam, "cache", "Clear the cache before the benchmark.");
		insertWorking(beam, "story", "The story covers the login flow.");
		insertWorking(beam, "fact", "One fact about the nightly job.");
		insertWorking(beam, "fragments", "We will be back tomorrow; the gates pass; redistribution is paused.");
		const ids = async (query: string) =>
			(await recall(beam, query, 5, { queryEmbedding: null })).map(result => result.id);
		expect(await ids("backup")).toEqual(["backups"]);
		expect(await ids("deploy")).toEqual(["deployment"]);
		expect(await ids("caching")).toEqual(["cache"]);
		expect(await ids("stories")).toEqual(["story"]);
		expect(await ids("facts")).toEqual(["fact"]);
		for (const query of ["passwords", "passport", "redis", "background"]) {
			expect(await ids(query)).toEqual([]);
		}
	});

	it("preserves synonym and semantic-only recall without substring lexical evidence", async () => {
		using beam = makeBeam();
		insertWorking(beam, "synonym", "The datastore retains customer records.");
		expect((await recall(beam, "database", 5, { queryEmbedding: null })).map(result => result.id)).toContain(
			"synonym",
		);
		insertWorking(beam, "identifier", "telemetry_api_latency_ms stays below the threshold.");
		expect((await recall(beam, "telemetry latency", 5, { queryEmbedding: null })).map(result => result.id)).toEqual([
			"identifier",
		]);
		insertWorking(beam, "semantic", "The vault selects the personal login.");
		beam.db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES ('semantic', '[1,0]', ?)", [
			currentEmbeddingModel(),
		]);
		expect((await recall(beam, "1Password", 5, { queryEmbedding: [1, 0] })).map(result => result.id)).toEqual([
			"semantic",
		]);
	});

	it("orders deterministic FTS-only working-memory hits by lexical strength", async () => {
		using beam = makeBeam();
		insertWorking(beam, "wm-weak", "banana appears once beside unrelated notes");
		insertWorking(beam, "wm-strong", "banana banana banana release checklist");

		const results = await recall(beam, "banana", 2, { queryTime: "2026-05-30T12:00:00.000Z" });

		const top = results[0];
		expect(results.map(result => result.id)).toEqual(["wm-strong", "wm-weak"]);
		expect(top?.tier_label).toBe("working");
		if (top === undefined || top.fts_score === undefined) {
			throw new Error("expected a scored recall result");
		}
		expect(top.fts_score).toBeGreaterThan(0);
	});

	it("fuses working and episodic memory candidates", async () => {
		using beam = makeBeam();
		insertWorking(beam, "wm-deploy", "deploy runbook says use the blue pipeline");
		insertEpisodic(beam, "em-deploy", "deploy retrospective: blue pipeline avoided downtime");

		const results = await recall(beam, "deploy blue pipeline", 5, {
			queryTime: "2026-05-30T12:00:00.000Z",
		});

		expect(results.map(result => result.id)).toContain("wm-deploy");
		expect(results.map(result => result.id)).toContain("em-deploy");
		expect(new Set(results.map(result => result.tier_label))).toEqual(new Set(["working", "episodic"]));
	});

	it("keeps global episodic rows visible when a channelId filter is active while still isolating other channels", async () => {
		using beam = makeBeam();
		// Global row with channel_id NULL — the shape produced by importFromDict()
		// and by any cross-channel/global memory. Must survive a channelId filter.
		insertEpisodic(beam, "em-global", "quokka migration protocol uses base64 snapshots");
		// Non-global row owned by a different channel/session — must stay hidden.
		beam.db.run(
			"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, scope, channel_id, veracity, memory_type) VALUES ('em-other-channel', 'quokka migration protocol for team beta', 'test', ?, 'other-session', 0.5, 'session', 'other-bank', 'unknown', 'general')",
			["2026-05-30T12:00:00.000Z"],
		);

		const results = await recall(beam, "quokka migration protocol", 5, {
			queryTime: "2026-05-30T12:00:00.000Z",
			channelId: "project-bank",
			includeWorking: false,
		});

		const ids = results.map(result => result.id);
		expect(ids).toContain("em-global");
		expect(ids).not.toContain("em-other-channel");
	});

	it("accounts for importance and recency in deterministic fallback scoring", async () => {
		using beam = makeBeam();
		insertWorking(beam, "wm-low", "phoenix migration requires operator approval", {
			timestamp: new Date().toISOString(),
			importance: 0.1,
		});
		insertWorking(beam, "wm-high", "phoenix migration requires operator approval", {
			timestamp: "2025-05-30T12:00:00.000Z",
			importance: 1.0,
		});

		const results = await recall(beam, "phoenix migration", 2, {
			importanceWeight: 0.8,
			ftsWeight: 0.1,
			vecWeight: 0.1,
		});

		expect(results[0]?.id).toBe("wm-high");
		expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? 0);
	});

	it("handles CJK token queries without embeddings", async () => {
		using beam = makeBeam();
		insertWorking(beam, "wm-cjk", "数据库 密码 已轮换");
		insertWorking(beam, "wm-other", "unrelated english note");

		const results = await recall(beam, "数据库", 3);

		expect(results[0]?.id).toBe("wm-cjk");
		expect(results.map(result => result.id)).not.toContain("wm-other");
	});

	it("preserves lexical-strength ordering for repeated spaceless CJK words", async () => {
		using beam = makeBeam();
		insertWorking(beam, "cjk-once", "数据库密码已轮换");
		insertWorking(beam, "cjk-repeat", "数据库数据库数据库数据库密码");
		const results = await recall(beam, "数据库", 5, {
			queryEmbedding: null,
			queryTime: "2026-05-30T12:00:00.000Z",
			vecWeight: 1,
			ftsWeight: 0,
			importanceWeight: 0,
		});
		expect(results.find(result => result.id === "cjk-repeat")?.score ?? 0).toBeGreaterThan(
			results.find(result => result.id === "cjk-once")?.score ?? 1,
		);
	});

	it("does not retry scoped recall without the session filter when only another session matches", async () => {
		using beam = makeBeam();
		insertWorking(beam, "wm-private-other", "orion marker lives only in the other private session", {
			sessionId: "s2",
			scope: "session",
		});

		const results = await recall(beam, "orion marker", 5);

		expect(results).toHaveLength(0);
	});

	it("formats context in bullet and JSON sandwich sections", () => {
		using beam = makeBeam();
		const results = [
			{
				id: "a",
				content: "highest confidence fact",
				source: "unit",
				timestamp: "2026-05-30T00:00:00.000Z",
				score: 0.9,
			},
			{
				id: "b",
				content: "supporting fact",
				source: "unit",
				timestamp: "2026-05-29T00:00:00.000Z",
				score: 0.5,
			},
		];

		const bullet = formatContext(beam, results);
		const json = JSON.parse(formatContext(beam, results, "json")) as {
			top_facts: string[];
			supporting_context: string[];
		};

		expect(bullet).toContain("## Top Facts");
		expect(bullet).toContain("highest confidence fact");
		expect(json.top_facts[0]).toContain("highest confidence fact");
		expect(json.supporting_context[0]).toContain("supporting fact");
	});

	it("recalls structured facts via FTS and LIKE fallback shape", () => {
		using beam = makeBeam();
		insertFact(beam, "fact-1", "service", "uses", "postgres database", 0.91);

		const results = factRecall(beam, "postgres", 3);

		expect(results).toMatchObject([{ content: "postgres database", fact_id: "fact-1", subject: "service" }]);
	});

	it.each([
		["could you remind me about my name", "could you remind me about my old onboarding checklist", "is", 0.95],
		["what my current name", "my current name profile is stale", "called", 0.1],
		["what's my name", "what s my name onboarding checklist", "called", 0.1],
	] as const)(
		"ranks the name fact above conversational filler for %s",
		async (query, filler, predicate, confidence) => {
			using beam = makeBeam();
			insertWorking(beam, "wm-filler", filler, { importance: 1 });
			insertFact(beam, "fact-name", "name", predicate, "Alice", confidence);
			const [hit] = await recallEnhanced(beam, query, 1, FACT_RANKING);
			expect(hit?.id).toBe("fact-name");
		},
	);

	it.each([
		["May birthday", "May", "Bob", "birthday", "June 1", "June 2"],
		["US timezone", "US", "EU", "timezone", "Eastern", "Central European"],
		["what is my birthday", "my", "Amy", "birthday", "June 1", "June 2"],
	] as const)("preserves the exact fact entity in %s", async (query, exact, decoy, predicate, object, decoyObject) => {
		using beam = makeBeam();
		insertFact(beam, "exact", exact, predicate, object, 0.1);
		insertFact(beam, "decoy", decoy, predicate, decoyObject, 1);
		const [hit] = await recallEnhanced(beam, query, 1, FACT_RANKING);
		expect(hit?.id).toBe("exact");
	});

	it("keeps exact working-memory hits above weak matching facts in enhanced recall", async () => {
		using beam = makeBeam();
		insertWorking(
			beam,
			"wm-quasar",
			"MNEMOPI FULL PIPELINE TEST 20260613: The user Verge prefers OMP memory to run at full power. Unique entity QuasarOtter owns SignalPineapple and uses RecallEngine-Seven.",
		);
		insertFact(
			beam,
			"fact-generic",
			"Instruction",
			"states",
			"always trigger the user stop sequence in mnemopi's callRemoteLlm test",
			1,
		);

		const results = await recallEnhanced(
			beam,
			"QuasarOtter SignalPineapple RecallEngine-Seven MNEMOPI FULL PIPELINE TEST 20260613",
			3,
			{ includeFacts: true, queryEmbedding: null, useMmr: false },
		);

		expect(results[0]?.id).toBe("wm-quasar");
		expect(results.map(result => result.id)).toContain("fact-generic");
	});

	it("filters fact recall to same-session and explicitly global facts", () => {
		using beam = makeBeam();
		beam.db.run("ALTER TABLE facts ADD COLUMN scope TEXT DEFAULT 'session'");
		for (const [id, session, scope] of [
			["private", "s2", "session"],
			["global", "s2", "global"],
			["local", "s1", "session"],
		]) {
			beam.db.run(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, confidence, scope) VALUES (?, ?, 'service', 'uses', ?, 0.9, ?)",
				[id, session, `postgres ${id} database`, scope],
			);
		}
		expect(
			factRecall(beam, "postgres database", 5)
				.map(result => result.fact_id)
				.sort(),
		).toEqual(["global", "local"]);
	});

	it("increments enhanced recall counts only for the final returned MMR results", async () => {
		using beam = makeBeam();
		insertWorking(beam, "wm-enhanced-keep", "calypso migration plan keeps postgres online", { importance: 1.0 });
		insertWorking(beam, "wm-enhanced-drop", "calypso migration plan keeps redis online", { importance: 0.9 });

		const results = await recallEnhanced(beam, "calypso migration plan keeps online", 1, { useCache: false });
		const returned = results[0]?.id;
		if (returned === undefined) throw new Error("expected enhanced recall to return one result");

		const rows = beam.db
			.query("SELECT id, recall_count FROM working_memory WHERE id IN (?, ?) ORDER BY id")
			.all("wm-enhanced-drop", "wm-enhanced-keep") as { id: string; recall_count: number }[];
		const counts = new Map(rows.map(row => [row.id, row.recall_count]));

		expect(counts.get(returned)).toBe(1);
		expect(counts.get(returned === "wm-enhanced-keep" ? "wm-enhanced-drop" : "wm-enhanced-keep")).toBe(0);
	});

	it.each([
		["default cap", "long pipeline note ".repeat(100), undefined, 500],
		["short content", "short pipeline note", undefined, undefined],
		["custom cap", "long pipeline note ".repeat(100), 40, 40],
		["disabled cap", "long pipeline note ".repeat(100), 0, undefined],
	] as const)("returns a preview and original length for %s (issue #4443)", async (_label, content, cap, length) => {
		using beam = makeBeam();
		insertWorking(beam, "preview", content);
		const [hit] = await recall(beam, "pipeline", 1, { contentPreviewChars: cap });
		expect(hit).toMatchObject({
			id: "preview",
			content: length === undefined ? content : `${content.slice(0, length - 1)}…`,
			truncated: length !== undefined,
			full_length: content.length,
		});
	});

	it("previews the part of a long row that matches the query, not its head", async () => {
		using beam = makeBeam();
		const row = `[role: user] ${"Next on billing: reconcile the invoices. ".repeat(50)}The QA sign-in file is /srv/qa/accounts.env, used by the e2e login step. ${"Then the release notes. ".repeat(40)}`;
		insertWorking(beam, "long-row", row);
		const query = "where is the QA sign-in file";
		const [linear] = await recall(beam, query, 1);
		const [enhanced] = await recallEnhanced(beam, query, 1, { useCache: false });
		for (const hit of [linear, enhanced]) {
			expect(hit).toMatchObject({ id: "long-row", truncated: true, full_length: row.length });
			expect(hit?.content).toContain("The QA sign-in file is /srv/qa/accounts.env");
			expect(hit?.content).toHaveLength(500);
			expect(hit?.content.startsWith("…")).toBe(true);
			expect(hit?.content.endsWith("…")).toBe(true);
		}
	});

	it("clips around the stretch that matches more of the query, keeping the head on a tie", () => {
		const filler = "Rollout detail. ".repeat(40);
		const tail = `${filler}The deploy host is alpha-7.`;
		expect(clipRecallContent(tail, 100, "deploy host").content).toBe(`…${tail.slice(-99)}`);
		const head = `The deploy host is alpha-7. ${filler}`;
		expect(clipRecallContent(head, 100, "deploy host").content).toBe(`${head.slice(0, 99)}…`);
		const middle = `Deploy notes. ${filler}The deploy host is alpha-7. ${filler}`;
		const clip = clipRecallContent(middle, 100, "deploy host");
		expect(clip).toMatchObject({ truncated: true, fullLength: middle.length });
		expect(clip.content).toHaveLength(100);
		expect(clip.content).toMatch(/^….*The deploy host is alpha-7\..*…$/s);
		expect(clipRecallContent(middle, 100).content).toBe(`${middle.slice(0, 99)}…`);
		const plain = "Steady detail. ".repeat(40);
		const tie = `Deploy notes. ${plain}The host is alpha-7. ${plain}`;
		expect(clipRecallContent(tie, 100, "deploy host").content).toBe(`${tie.slice(0, 99)}…`);
	});

	it("keeps query previews within tiny caps and keeps the head for a blank query", () => {
		const row = `${"Steady detail. ".repeat(10)}The deploy host is alpha-7. ${"Steady detail. ".repeat(10)}`;
		for (const limit of [1, 2, 3]) {
			expect(clipRecallContent(row, limit, "deploy host").content.length).toBeLessThanOrEqual(limit);
		}
		expect(clipRecallContent(row, 60, "   ").content).toBe(`${row.slice(0, 59)}…`);
	});

	it("matches the parts of an identifier in other word forms", () => {
		const row = `${"Steady detail. ".repeat(10)}The deploy_hosts are listed here. ${"Steady detail. ".repeat(10)}`;
		expect(clipRecallContent(row, 60, "host").content).toContain("deploy_hosts");
	});

	it.each([
		["plain", "alpha ALPHA", 0.82],
		["repeat", "alpha ALPHA alpha", 0.87],
	] as const)("ranks %s first, then rewards only uncovered query words", async (first, prefix, importance) => {
		using beam = makeBeam();
		insertWorking(beam, "plain", "alpha beta gamma notes notes notes", { importance: 0.9 });
		insertWorking(beam, "repeat", `${prefix} beta gamma`, { importance: 0.84 });
		insertWorking(beam, "novel", "alpha beta delta", { importance });
		insertWorking(beam, "private", "alpha alpha beta gamma delta", {
			importance: 1,
			scope: "session",
			sessionId: "s2",
		});
		beam.db.run("UPDATE working_memory SET veracity = 'true'");
		const hits = await recall(beam, "alpha beta gamma delta", 2, {
			queryTime: "2026-05-30T12:00:00.000Z",
			queryEmbedding: null,
			useSynonyms: false,
			vecWeight: 0,
			ftsWeight: 0,
			importanceWeight: 1,
		});
		expect(hits.map(hit => hit.id)).toEqual([first, "novel"]);
	});

	it("counts the window a long row previews, not its head, when covering the query", async () => {
		using beam = makeBeam();
		const filler = "Steady background detail. ".repeat(30);
		// Both short rows score above `long-c` (importance), so by score alone they would fill the top two.
		insertWorking(beam, "short-a", "Deploy host notes for the team.", { importance: 0.9 });
		insertWorking(beam, "short-b", "Deploy host summary for the team.", { importance: 0.8 });
		insertWorking(beam, "long-c", `${filler}The region zone layout is fixed. ${filler}`, { importance: 0.5 });
		// The coverage pass puts `long-c` in place of `short-b`: its window covers the query words the short rows lack.
		// Its head alone covers none of them, and without the pass the order is the scores'.
		const hits = await recall(beam, "region zone deploy host", 2, { queryEmbedding: null });
		expect(hits.map(hit => hit.id)).toEqual(["short-a", "long-c"]);
	});

	it("never cuts a preview window inside a surrogate pair", () => {
		const tail = clipRecallContent(`${"😀".repeat(40)}the deploy host`, 21, "deploy host").content;
		expect(tail).toEndWith("the deploy host");
		expect(tail.charCodeAt(1) & 0xfc00).not.toBe(0xdc00);
		const middle = clipRecallContent(
			`${"😀".repeat(40)}the deploy host${"😀".repeat(40)}`,
			22,
			"deploy host",
		).content;
		expect(middle).toContain("the deploy host");
		expect(middle.charCodeAt(middle.length - 2) & 0xfc00).not.toBe(0xd800);
	});
});

describe("fact recall respects source lifecycle", () => {
	it("hides a fact once its source row is superseded or expired, keeps sourceless facts visible", () => {
		using beam = makeBeam();
		const stale = new Date(Date.now() - 60_000).toISOString();
		const insertFact = (factId: string, object: string, sourceMsgId: string | null): void => {
			beam.db.run(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, confidence, source_msg_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				[factId, beam.sessionId, "release process", "uses", object, "2026-05-30T00:00:00.000Z", 0.8, sourceMsgId],
			);
		};

		insertWorking(beam, "src-live", "release process uses canary", { importance: 0.6 });
		insertFact("fact-live", "canary", "src-live");
		insertWorking(beam, "src-expired", "release process uses bluegreen", { importance: 0.6 });
		beam.db.run("UPDATE working_memory SET valid_until = ? WHERE id = ?", [stale, "src-expired"]);
		insertFact("fact-expired", "bluegreen", "src-expired");
		insertFact("fact-orphan", "orphan", null);

		const find = () =>
			factRecall(beam, "release process uses", 10)
				.map(row => row.fact_id)
				.sort();
		expect(find()).toEqual(["fact-live", "fact-orphan"]);
		expect(invalidate(beam, "src-live", "src-live-v2")).toBe(true);
		expect(find()).toEqual(["fact-orphan"]);
	});
});
