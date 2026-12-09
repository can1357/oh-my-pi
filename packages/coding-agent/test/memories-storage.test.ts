import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { Database } from "bun:sqlite";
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
	markGlobalPhase2Failed,
	markGlobalPhase2FailedUnowned,
	openMemoryDb,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

import { createAssistantMessage } from "./helpers/agent-session-setup";
import { memoryStartupSession } from "./helpers/memory-startup-session";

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
		// The session's manager opens this file, so its title slot is the fixed-width one a session writes.
		await Bun.write(
			currentSessionFile,
			`${serializeTitleSlot({ title: "current-thread", updatedAt: "2026-06-27T00:00:00.000Z" })}${JSON.stringify({ type: "session", id: "current-thread", cwd: PROJECT_CWD })}\n`,
		);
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
		// The header's project dir is absent on this machine, so the manager would resume in the launch cwd without this.
		const sessionManager = await SessionManager.open(currentSessionFile, sessionDir, undefined, {
			initialCwd: PROJECT_CWD,
		});
		await sessionManager.close();
		const session = {
			sessionManager,
			settings,
			model,
			...memoryStartupSession(),
			refreshBaseSystemPrompt: async () => settled.resolve(),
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
