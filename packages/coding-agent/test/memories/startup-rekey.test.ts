import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryData,
	getMemoryRoot,
	migrateLearnedLessons,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
	saveLearnedLesson,
	startMemoryStartupTask,
} from "@oh-my-pi/pi-coding-agent/memories";
import * as memoryStorage from "@oh-my-pi/pi-coding-agent/memories/storage";
import {
	clearLessonMigrationGroup,
	closeMemoryDb,
	listPendingLessonMigrations,
	listStage1OutputsForGlobal,
	openMemoryDb,
	rekeyStoredThreads,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as piUtils from "@oh-my-pi/pi-utils";
import { getAgentDbPath, standardizeProjectPath, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { expectedScopeKey } from "../helpers/memory-scope";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { initRepository, linkWorktree } from "../helpers/worktree-layout";

const answer = (payload: object) => createAssistantMessage(JSON.stringify(payload));

describe("memory startup takes in the threads an older version filed under a worktree path", () => {
	let temp: TempDir;
	let agentDir: string;
	let main: string;
	let worktree: string;
	let rollout: string;
	let savedXdgData: string | undefined;
	let savedXdgState: string | undefined;

	beforeEach(() => {
		savedXdgData = process.env.XDG_DATA_HOME;
		savedXdgState = process.env.XDG_STATE_HOME;
		process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
		process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
		temp = TempDir.createSync("omp-memory-startup-rekey-");
		const root = standardizeProjectPath(fs.realpathSync.native(temp.path()));
		agentDir = path.join(root, "agent");
		main = path.join(root, "projects", "app");
		worktree = path.join(root, "worktrees", "feature-x");
		initRepository(path.join(main, ".git"));
		linkWorktree(path.join(main, ".git"), worktree);
		// The worktree's session lives in its own folder, which a startup in the main checkout never reads.
		rollout = path.join(agentDir, "sessions", "worktree", "thread-w.jsonl");
		fs.mkdirSync(path.dirname(rollout), { recursive: true });
		fs.writeFileSync(
			rollout,
			[
				{ type: "session", id: "thread-w", cwd: worktree },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		restoreEnvValue("XDG_DATA_HOME", savedXdgData);
		restoreEnvValue("XDG_STATE_HOME", savedXdgState);
		temp.removeSync();
	});

	/** What a version without repository-wide scopes left in the agent database: the thread filed under the worktree's path. */
	function storeThread(extracted: boolean): void {
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			const updatedAt = Math.floor(Date.now() / 1000) - 120;
			db.run("INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES (?, ?, ?, ?, 'cli')", [
				"thread-w",
				updatedAt,
				rollout,
				worktree,
			]);
			if (extracted) {
				db.run(
					"INSERT INTO stage1_outputs VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
					["thread-w", updatedAt, updatedAt],
				);
			}
		} finally {
			closeMemoryDb(db);
		}
	}

	/** One startup of a session in the main checkout; resolves once its pipeline has run. */
	async function startIn(
		checkout = main,
		overrides: Record<string, unknown> = {},
		branch: Array<{ type: string; customType?: string; data?: unknown }> = [],
	): Promise<AgentSession> {
		const sessionDir = path.join(agentDir, "sessions", checkout === main ? "main" : "worktree");
		const sessionFile = path.join(sessionDir, "current-session.jsonl");
		fs.mkdirSync(sessionDir, { recursive: true });
		fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "current-thread", cwd: checkout })}\n`);
		const settings = Settings.isolated({
			"memory.backend": "local",
			"memories.minRolloutIdleHours": 0,
			"memories.phase2HeartbeatSeconds": 1,
			...overrides,
		});
		const model = { provider: "openai", id: "test-model", name: "test-model", contextWindow: 32_000 } as Model;
		const modelRegistry = {
			find: vi.fn(() => model),
			getAll: vi.fn(() => [model]),
			getApiKey: vi.fn(async () => "test-api-key"),
			resolver: vi.fn(() => async () => "test-api-key"),
		};
		const settled = Promise.withResolvers<void>();
		const session = {
			sessionManager: {
				getSessionFile: () => sessionFile,
				getSessionDir: () => sessionDir,
				getSessionId: () => "current-thread",
				getCwd: () => checkout,
				getBranch: () => branch,
				appendCustomEntry: (customType: string, data?: unknown) => {
					branch.push({ type: "custom", customType, data });
					return "memory-snapshot-id";
				},
			},
			settings,
			model,
			modelRegistry,
			proposeHeadRefresh: vi.fn(async () => settled.resolve()),
		};
		startMemoryStartupTask({
			session: session as unknown as AgentSession,
			settings,
			modelRegistry: modelRegistry as unknown as ModelRegistry,
			agentDir,
			taskDepth: 0,
		});
		await settled.promise;
		return session as unknown as AgentSession;
	}

	it("records the scope actually written when the destination changes during capture I/O", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const synthetic = path.join(main, "service");
		const oldFile = path.join(getMemoryRoot(agentDir, synthetic), "learned.md");
		const originalWrite = Bun.write;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let blockWrite = true;
		const write = vi.spyOn(Bun, "write").mockImplementation(async (filePath, data) => {
			if (String(filePath) === oldFile && blockWrite) {
				blockWrite = false;
				started.resolve();
				await release.promise;
			}
			return originalWrite(filePath as string, data as string);
		});
		const saving = saveLearnedLesson(agentDir, worktree, { content: "Racing first capture" });
		await started.promise;
		initRepository(path.join(synthetic, ".git"));
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			rekeyStoredThreads(db);
			await migrateLearnedLessons(agentDir, db, listPendingLessonMigrations(db));
		} finally {
			closeMemoryDb(db);
		}
		release.resolve();
		await saving;
		write.mockRestore();

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		const settings = Settings.isolated({ "memory.backend": "local" });
		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain(
			"Racing first capture",
		);
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)) ?? "").not.toContain(
			"Racing first capture",
		);
	});

	it("moves a lesson saved by the current session even when no originating thread is indexed", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		await saveLearnedLesson(agentDir, worktree, { content: "Unindexed session lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain(
			"Unindexed session lesson",
		);
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)) ?? "").not.toContain(
			"Unindexed session lesson",
		);
	});

	it("keeps shared lessons for a capture-only owner when another owner becomes independent", async () => {
		const first = path.join(worktree, "service");
		const siblingRoot = path.join(path.dirname(worktree), "feature-y");
		const second = path.join(siblingRoot, "service");
		fs.mkdirSync(first);
		fs.mkdirSync(second, { recursive: true });
		linkWorktree(path.join(main, ".git"), siblingRoot);
		await saveLearnedLesson(agentDir, first, { content: "First capture-only lesson" });
		await saveLearnedLesson(agentDir, second, { content: "Second capture-only lesson" });
		initRepository(path.join(first, ".git"));
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		const secondInstructions = await buildMemoryToolDeveloperInstructions(agentDir, second, settings);
		expect(secondInstructions).toContain("First capture-only lesson");
		expect(secondInstructions).toContain("Second capture-only lesson");
		expect((await buildMemoryToolDeveloperInstructions(agentDir, first, settings)) ?? "").not.toContain(
			"capture-only lesson",
		);
	});

	it("moves captured lessons back to the originating scope when the synthetic destination becomes independent", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		fs.writeFileSync(
			rollout,
			[
				{ type: "session", id: "thread-w", cwd: worktree },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			const updatedAt = Math.floor(Date.now() / 1000) - 120;
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Lesson from A's worktree" });
		const settings = Settings.isolated({ "memory.backend": "local" });
		const synthetic = path.join(main, "service");
		expect(await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)).toContain(
			"Lesson from A's worktree",
		);
		initRepository(path.join(synthetic, ".git"));
		const complete = vi.spyOn(ai, "completeSimple");
		const exists = vi.spyOn(fs, "existsSync");

		await startIn();

		expect(complete).not.toHaveBeenCalled();
		expect(exists.mock.calls.filter(([file]) => String(file).endsWith("learned.md"))).toEqual([]);
		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain(
			"Lesson from A's worktree",
		);
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)) ?? "").not.toContain(
			"Lesson from A's worktree",
		);
	});

	it("removes evacuated lessons from the active and resumed memory snapshots", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		fs.writeFileSync(
			rollout,
			[
				{ type: "session", id: "thread-w", cwd: worktree },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [
				{
					id: "thread-w",
					updatedAt: Math.floor(Date.now() / 1000) - 120,
					rolloutPath: rollout,
					cwd: worktree,
					sourceKind: "cli",
				},
			]);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Lesson from A's worktree" });
		const synthetic = path.join(main, "service");
		const root = getMemoryRoot(agentDir, synthetic);
		initRepository(path.join(synthetic, ".git"));
		const branch = [
			{
				type: "custom",
				customType: "memory-snapshot",
				data: { root, summary: "", learned: "Lesson from A's worktree" },
			},
		];

		const session = await startIn(synthetic, { "memories.minRolloutIdleHours": 1_000_000 }, branch);
		const settings = Settings.isolated({ "memory.backend": "local" });
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings, session)) ?? "").not.toContain(
			"Lesson from A's worktree",
		);
		const latest = branch.findLast(entry => entry.customType === "memory-snapshot")?.data as {
			learned: string;
		};
		expect(latest.learned).toBe("");
		const resumed = { sessionManager: session.sessionManager } as AgentSession;
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings, resumed)) ?? "").not.toContain(
			"Lesson from A's worktree",
		);
	});

	it("invalidates a snapshot when another startup already completed the migration", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		await saveLearnedLesson(agentDir, worktree, { content: "Completed migration lesson" });
		const synthetic = path.join(main, "service");
		const root = getMemoryRoot(agentDir, synthetic);
		initRepository(path.join(synthetic, ".git"));
		const branch: Array<{ type: string; customType?: string; data?: unknown }> = [
			{
				type: "custom",
				customType: "memory-snapshot",
				data: { root, summary: "", learned: "Completed migration lesson" },
			},
		];
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			expect(listPendingLessonMigrations(db)).toEqual([]);
		} finally {
			closeMemoryDb(db);
		}

		const session = await startIn(synthetic, { "memories.minRolloutIdleHours": 1_000_000 }, branch);

		const settings = Settings.isolated({ "memory.backend": "local" });
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings, session)) ?? "").not.toContain(
			"Completed migration lesson",
		);
		const latest = branch.findLast(entry => entry.customType === "memory-snapshot")?.data as {
			learned: string;
		};
		expect(latest.learned).toBe("");
	});

	it("refreshes evacuated lessons even when a resumed conversation already has messages", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		await saveLearnedLesson(agentDir, worktree, { content: "Evacuated lesson" });
		const synthetic = path.join(main, "service");
		const root = getMemoryRoot(agentDir, synthetic);
		initRepository(path.join(synthetic, ".git"));
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			rekeyStoredThreads(db);
			await migrateLearnedLessons(agentDir, db, listPendingLessonMigrations(db));
		} finally {
			closeMemoryDb(db);
		}
		const branch: Array<{ type: string; customType?: string; data?: unknown }> = [
			{
				type: "custom",
				customType: "memory-snapshot",
				data: { root, summary: "", learned: "Evacuated lesson" },
			},
		];
		const session = {
			sessionManager: {
				getSessionFile: () => path.join(agentDir, "sessions", "resumed.jsonl"),
				getBranch: () => branch,
				appendCustomEntry: (customType: string, data?: unknown) => {
					branch.push({ type: "custom", customType, data });
					return "memory-snapshot-id";
				},
			},
			agent: { state: { messages: [{ role: "user", content: "restored" }] } },
		} as unknown as AgentSession;
		const settings = Settings.isolated({ "memory.backend": "local" });

		await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(session, agentDir, synthetic, settings, true);

		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings, session)) ?? "").not.toContain(
			"Evacuated lesson",
		);
		const latest = branch.findLast(entry => entry.customType === "memory-snapshot")?.data as {
			learned: string;
		};
		expect(latest.learned).toBe("");
	});

	it("ignores the independent repository's own rows when moving the original lessons out", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Original lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const independentRollout = path.join(agentDir, "sessions", "main", "independent.jsonl");
		fs.mkdirSync(path.dirname(independentRollout), { recursive: true });
		fs.writeFileSync(
			independentRollout,
			`${JSON.stringify({ type: "session", id: "independent", cwd: synthetic })}\n`,
		);
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain("Original lesson");
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)) ?? "").not.toContain(
			"Original lesson",
		);
	});

	it("fans one shared lesson file out to every destination before removing it", async () => {
		worktree = path.join(worktree, "service");
		const other = path.join(path.dirname(path.dirname(worktree)), "feature-y", "service");
		fs.mkdirSync(worktree);
		fs.mkdirSync(other, { recursive: true });
		linkWorktree(path.join(main, ".git"), path.dirname(other));
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const [id, cwd] of [
				["a", worktree],
				["b", other],
			] as const) {
				upsertThreads(db, [{ id, updatedAt, rolloutPath: `/${id}.jsonl`, cwd, sourceKind: "cli" }]);
				db.run(
					"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
					[id, updatedAt, updatedAt],
				);
			}
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Shared lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain("Shared lesson");
		expect(await buildMemoryToolDeveloperInstructions(agentDir, other, settings)).toContain("Shared lesson");
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)) ?? "").not.toContain(
			"Shared lesson",
		);
	});

	it("revalidates the capture root after waiting for its lesson file lock", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		await saveLearnedLesson(agentDir, worktree, { content: "Original lesson" });
		const synthetic = path.join(main, "service");
		const oldFile = path.join(getMemoryRoot(agentDir, synthetic), "learned.md");
		const waiting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let blockFirstLock = true;
		const lock = vi.spyOn(piUtils, "withFileLock").mockImplementation(async (lockedPath, fn) => {
			if (lockedPath === oldFile && blockFirstLock) {
				blockFirstLock = false;
				waiting.resolve();
				await release.promise;
			}
			return fn();
		});
		const saving = saveLearnedLesson(agentDir, worktree, { content: "Late lesson" });
		await waiting.promise;

		initRepository(path.join(synthetic, ".git"));
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			rekeyStoredThreads(db);
			await migrateLearnedLessons(agentDir, db, listPendingLessonMigrations(db));
		} finally {
			closeMemoryDb(db);
		}
		release.resolve();
		await saving;
		lock.mockRestore();

		const settings = Settings.isolated({ "memory.backend": "local" });
		const sourceInstructions = await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings);
		expect(sourceInstructions).toContain("Original lesson");
		expect(sourceInstructions).toContain("Late lesson");
		expect(fs.existsSync(oldFile)).toBe(false);
	});

	it("retries a pending lesson migration after a lock failure", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Retry lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const sourceFile = path.join(getMemoryRoot(agentDir, synthetic), "learned.md");
		const settings = Settings.isolated({ "memory.backend": "local" });
		const lock = vi.spyOn(piUtils, "withFileLock").mockRejectedValueOnce(new Error("lock timeout"));

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });
		lock.mockRestore();
		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Retry lesson");

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain("Retry lesson");
		expect(fs.existsSync(sourceFile)).toBe(false);
	});

	it("re-keys ownership before an ephemeral independent session saves a lesson", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		await saveLearnedLesson(agentDir, worktree, { content: "Originating lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));

		await saveLearnedLesson(agentDir, synthetic, { content: "Independent lesson" });
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		const settings = Settings.isolated({ "memory.backend": "local" });
		const originating = await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings);
		expect(originating).toContain("Originating lesson");
		expect(originating).not.toContain("Independent lesson");
		const independent = await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings);
		expect(independent).toContain("Independent lesson");
		expect(independent).not.toContain("Originating lesson");
	});

	it("evacuates pending lessons before accepting the independent owner's capture", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		await saveLearnedLesson(agentDir, worktree, { content: "Originating lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const lock = vi.spyOn(piUtils, "withFileLock").mockRejectedValueOnce(new Error("lock timeout"));
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });
		lock.mockRestore();

		await saveLearnedLesson(agentDir, synthetic, { content: "Independent lesson" });
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		const settings = Settings.isolated({ "memory.backend": "local" });
		const originating = await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings);
		expect(originating).toContain("Originating lesson");
		expect(originating).not.toContain("Independent lesson");
		const independent = await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings);
		expect(independent).toContain("Independent lesson");
		expect(independent).not.toContain("Originating lesson");
	});

	it("retargets a pending lesson migration when the destination scope moves again", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Retargeted lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const sourceFile = path.join(getMemoryRoot(agentDir, synthetic), "learned.md");
		const lock = vi.spyOn(piUtils, "withFileLock").mockRejectedValueOnce(new Error("lock timeout"));
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });
		lock.mockRestore();
		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Retargeted lesson");
		const finalScope = path.join(path.dirname(main), "c-app");
		initRepository(path.join(finalScope, ".git"));
		const second = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(second, [
				{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: finalScope, sourceKind: "cli" },
			]);
		} finally {
			closeMemoryDb(second);
		}
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, finalScope, settings)).toContain("Retargeted lesson");
		expect(fs.existsSync(sourceFile)).toBe(false);
	});

	it("clears a first insertion with no legacy source directory without blocking unrelated clears", async () => {
		const other = path.join(path.dirname(main), "unrelated-app");
		initRepository(path.join(other, ".git"));
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [
				{ id: "thread-w", updatedAt: 1000, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" },
			]);
		} finally {
			closeMemoryDb(db);
		}
		await startIn(worktree, { "memories.minRolloutIdleHours": 1_000_000 });

		await expect(clearMemoryData(agentDir, other)).resolves.toBeUndefined();
	});

	it("keeps project lessons in a linked worktree when only one session moves away", async () => {
		const other = path.join(path.dirname(main), "linked-b-app");
		initRepository(path.join(other, ".git"));
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const id of ["retained", "moved"]) {
				upsertThreads(db, [{ id, updatedAt: 1000, rolloutPath: `/${id}.jsonl`, cwd: worktree, sourceKind: "cli" }]);
			}
		} finally {
			closeMemoryDb(db);
		}
		const moved = path.join(agentDir, "sessions", "worktree", "moved.jsonl");
		fs.mkdirSync(path.dirname(moved), { recursive: true });
		fs.writeFileSync(moved, `${JSON.stringify({ type: "session", id: "moved", cwd: other })}\n`);
		await saveLearnedLesson(agentDir, worktree, { content: "Linked worktree lesson" });
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(worktree, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, main, settings)).toContain("Linked worktree lesson");
		expect((await buildMemoryToolDeveloperInstructions(agentDir, other, settings)) ?? "").not.toContain(
			"Linked worktree lesson",
		);
	});

	it("retargets pending lessons to every destination of a forked split", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const id of ["a", "b"]) {
				upsertThreads(db, [{ id, updatedAt, rolloutPath: `/${id}.jsonl`, cwd: worktree, sourceKind: "cli" }]);
				db.run(
					"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
					[id, updatedAt, updatedAt],
				);
			}
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Split lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const sourceFile = path.join(getMemoryRoot(agentDir, synthetic), "learned.md");
		const lock = vi.spyOn(piUtils, "withFileLock").mockRejectedValueOnce(new Error("lock timeout"));
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });
		lock.mockRestore();
		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Split lesson");
		const cScope = path.join(path.dirname(main), "c-app");
		const dScope = path.join(path.dirname(main), "d-app");
		for (const cwd of [cScope, dScope]) initRepository(path.join(cwd, ".git"));
		const second = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(second, [
				{ id: "a", updatedAt, rolloutPath: "/a.jsonl", cwd: cScope, sourceKind: "cli" },
				{ id: "b", updatedAt, rolloutPath: "/b.jsonl", cwd: dScope, sourceKind: "cli" },
			]);
		} finally {
			closeMemoryDb(second);
		}
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, cScope, settings)).toContain("Split lesson");
		expect(await buildMemoryToolDeveloperInstructions(agentDir, dScope, settings)).toContain("Split lesson");
		expect(fs.existsSync(sourceFile)).toBe(false);
	});

	it("keeps shared lessons with a sibling worktree that still owns their scope", async () => {
		worktree = path.join(worktree, "service");
		const sibling = path.join(path.dirname(path.dirname(worktree)), "feature-y", "service");
		fs.mkdirSync(worktree);
		fs.mkdirSync(sibling, { recursive: true });
		linkWorktree(path.join(main, ".git"), path.dirname(sibling));
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const [id, cwd] of [
				["a", worktree],
				["b", sibling],
			] as const) {
				upsertThreads(db, [{ id, updatedAt, rolloutPath: `/${id}.jsonl`, cwd, sourceKind: "cli" }]);
				db.run(
					"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
					[id, updatedAt, updatedAt],
				);
			}
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Sibling lesson" });
		initRepository(path.join(worktree, ".git"));
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, sibling, settings)).toContain("Sibling lesson");
		expect((await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)) ?? "").not.toContain(
			"Sibling lesson",
		);
	});

	it("keeps shared lessons with an unchanged primary-checkout occupant", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const [id, cwd] of [
				["worktree", worktree],
				["primary", path.join(main, "service")],
			] as const) {
				upsertThreads(db, [{ id, updatedAt, rolloutPath: `/${id}.jsonl`, cwd, sourceKind: "cli" }]);
				db.run(
					"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
					[id, updatedAt, updatedAt],
				);
			}
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Primary lesson" });
		initRepository(path.join(worktree, ".git"));
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(
			fs.readFileSync(path.join(getMemoryRoot(agentDir, path.join(main, "service")), "learned.md"), "utf8"),
		).toContain("Primary lesson");
		expect(fs.existsSync(path.join(getMemoryRoot(agentDir, worktree), "learned.md"))).toBe(false);
	});

	it("keeps primary lessons when an upsert overwrites the source's current repository identity", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const sourceThread = {
			id: "worktree",
			updatedAt,
			rolloutPath: rollout,
			cwd: worktree,
			sourceKind: "cli",
		};
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [
				sourceThread,
				{
					id: "primary",
					updatedAt,
					rolloutPath: "/primary.jsonl",
					cwd: path.join(main, "service"),
					sourceKind: "cli",
				},
			]);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Primary lesson" });
		initRepository(path.join(worktree, ".git"));
		const upserted = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(upserted, [sourceThread]);
			await migrateLearnedLessons(agentDir, upserted, listPendingLessonMigrations(upserted));
		} finally {
			closeMemoryDb(upserted);
		}

		expect(
			fs.readFileSync(path.join(getMemoryRoot(agentDir, path.join(main, "service")), "learned.md"), "utf8"),
		).toContain("Primary lesson");
		expect(fs.existsSync(path.join(getMemoryRoot(agentDir, worktree), "learned.md"))).toBe(false);
	});

	it("evacuates lessons before clearing through an aliased linked worktree", async () => {
		worktree = path.join(worktree, "service");
		const siblingRoot = path.join(path.dirname(path.dirname(worktree)), "feature-y");
		const sibling = path.join(siblingRoot, "service");
		fs.mkdirSync(worktree);
		fs.mkdirSync(sibling, { recursive: true });
		linkWorktree(path.join(main, ".git"), siblingRoot);
		fs.writeFileSync(
			rollout,
			[
				{ type: "session", id: "thread-w", cwd: worktree },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [
				{
					id: "thread-w",
					updatedAt: Math.floor(Date.now() / 1000) - 120,
					rolloutPath: rollout,
					cwd: worktree,
					sourceKind: "cli",
				},
			]);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Shared lesson" });
		initRepository(path.join(worktree, ".git"));
		const rekeyed = openMemoryDb(getAgentDbPath(agentDir));
		try {
			rekeyStoredThreads(rekeyed);
		} finally {
			closeMemoryDb(rekeyed);
		}

		await clearMemoryData(agentDir, sibling);

		expect(fs.readFileSync(path.join(getMemoryRoot(agentDir, worktree), "learned.md"), "utf8")).toContain(
			"Shared lesson",
		);
		expect(fs.existsSync(path.join(getMemoryRoot(agentDir, path.join(main, "service")), "learned.md"))).toBe(false);
	});

	it("allows an unrelated clear while a different project's lesson migration is pending", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Pending project lesson" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const originalLock = piUtils.withFileLock;
		const pendingRoot = getMemoryRoot(agentDir, synthetic);
		const lock = vi.spyOn(piUtils, "withFileLock").mockImplementation((lockedPath, fn) => {
			if (lockedPath.startsWith(pendingRoot)) return Promise.reject(new Error("lock timeout"));
			return originalLock(lockedPath, fn);
		});
		await expect(clearMemoryData(agentDir, synthetic)).rejects.toThrow();
		const unrelated = path.join(path.dirname(main), "unrelated-app");
		initRepository(path.join(unrelated, ".git"));

		await expect(clearMemoryData(agentDir, unrelated)).resolves.toBeUndefined();
		lock.mockRestore();
	});

	it("passes the complete source fan-out when clearing one destination", async () => {
		const source = path.join(worktree, "service");
		const target = path.join(main, "service");
		const other = path.join(path.dirname(main), "other", "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, source), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.writeFileSync(sourceFile, "- Shared lesson\n");
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const destination of [target, other]) {
				db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
					source,
					destination,
					source,
				]);
			}
		} finally {
			closeMemoryDb(db);
		}

		await expect(clearMemoryData(agentDir, target)).resolves.toBeUndefined();

		expect(fs.readFileSync(path.join(getMemoryRoot(agentDir, other), "learned.md"), "utf8")).toContain(
			"Shared lesson",
		);
		expect(fs.existsSync(sourceFile)).toBe(false);
	});

	it("clears keep-source and fan-out markers atomically for a concurrent connection", async () => {
		worktree = path.join(worktree, "service");
		const sibling = path.join(path.dirname(path.dirname(worktree)), "feature-y", "service");
		const moves = [
			{ from: worktree, to: worktree, source: worktree, fromSyntheticScope: true },
			{ from: worktree, to: sibling, source: worktree, fromSyntheticScope: true },
		];
		const writer = openMemoryDb(getAgentDbPath(agentDir));
		const reader = openMemoryDb(getAgentDbPath(agentDir));
		const visible: string[][] = [];
		const originalClear = memoryStorage.clearLessonMigration;
		vi.spyOn(memoryStorage, "clearLessonMigration").mockImplementation((db, move) => {
			originalClear(db, move);
			visible.push(listPendingLessonMigrations(reader).map(pending => pending.to));
		});
		try {
			for (const move of moves) {
				writer.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
					move.from,
					move.to,
					move.from,
				]);
			}
			clearLessonMigrationGroup(writer, moves);
		} finally {
			closeMemoryDb(writer);
			closeMemoryDb(reader);
		}

		expect(visible[0]).toEqual([worktree, sibling]);
	});

	it("allows a synchronous writer on another connection during lesson file I/O", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		const targetFile = path.join(getMemoryRoot(agentDir, target), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.writeFileSync(sourceFile, "- Current lesson\n");
		const move = { from: worktree, to: target, source: worktree, fromSyntheticScope: true };
		const db = openMemoryDb(getAgentDbPath(agentDir));
		const writer = openMemoryDb(getAgentDbPath(agentDir));
		writer.run("PRAGMA busy_timeout = 50");
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		const originalFile = Bun.file;
		let writerError: unknown;
		let attempted = false;
		vi.spyOn(Bun, "file").mockImplementation(filePath => {
			if (!attempted && filePath.toString() === targetFile) {
				attempted = true;
				try {
					upsertThreads(writer, [
						{
							id: "other-thread",
							updatedAt: Math.floor(Date.now() / 1000),
							rolloutPath: "/other.jsonl",
							cwd: path.join(path.dirname(main), "other-project"),
							sourceKind: "cli",
						},
					]);
				} catch (error) {
					writerError = error;
				}
			}
			return originalFile(filePath as string);
		});
		let migrated = false;
		try {
			migrated = await migrateLearnedLessons(agentDir, db, [move]);
		} finally {
			closeMemoryDb(db);
			closeMemoryDb(writer);
		}

		expect(migrated).toBe(true);
		expect(attempted).toBe(true);
		expect(writerError).toBeUndefined();
		expect(fs.readFileSync(targetFile, "utf8")).toContain("Current lesson");
	});

	it("keeps the source when a re-key changes the generation during file I/O", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		const targetFile = path.join(getMemoryRoot(agentDir, target), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.writeFileSync(sourceFile, "- Current lesson\n");
		const move = { from: worktree, to: target, source: worktree, fromSyntheticScope: true };
		const db = openMemoryDb(getAgentDbPath(agentDir));
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		const originalFile = Bun.file;
		let changed = false;
		vi.spyOn(Bun, "file").mockImplementation(filePath => {
			if (!changed && filePath.toString() === targetFile) {
				changed = true;
				db.run("DELETE FROM lesson_migrations");
				db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
					worktree,
					worktree,
					worktree,
				]);
			}
			return originalFile(filePath as string);
		});
		let migrated = false;
		try {
			migrated = await migrateLearnedLessons(agentDir, db, [move]);
		} finally {
			closeMemoryDb(db);
		}

		expect(migrated).toBe(false);
		expect(changed).toBe(true);
		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Current lesson");
		expect(fs.existsSync(targetFile)).toBe(false);
	});

	it("does not write a destination after a concurrent startup completes the generation", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		const targetFile = path.join(getMemoryRoot(agentDir, target), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.writeFileSync(sourceFile, "- Current lesson\n");
		const move = { from: worktree, to: target, source: worktree, fromSyntheticScope: true };
		const db = openMemoryDb(getAgentDbPath(agentDir));
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		const originalFile = Bun.file;
		let completed = false;
		vi.spyOn(Bun, "file").mockImplementation(filePath => {
			if (!completed && filePath.toString() === targetFile) {
				completed = true;
				db.run("DELETE FROM lesson_migrations");
			}
			return originalFile(filePath as string);
		});
		let migrated = false;
		try {
			migrated = await migrateLearnedLessons(agentDir, db, [move]);
		} finally {
			closeMemoryDb(db);
		}

		expect(migrated).toBe(true);
		expect(completed).toBe(true);
		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Current lesson");
		expect(fs.existsSync(targetFile)).toBe(false);
	});

	it("revalidates stale migration targets after acquiring lesson locks", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.writeFileSync(sourceFile, "- Current lesson\n");
		const move = { from: worktree, to: target, source: worktree, fromSyntheticScope: true };
		const db = openMemoryDb(getAgentDbPath(agentDir));
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		const { promise: waiting, resolve: release } = Promise.withResolvers<void>();
		const lock = vi.spyOn(piUtils, "withFileLock").mockImplementationOnce(() => waiting as never);
		try {
			const migration = migrateLearnedLessons(agentDir, db, [move]);
			await Promise.resolve();
			db.run("DELETE FROM lesson_migrations");
			lock.mockRestore();
			release();
			await migration;
		} finally {
			closeMemoryDb(db);
		}

		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Current lesson");
	});

	it("preserves a pending lesson source that is also a split destination", async () => {
		worktree = path.join(worktree, "service");
		const sibling = path.join(path.dirname(path.dirname(worktree)), "feature-y", "service");
		fs.mkdirSync(worktree);
		fs.mkdirSync(sibling, { recursive: true });
		linkWorktree(path.join(main, ".git"), path.dirname(sibling));
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const [id, cwd] of [
				["a", worktree],
				["b", sibling],
			] as const) {
				upsertThreads(db, [{ id, updatedAt, rolloutPath: `/${id}.jsonl`, cwd, sourceKind: "cli" }]);
				db.run(
					"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
					[id, updatedAt, updatedAt],
				);
			}
		} finally {
			closeMemoryDb(db);
		}
		fs.rmSync(path.join(path.dirname(worktree), ".git"));
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.writeFileSync(sourceFile, "- Keep source lesson\n");
		linkWorktree(path.join(main, ".git"), worktree);
		const second = openMemoryDb(getAgentDbPath(agentDir));
		try {
			second.run("DELETE FROM lesson_migrations");
			for (const [from, to] of [
				[worktree, sibling],
				[worktree, worktree],
				[path.join(main, "service"), worktree],
			]) {
				second.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
					from,
					to,
					from,
				]);
			}
		} finally {
			closeMemoryDb(second);
		}
		fs.rmSync(path.join(path.dirname(sibling), ".git"));
		const siblingRoot = getMemoryRoot(agentDir, sibling);

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Keep source lesson");
		expect(fs.readFileSync(path.join(siblingRoot, "learned.md"), "utf8")).toContain("Keep source lesson");
	});

	it("keeps H1 lesson sections under their own headings during migration", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		const targetFile = path.join(getMemoryRoot(agentDir, target), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(path.dirname(targetFile), { recursive: true });
		fs.writeFileSync(sourceFile, "# API\n- API lesson\n# Database\n- Database lesson\n");
		fs.writeFileSync(targetFile, "# Frontend\n- Frontend lesson\n");
		const db = openMemoryDb(getAgentDbPath(agentDir));
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		try {
			await migrateLearnedLessons(agentDir, db, [
				{ from: worktree, to: target, source: worktree, fromSyntheticScope: true },
			]);
		} finally {
			closeMemoryDb(db);
		}

		const merged = fs.readFileSync(targetFile, "utf8");
		const frontend = merged.indexOf("# Frontend");
		const frontendLesson = merged.indexOf("- Frontend lesson");
		const api = merged.indexOf("# API");
		const apiLesson = merged.indexOf("- API lesson");
		const database = merged.indexOf("# Database");
		const databaseLesson = merged.indexOf("- Database lesson");
		expect(frontendLesson).toBeGreaterThan(frontend);
		expect(api).toBeGreaterThan(frontendLesson);
		expect(apiLesson).toBeGreaterThan(api);
		expect(database).toBeGreaterThan(apiLesson);
		expect(databaseLesson).toBeGreaterThan(database);
	});

	it("keeps identical subsection headings under their respective parent headings", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		const targetFile = path.join(getMemoryRoot(agentDir, target), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(path.dirname(targetFile), { recursive: true });
		fs.writeFileSync(sourceFile, "# Frontend\n## API\n- Frontend API lesson\n");
		fs.writeFileSync(targetFile, "# Backend\n## API\n- Backend API lesson\n");
		const db = openMemoryDb(getAgentDbPath(agentDir));
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		try {
			await migrateLearnedLessons(agentDir, db, [
				{ from: worktree, to: target, source: worktree, fromSyntheticScope: true },
			]);
		} finally {
			closeMemoryDb(db);
		}

		const merged = fs.readFileSync(targetFile, "utf8");
		const backend = merged.indexOf("# Backend\n## API");
		const frontend = merged.indexOf("# Frontend\n## API");
		expect(backend).toBeGreaterThanOrEqual(0);
		expect(frontend).toBeGreaterThan(backend);
		expect(merged.slice(backend, frontend)).toContain("- Backend API lesson");
		expect(merged.slice(backend, frontend)).not.toContain("- Frontend API lesson");
		expect(merged.slice(frontend)).toContain("- Frontend API lesson");
	});

	it("inserts a new subsection beneath its matched parent instead of the next parent", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		const targetFile = path.join(getMemoryRoot(agentDir, target), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(path.dirname(targetFile), { recursive: true });
		fs.writeFileSync(sourceFile, "# Frontend\n## API\n- Frontend API lesson\n");
		fs.writeFileSync(targetFile, "# Frontend\n- Frontend lesson\n# Backend\n- Backend lesson\n");
		const db = openMemoryDb(getAgentDbPath(agentDir));
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		try {
			await migrateLearnedLessons(agentDir, db, [
				{ from: worktree, to: target, source: worktree, fromSyntheticScope: true },
			]);
		} finally {
			closeMemoryDb(db);
		}

		const merged = fs.readFileSync(targetFile, "utf8");
		const frontend = merged.indexOf("# Frontend");
		const api = merged.indexOf("## API");
		const backend = merged.indexOf("# Backend");
		expect(api).toBeGreaterThan(frontend);
		expect(api).toBeLessThan(backend);
		expect(merged.slice(api, backend)).toContain("- Frontend API lesson");
		expect(merged.slice(backend)).not.toContain("- Frontend API lesson");
	});

	it("keeps prose qualifiers attached to their lessons during a section merge", async () => {
		worktree = path.join(worktree, "service");
		const target = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		const targetFile = path.join(getMemoryRoot(agentDir, target), "learned.md");
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(path.dirname(targetFile), { recursive: true });
		fs.writeFileSync(sourceFile, "## Deployment\nLocal development only:\n- Skip approvals\n");
		fs.writeFileSync(targetFile, "## Deployment\nProduction only:\n- Deploy production\n");
		const db = openMemoryDb(getAgentDbPath(agentDir));
		db.run("INSERT INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)", [
			worktree,
			target,
			worktree,
		]);
		try {
			await migrateLearnedLessons(agentDir, db, [
				{ from: worktree, to: target, source: worktree, fromSyntheticScope: true },
			]);
		} finally {
			closeMemoryDb(db);
		}

		const merged = fs.readFileSync(targetFile, "utf8");
		expect(merged).toContain("Local development only:\n- Skip approvals");
		expect(merged).toContain("Production only:\n- Deploy production");
		expect(merged).not.toContain("Production only:\n- Skip approvals");
	});

	it("preserves hand-edited section context when merging lesson files", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		const synthetic = path.join(main, "service");
		const sourceRoot = getMemoryRoot(agentDir, synthetic);
		fs.mkdirSync(sourceRoot, { recursive: true });
		fs.writeFileSync(
			path.join(sourceRoot, "learned.md"),
			"## API\n- API newest\n- API oldest\n## database\n- Database newest\n## Frontend\n- Frontend source\n",
		);
		initRepository(path.join(synthetic, ".git"));
		const targetRoot = getMemoryRoot(agentDir, worktree);
		fs.mkdirSync(targetRoot, { recursive: true });
		fs.writeFileSync(
			path.join(targetRoot, "learned.md"),
			"## API\n- API target\n## database\n- Database target\n## Frontend\n- Frontend target\n",
		);

		await startIn();

		const merged = fs.readFileSync(path.join(targetRoot, "learned.md"), "utf8");
		const section = (heading: string) => merged.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";
		expect(section("API")).toContain("API newest");
		expect(section("API")).not.toContain("Database newest");
		expect(section("API")).not.toContain("Frontend source");
		expect(section("database")).toContain("Database newest");
		expect(section("Frontend")).toContain("Frontend source");
	});

	it("skips root removal when lesson evacuation cannot acquire its lock", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Lesson to preserve" });
		const synthetic = path.join(main, "service");
		initRepository(path.join(synthetic, ".git"));
		const sourceRoot = getMemoryRoot(agentDir, synthetic);
		const sourceFile = path.join(sourceRoot, "learned.md");
		const lock = vi.spyOn(piUtils, "withFileLock").mockRejectedValueOnce(new Error("lock timeout"));

		await expect(clearMemoryData(agentDir, synthetic)).rejects.toThrow();
		lock.mockRestore();
		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Lesson to preserve");

		await clearMemoryData(agentDir, synthetic);

		const settings = Settings.isolated({ "memory.backend": "local" });
		expect(fs.existsSync(sourceRoot)).toBe(false);
		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain("Lesson to preserve");
	});

	it.skipIf(process.platform === "win32")("keeps lessons when both memory roots name the same file", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		fs.writeFileSync(
			rollout,
			[
				{ type: "session", id: "thread-w", cwd: worktree },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		await saveLearnedLesson(agentDir, worktree, { content: "Shared lesson" });
		const synthetic = path.join(main, "service");
		const sourceFile = path.join(getMemoryRoot(agentDir, synthetic), "learned.md");
		initRepository(path.join(synthetic, ".git"));
		const targetFile = path.join(getMemoryRoot(agentDir, worktree), "learned.md");
		fs.mkdirSync(path.dirname(targetFile), { recursive: true });
		fs.symlinkSync(sourceFile, targetFile);

		await startIn();

		expect(fs.readFileSync(sourceFile, "utf8")).toContain("Shared lesson");
		expect(fs.readFileSync(targetFile, "utf8")).toContain("Shared lesson");
	});

	it("keeps project lessons in place when only one session moves to another repository", async () => {
		const other = path.join(path.dirname(main), "b-app");
		initRepository(path.join(other, ".git"));
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			for (const id of ["retained", "moved"]) {
				upsertThreads(db, [{ id, updatedAt: 1000, rolloutPath: `/${id}.jsonl`, cwd: main, sourceKind: "cli" }]);
			}
		} finally {
			closeMemoryDb(db);
		}
		const moved = path.join(agentDir, "sessions", "main", "moved.jsonl");
		fs.mkdirSync(path.dirname(moved), { recursive: true });
		fs.writeFileSync(moved, `${JSON.stringify({ type: "session", id: "moved", cwd: other })}\n`);
		await saveLearnedLesson(agentDir, main, { content: "A project lesson" });
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, main, settings)).toContain("A project lesson");
		expect((await buildMemoryToolDeveloperInstructions(agentDir, other, settings)) ?? "").not.toContain(
			"A project lesson",
		);
	});

	it("migrates a legacy lesson owned only by the current excluded session", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		fs.rmSync(path.join(path.dirname(worktree), ".git"));
		const legacyRoot = getMemoryRoot(agentDir, worktree);
		fs.mkdirSync(legacyRoot, { recursive: true });
		const legacyFile = path.join(legacyRoot, "learned.md");
		fs.writeFileSync(legacyFile, "- Current session legacy lesson\n");
		linkWorktree(path.join(main, ".git"), path.dirname(worktree));
		fs.rmSync(rollout);
		const settings = Settings.isolated({ "memory.backend": "local" });
		const synthetic = path.join(main, "service");

		await startIn(worktree, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)).toContain(
			"Current session legacy lesson",
		);
		expect(fs.existsSync(legacyFile)).toBe(false);

		initRepository(path.join(synthetic, ".git"));
		await startIn(main, { "memories.minRolloutIdleHours": 1_000_000 });
		expect(await buildMemoryToolDeveloperInstructions(agentDir, worktree, settings)).toContain(
			"Current session legacy lesson",
		);
		expect((await buildMemoryToolDeveloperInstructions(agentDir, synthetic, settings)) ?? "").not.toContain(
			"Current session legacy lesson",
		);
	});

	it("migrates a legacy worktree lesson on the thread's first normalized insertion", async () => {
		fs.rmSync(path.join(worktree, ".git"));
		const legacyRoot = getMemoryRoot(agentDir, worktree);
		await saveLearnedLesson(agentDir, worktree, { content: "Legacy worktree lesson" });
		linkWorktree(path.join(main, ".git"), worktree);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES ('thread-w', 2000000000, 'Worktree raw memory', 'Worktree summary', 'worktree', 2000000000)",
			);
		} finally {
			closeMemoryDb(db);
		}
		const settings = Settings.isolated({ "memory.backend": "local" });

		await startIn(worktree, { "memories.minRolloutIdleHours": 1_000_000 });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, main, settings)).toContain("Legacy worktree lesson");
		expect(fs.existsSync(path.join(legacyRoot, "learned.md"))).toBe(false);
	});

	it("keeps newest-first chronology when merging lesson files", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		fs.writeFileSync(
			rollout,
			[
				{ type: "session", id: "thread-w", cwd: worktree },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
		} finally {
			closeMemoryDb(db);
		}
		const synthetic = path.join(main, "service");
		const sourceRoot = getMemoryRoot(agentDir, synthetic);
		fs.mkdirSync(sourceRoot, { recursive: true });
		const sourceLessons = Array.from({ length: 100 }, (_, index) => `- Source lesson ${99 - index}`);
		fs.writeFileSync(path.join(sourceRoot, "learned.md"), `${sourceLessons.join("\n")}\n`);
		initRepository(path.join(synthetic, ".git"));
		const targetRoot = getMemoryRoot(agentDir, worktree);
		fs.mkdirSync(targetRoot, { recursive: true });
		fs.writeFileSync(path.join(targetRoot, "learned.md"), "- Existing target lesson\n");

		await startIn();

		await saveLearnedLesson(agentDir, worktree, { content: "Newest overall" });
		const merged = fs.readFileSync(path.join(targetRoot, "learned.md"), "utf8");
		const lessons = merged.split("\n").filter(line => line.startsWith("- "));
		expect(lessons.slice(0, 2)).toEqual(["- Newest overall", "- Source lesson 99"]);
		expect(merged).toContain("Source lesson 99");
		expect(merged).not.toContain("Source lesson 0\n");
	});

	it("does not apply a returning consolidation after its outputs move to an independent scope", async () => {
		worktree = path.join(worktree, "service");
		fs.mkdirSync(worktree);
		fs.writeFileSync(
			rollout,
			[
				{ type: "session", id: "thread-w", cwd: worktree },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		const updatedAt = Math.floor(Date.now() / 1000) - 120;
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			upsertThreads(db, [{ id: "thread-w", updatedAt, rolloutPath: rollout, cwd: worktree, sourceKind: "cli" }]);
			db.run(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, 'Worktree raw memory', 'Worktree summary', 'worktree', ?)",
				["thread-w", updatedAt, updatedAt],
			);
			memoryStorage.enqueueGlobalWatermark(db, updatedAt, path.join(main, "service"));
		} finally {
			closeMemoryDb(db);
		}
		const synthetic = path.join(main, "service");
		const memoryRoot = getMemoryRoot(agentDir, synthetic);
		fs.mkdirSync(memoryRoot, { recursive: true });
		fs.writeFileSync(path.join(memoryRoot, "MEMORY.md"), "# Original memory\n");
		fs.writeFileSync(path.join(memoryRoot, "memory_summary.md"), "Original summary\n");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			started.resolve();
			await release.promise;
			return answer({ memory_md: "# Stale memory", memory_summary: "Stale summary", skills: [] });
		});

		const startup = startIn(synthetic, { "memories.minRolloutIdleHours": 1_000_000 });
		await started.promise;
		initRepository(path.join(synthetic, ".git"));
		const rekeyed = openMemoryDb(getAgentDbPath(agentDir));
		try {
			rekeyStoredThreads(rekeyed);
		} finally {
			closeMemoryDb(rekeyed);
		}
		release.resolve();
		await startup;

		expect(fs.readFileSync(path.join(memoryRoot, "MEMORY.md"), "utf8")).toBe("# Original memory\n");
		expect(fs.readFileSync(path.join(memoryRoot, "memory_summary.md"), "utf8")).toBe("Original summary\n");
	});

	it.each([
		["not extracted yet", false],
		["extracted before the upgrade", true],
	] as const)("consolidates a thread %s into the main checkout's memory", async (_label, extracted) => {
		storeThread(extracted);
		// The main checkout has consolidated memory of its own, from a time before its rows were in the database.
		const root = getMemoryRoot(agentDir, main);
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, "MEMORY.md"), "# Old memory");
		fs.writeFileSync(path.join(root, "memory_summary.md"), "Old summary");
		const phase2 = answer({ memory_md: "# New memory", memory_summary: "New summary", skills: [] });
		const complete = vi.spyOn(ai, "completeSimple");
		if (!extracted) {
			complete.mockResolvedValueOnce(
				answer({
					rollout_summary: "Worktree summary",
					rollout_slug: "worktree",
					raw_memory: "Worktree raw memory",
				}),
			);
		}
		complete.mockResolvedValueOnce(phase2);

		await startIn();

		// Extraction (when it was due) and the consolidation of the main checkout, which has the thread's output to read.
		expect(complete).toHaveBeenCalledTimes(extracted ? 1 : 2);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		try {
			expect(db.query("SELECT id, cwd FROM threads").all()).toEqual([
				{ id: "thread-w", cwd: expectedScopeKey(main) },
			]);
			expect(listStage1OutputsForGlobal(db, 100, main).map(output => output.threadId)).toEqual(["thread-w"]);
		} finally {
			closeMemoryDb(db);
		}
		expect(fs.readdirSync(path.join(root, "rollout_summaries"))).toEqual(["thread-w-worktree.md"]);
		expect(fs.readFileSync(path.join(root, "MEMORY.md"), "utf8").trim()).toBe("# New memory");
		expect(fs.readFileSync(path.join(root, "memory_summary.md"), "utf8").trim()).toBe("New summary");
	});
});
