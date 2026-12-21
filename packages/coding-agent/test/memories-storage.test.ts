import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { startMemoryStartupTask } from "@oh-my-pi/pi-coding-agent/memories";
import {
	claimStage1Jobs,
	clearMemoryData,
	closeMemoryDb,
	enqueueGlobalWatermark,
	findThreadIdentitiesByRolloutPath,
	markGlobalPhase2Failed,
	markGlobalPhase2FailedUnowned,
	openMemoryDb,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";

import { createAssistantMessage } from "./helpers/agent-session-setup";

const GLOBAL_KIND = "memory_consolidate_global";
const PROJECT_CWD = "/repo";
const GLOBAL_KEY = `global:${PROJECT_CWD}`;

const NOW = 1_800_000_000;
const thread = (id: string, updatedAt = NOW - 13 * 3600) => ({
	id,
	updatedAt,
	rolloutPath: `/tmp/${id}.jsonl`,
	cwd: PROJECT_CWD,
	sourceKind: "cli",
});
const watermark = { forceDirtyWhenNotAdvanced: true };
const stage1Params = {
	nowSec: NOW,
	threadScanLimit: 100,
	maxRolloutsPerStartup: 10,
	maxRolloutAgeDays: 30,
	minRolloutIdleHours: 12,
	leaseSeconds: 120,
	runningConcurrencyCap: 3,
	workerId: "test-worker",
};
const claimScript = path.join(import.meta.dir, "fixtures", "memory-stage1-claim.ts");

describe("memories/storage", () => {
	let tempDir: TempDir;
	let dbPath: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("test-memories-storage-");
		dbPath = tempDir.join("state.db");
	});

	afterEach(async () => {
		await Bun.sleep(0);
		vi.restoreAllMocks();
		await tempDir.remove().catch(() => {});
	});

	const withDb = (run: (db: Database) => void) => {
		const db = openMemoryDb(dbPath);
		try {
			run(db);
		} finally {
			closeMemoryDb(db);
		}
	};
	const globalJob = <T>(db: Database, columns: string) =>
		db.prepare(`SELECT ${columns} FROM jobs WHERE kind = ? AND job_key = ?`).get(GLOBAL_KIND, GLOBAL_KEY) as T;
	const count = (db: Database, table: string) =>
		(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;

	test("claimStage1Jobs excludes explicitly blocked thread IDs", () =>
		withDb(db => {
			upsertThreads(db, [thread("active-thread"), thread("eligible-thread")]);
			const claims = claimStage1Jobs(db, {
				nowSec: NOW,
				threadScanLimit: 100,
				maxRolloutsPerStartup: 10,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 12,
				leaseSeconds: 120,
				runningConcurrencyCap: 8,
				workerId: "test-worker",
				excludeThreadIds: ["active-thread"],
			});

			expect(claims.map(claim => claim.threadId)).toEqual(["eligible-thread"]);
		}));

	// If this regresses, startup processes the wrong past sessions, runs more stage-1 jobs at once than the
	// concurrency cap allows, or two jobs share an ownership token.
	test("claimStage1Jobs claims newest eligible threads first, within the concurrency cap", () =>
		withDb(db => {
			const hoursAgo = (hours: number) => NOW - hours * 60 * 60;
			upsertThreads(db, [
				thread("oldest", hoursAgo(40)),
				thread("older", hoursAgo(30)),
				thread("old", hoursAgo(20)),
				thread("summarized", hoursAgo(16)),
				thread("leased", hoursAgo(15)),
				thread("expired", hoursAgo(24 * 40)),
			]);
			db.prepare(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
			).run("summarized", hoursAgo(16), "raw", "summary", null, NOW);
			db.prepare(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark, lease_until) VALUES ('memory_stage1', 'leased', 'running', 3, 0, 0, ?)",
			).run(NOW + 600);
			const params = {
				nowSec: NOW,
				threadScanLimit: 100,
				maxRolloutsPerStartup: 10,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 12,
				leaseSeconds: 120,
				runningConcurrencyCap: 3,
				workerId: "test-worker",
			};

			const first = claimStage1Jobs(db, params);
			const second = claimStage1Jobs(db, { ...params, runningConcurrencyCap: 10 });

			expect(first.map(claim => claim.threadId)).toEqual(["old", "older"]);
			expect(second.map(claim => claim.threadId)).toEqual(["oldest"]);
			expect(new Set([...first, ...second].map(claim => claim.ownershipToken)).size).toBe(3);
		}));

	// If this regresses, a startup with no stage-1 work to claim waits for another process's write lock, and fails
	// once that wait passes the busy timeout.
	test("claimStage1Jobs returns no claims without the write lock when no job is claimable", () =>
		withDb(db => {
			upsertThreads(db, [thread("still-written", NOW - 60), thread("eligible")]);
			db.prepare(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark, lease_until) VALUES ('memory_stage1', 'leased', 'running', 3, 0, 0, ?)",
			).run(NOW + 600);
			const peer = new Database(dbPath);
			try {
				db.run("PRAGMA busy_timeout = 50");
				peer.run("BEGIN IMMEDIATE");

				expect([
					claimStage1Jobs(db, { ...stage1Params, excludeThreadIds: ["eligible"] }),
					claimStage1Jobs(db, { ...stage1Params, runningConcurrencyCap: 1 }),
				]).toEqual([[], []]);
			} finally {
				if (peer.inTransaction) peer.run("ROLLBACK");
				peer.close();
			}
		}));

	// If this regresses, two startups that claim at once run more stage-1 jobs together than the concurrency cap
	// allows: the second counts the running jobs before the first commits its claims, and claims on that count.
	test("claimStage1Jobs keeps two overlapping claims within one concurrency cap", async () => {
		const db = openMemoryDb(dbPath);
		const peerOutput: string[] = [];
		try {
			upsertThreads(
				db,
				["t1", "t2", "t3", "t4"].map((id, index) => thread(id, NOW - 13 * 3600 - index)),
			);
			db.run("BEGIN IMMEDIATE");
			const first = claimStage1Jobs(db, { ...stage1Params, excludeThreadIds: ["t1"] });
			const peer = Bun.spawn([process.execPath, claimScript, dbPath, JSON.stringify(stage1Params)], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const reader = peer.stdout.getReader();
			const decoder = new TextDecoder();
			while (!peerOutput.join("").includes("ready\n")) {
				const next = await reader.read();
				if (next.done) break;
				peerOutput.push(decoder.decode(next.value));
			}
			// The other process gives no signal once it waits for this write lock, so it gets a real moment to count
			// the running jobs and find candidates while this claim is uncommitted.
			await Bun.sleep(300);
			db.run("COMMIT");
			for (let next = await reader.read(); !next.done; next = await reader.read()) {
				peerOutput.push(decoder.decode(next.value));
			}
			const [exit, error] = await Promise.all([peer.exited, new Response(peer.stderr).text()]);
			const running = db
				.query<{ count: number }, [number]>(
					"SELECT COUNT(*) AS count FROM jobs WHERE kind = 'memory_stage1' AND status = 'running' AND lease_until > ?",
				)
				.get(NOW)?.count;

			expect({
				exit,
				error,
				first: first.map(claim => claim.threadId),
				peerOutput: peerOutput.join(""),
				running,
			}).toEqual({ exit: 0, error: "", first: ["t2", "t3", "t4"], peerOutput: "ready\n[]\n", running: 3 });
		} finally {
			if (db.inTransaction) db.run("ROLLBACK");
			closeMemoryDb(db);
		}
	});

	// If this regresses, a startup whose candidates another startup claims between its first read and its write lock
	// claims none of the past sessions still waiting: it tries only the jobs the other startup now runs.
	test("claimStage1Jobs claims what is still claimable once another connection claims its candidates first", () =>
		withDb(db => {
			upsertThreads(
				db,
				["t1", "t2", "t3", "t4"].map((id, index) => thread(id, NOW - 13 * 3600 - index)),
			);
			const params = { ...stage1Params, maxRolloutsPerStartup: 2 };
			const peer = openMemoryDb(dbPath);
			try {
				let peerClaims: string[] = [];
				const transaction = db.transaction.bind(db);
				vi.spyOn(db, "transaction").mockImplementation(insideTransaction => {
					peerClaims = claimStage1Jobs(peer, { ...params, workerId: "peer-worker" }).map(claim => claim.threadId);
					return transaction(insideTransaction);
				});

				const claims = claimStage1Jobs(db, params);

				expect({
					peerClaims,
					claims: claims.map(claim => claim.threadId),
					owners: db
						.query<{ job_key: string; worker_id: string }, []>(
							"SELECT job_key, worker_id FROM jobs WHERE kind = 'memory_stage1' ORDER BY job_key",
						)
						.all(),
				}).toEqual({
					peerClaims: ["t1", "t2"],
					claims: ["t3"],
					owners: [
						{ job_key: "t1", worker_id: "peer-worker" },
						{ job_key: "t2", worker_id: "peer-worker" },
						{ job_key: "t3", worker_id: "test-worker" },
					],
				});
			} finally {
				closeMemoryDb(peer);
			}
		}));

	// If this regresses, each startup's claim and each project clear walk the whole threads table, or the claim
	// finds each stage-1 job without the index of its key.
	test("claims and project clears find threads and jobs through indexes", () =>
		withDb(db => {
			upsertThreads(
				db,
				Array.from({ length: 50 }, (_, index) => thread(`thread-${index}`, NOW - 13 * 3600 - index)),
			);
			const prepare = vi.spyOn(db, "prepare");
			claimStage1Jobs(db, {
				nowSec: NOW,
				threadScanLimit: 20,
				maxRolloutsPerStartup: 5,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 12,
				leaseSeconds: 120,
				runningConcurrencyCap: 8,
				workerId: "test-worker",
			});
			clearMemoryData(db, PROJECT_CWD);
			const statements = prepare.mock.calls.map(call => call[0]).filter(sql => /\b(threads|jobs)\b/.test(sql));
			prepare.mockRestore();

			const plans = statements.flatMap(sql => {
				using explain = db.prepare<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`);
				return explain.all().map(row => row.detail);
			});
			expect(
				["idx_threads_updated_at", "idx_threads_cwd", "sqlite_autoindex_jobs_1"].map(index =>
					plans.some(detail => new RegExp(`\\b${index}\\b`).test(detail)),
				),
			).toEqual([true, true, true]);
		}));

	// If this regresses, a store made before the file stamps fails to open on a second connection, or its rows can no
	// longer be read or claimed after the migration.
	test("openMemoryDb migrates an older store on two connections and keeps its rows usable", () => {
		const older = new Database(dbPath);
		older.exec(`
			CREATE TABLE threads (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, source_kind TEXT NOT NULL);
			CREATE TABLE stage1_outputs (thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL, raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT, generated_at INTEGER NOT NULL);
			CREATE TABLE jobs (kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL, worker_id TEXT, ownership_token TEXT, started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER, retry_remaining INTEGER NOT NULL, last_error TEXT, input_watermark INTEGER, last_success_watermark INTEGER, PRIMARY KEY (kind, job_key));
		`);
		older.run("INSERT INTO threads VALUES ('older-thread', ?, '/tmp/older-thread.jsonl', '/repo', 'cli')", [
			NOW - 13 * 3600,
		]);
		older.close();

		const first = openMemoryDb(dbPath);
		const second = openMemoryDb(dbPath);
		try {
			expect(findThreadIdentitiesByRolloutPath(second, ["/tmp/older-thread.jsonl"])).toEqual(
				new Map([["/tmp/older-thread.jsonl", { id: "older-thread", cwd: "/repo", rolloutStamp: null }]]),
			);
			expect(claimStage1Jobs(first, stage1Params).map(claim => claim.threadId)).toEqual(["older-thread"]);
		} finally {
			closeMemoryDb(second);
			closeMemoryDb(first);
		}
	});

	test("markGlobalPhase2FailedUnowned recovers lost ownership", () =>
		withDb(db => {
			const scope = { retryDelaySeconds: 120, nowSec: NOW, cwd: PROJECT_CWD };
			enqueueGlobalWatermark(db, 100, PROJECT_CWD, watermark);
			const claim = tryClaimGlobalPhase2Job(db, {
				workerId: "test-worker",
				leaseSeconds: 60,
				nowSec: NOW,
				cwd: PROJECT_CWD,
			});
			if (claim.kind !== "claimed") throw new Error(`Expected a claim, got ${claim.kind}`);
			db.prepare("UPDATE jobs SET ownership_token = NULL, lease_until = ? WHERE kind = ? AND job_key = ?").run(
				NOW - 1,
				GLOBAL_KIND,
				GLOBAL_KEY,
			);

			const token = claim.claim.ownershipToken;
			expect(markGlobalPhase2Failed(db, { ...scope, ownershipToken: token, reason: "strict-fail" })).toBe(false);
			expect(markGlobalPhase2FailedUnowned(db, { ...scope, reason: "fallback-fail" })).toBe(true);
			expect(globalJob(db, "status, last_error")).toEqual({ status: "error", last_error: "fallback-fail" });
		}));

	test("enqueueGlobalWatermark force-dirties when watermark does not advance", () =>
		withDb(db => {
			enqueueGlobalWatermark(db, 100, PROJECT_CWD, watermark);
			db.prepare(
				"UPDATE jobs SET status = 'done', input_watermark = 100, last_success_watermark = 100, retry_remaining = 0, retry_at = 999 WHERE kind = ? AND job_key = ?",
			).run(GLOBAL_KIND, GLOBAL_KEY);
			enqueueGlobalWatermark(db, 80, PROJECT_CWD, watermark);
			expect(globalJob(db, "input_watermark, last_success_watermark, retry_remaining, retry_at")).toEqual({
				input_watermark: 101,
				last_success_watermark: 100,
				retry_remaining: 3,
				retry_at: null,
			});
		}));

	test("startup memory scan reads cwd/id from the session header after a title slot", async () => {
		const agentDir = tempDir.join("agent");
		const sessionDir = path.join(agentDir, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		const currentSessionFile = path.join(sessionDir, "current-file.jsonl");
		const rolloutFile = path.join(sessionDir, "rollout-file.jsonl");
		const journal = (id: string, ...entries: object[]) =>
			[
				{ type: "title", v: 1, title: id, updatedAt: "2026-06-27T00:00:00.000Z" },
				{ type: "session", id, cwd: PROJECT_CWD },
				...entries,
			]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n";
		await Bun.write(currentSessionFile, journal("current-thread"));
		await Bun.write(
			rolloutFile,
			journal("rollout-header-id", {
				type: "message",
				message: { role: "user", content: "remember this rollout" },
			}),
		);
		const model = { provider: "openai", id: "test-model", name: "test-model", contextWindow: 32_000 } as Model;
		const settings = Settings.isolated({
			"memories.enabled": true,
			"memories.minRolloutIdleHours": 0,
			"memories.maxRolloutsPerStartup": 16,
			"memories.threadScanLimit": 64,
			"memories.phase2HeartbeatSeconds": 1,
		});
		const settled = Promise.withResolvers<void>();
		const session = {
			sessionManager: {
				getSessionFile: () => currentSessionFile,
				getSessionDir: () => sessionDir,
				getSessionId: () => "current-thread",
				getCwd: () => PROJECT_CWD,
				getBranch: () => [],
				appendCustomEntry: () => "",
			},
			settings,
			model,
			proposeHeadRefresh: async () => settled.resolve(),
		} as unknown as Parameters<typeof startMemoryStartupTask>[0]["session"];
		const modelRegistry = {
			find: () => model,
			getAll: () => [model],
			getApiKey: async () => "test-api-key",
			resolver: () => async () => "test-api-key",
		} as unknown as Parameters<typeof startMemoryStartupTask>[0]["modelRegistry"];
		const replies = [
			{ rollout_summary: "Rollout summary", rollout_slug: "slot-rollout", raw_memory: "Raw memory" },
			{ memory_md: "# Memory\n\nBody", memory_summary: "Summary", skills: [] },
		];
		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(async () => createAssistantMessage(JSON.stringify(replies.shift())));

		startMemoryStartupTask({ session, settings, modelRegistry, agentDir, taskDepth: 0 });

		await settled.promise;
		expect(completeSpy).toHaveBeenCalledTimes(2);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		const rows = db.prepare("SELECT id, cwd FROM threads ORDER BY id").all() as Array<{ id: string; cwd: string }>;
		closeMemoryDb(db);
		expect(rows).toEqual([{ id: "rollout-header-id", cwd: PROJECT_CWD }]);
	});

	test("clearMemoryData removes thread/output/job state", () =>
		withDb(db => {
			upsertThreads(db, [thread("thread-a", 100)]);
			db.prepare(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
			).run("thread-a", 100, "raw", "summary", null, 100);
			enqueueGlobalWatermark(db, 100, PROJECT_CWD, watermark);
			db.prepare(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES (?, ?, ?, ?, ?, ?)",
			).run("some_other_job", "x", "pending", 1, 0, 0);

			clearMemoryData(db, PROJECT_CWD);

			expect([count(db, "threads"), count(db, "stage1_outputs"), count(db, "jobs")]).toEqual([0, 0, 1]);
		}));
});
