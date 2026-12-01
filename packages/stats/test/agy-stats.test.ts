import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import {
	getDashboardStats,
	getProviderDashboardStats,
	getRequestDetails,
	getToolDashboardStats,
	syncAllSessions,
} from "@oh-my-pi/omp-stats/aggregator";
import {
	AGY_CLI_API,
	AGY_CLI_PROVIDER,
	extractAgyConversationId,
	getAgyAppDataDir,
	getAgySessionEntry,
	isDelegatedAgyPrompt,
	parseAgyTranscriptFile,
	resetAgySummaryCache,
	resolveAgyConversationMeta,
	STATS_AGY_DATA_DIR_ENV,
} from "@oh-my-pi/omp-stats/agy-parser";
import { getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { StatsLive } from "@oh-my-pi/omp-stats/live";
import type { LiveStatus } from "@oh-my-pi/omp-stats/shared-types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-agy-");

function agyDataDir(): string {
	const dir = isolation.current()?.join("agy-data");
	if (!dir) throw new Error("missing isolated temp dir");
	return dir;
}

function agyTranscriptPath(conversationId: string): string {
	return path.join(agyDataDir(), "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

async function createAgySummaryDb(
	rows: Array<{
		conversationId: string;
		workspaceUris: string;
		nestingDepth?: number;
		parentConversationId?: string;
	}>,
): Promise<string> {
	const root = agyDataDir();
	await fs.mkdir(root, { recursive: true });
	const dbPath = path.join(root, "conversation_summaries.db");
	const db = new Database(dbPath);
	try {
		db.run(`
			CREATE TABLE IF NOT EXISTS conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				workspace_uris TEXT NOT NULL DEFAULT '[]',
				nesting_depth INTEGER NOT NULL DEFAULT 0,
				parent_conversation_id TEXT NOT NULL DEFAULT ''
			)
		`);
		const insert = db.query(`
			INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, nesting_depth, parent_conversation_id)
			VALUES (?, ?, ?, ?)
		`);
		for (const row of rows) {
			insert.run(row.conversationId, row.workspaceUris, row.nestingDepth ?? 0, row.parentConversationId ?? "");
		}
	} finally {
		db.close();
	}
	return dbPath;
}

async function writeAgyTranscript(conversationId: string, entries: Array<Record<string, unknown>>): Promise<string> {
	const transcriptPath = agyTranscriptPath(conversationId);
	await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
	await Bun.write(transcriptPath, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
	return transcriptPath;
}

function nextSync(live: StatsLive): Promise<LiveStatus> {
	const before = live.status().sync.lastSyncedAt;
	const { promise, resolve } = Promise.withResolvers<LiveStatus>();
	const unsubscribe = live.subscribe(status => {
		if (status.sync.phase === "idle" && status.sync.lastSyncedAt !== before) {
			unsubscribe();
			resolve(status);
		}
	});
	return promise;
}

async function probeAgyAppDataDir(overrides: Record<string, string | undefined>): Promise<string | null> {
	const tempRoot = isolation.current()?.path();
	if (!tempRoot) throw new Error("missing isolated temp dir");
	const probePath = path.join(tempRoot, "agy-dir-probe.ts");
	const agyParserUrl = url.pathToFileURL(path.resolve(import.meta.dir, "../src/agy-parser.ts")).href;
	await Bun.write(
		probePath,
		`import { getAgyAppDataDir } from ${JSON.stringify(agyParserUrl)};\nprocess.stdout.write(JSON.stringify(getAgyAppDataDir()));\n`,
	);
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key of [
		"BUN_ENV",
		"NODE_ENV",
		"PI_TEST_RUNTIME",
		"PI_CONFIG_DIR",
		"PI_CODING_AGENT_DIR",
		"OMP_PROFILE",
		"PI_PROFILE",
		STATS_AGY_DATA_DIR_ENV,
		"AGY_APP_DATA_DIR",
	]) {
		delete env[key];
	}
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	const child = Bun.spawn([process.execPath, probePath], {
		cwd: tempRoot,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	return JSON.parse(stdout) as string | null;
}

describe("agy transcript ingestion", () => {
	it("ingests standalone agy sessions, nested agy subagents, and OMP-delegated subagents with folder and tool attribution", async () => {
		const now = new Date();
		const ts1 = new Date(now.getTime() - 60_000).toISOString();
		const ts2 = new Date(now.getTime() - 50_000).toISOString();
		const ts3 = new Date(now.getTime() - 40_000).toISOString();
		const ts4 = new Date(now.getTime() - 30_000).toISOString();

		await createAgySummaryDb([
			{ conversationId: "conv-standalone", workspaceUris: JSON.stringify(["file:///root/my-app"]) },
			{
				conversationId: "conv-nested",
				workspaceUris: JSON.stringify(["file:///root/my-app"]),
				nestingDepth: 1,
				parentConversationId: "conv-standalone",
			},
			{ conversationId: "conv-omp-delegated", workspaceUris: JSON.stringify(["file:///work/project-a"]) },
			{ conversationId: "conv-omp-spilled", workspaceUris: JSON.stringify(["file:///work/project-b"]) },
		]);

		await writeAgyTranscript("conv-standalone", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts1,
				content: "<USER_REQUEST>\nCheck the server status please\n</USER_REQUEST>",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts2,
				model: "gemini-4-neon-high",
				input_tokens: 1000,
				cache_read_tokens: 5000,
				output_tokens: 200,
				content: "Checking server status now.",
				tool_calls: [{ name: "run_command", args: { CommandLine: "uptime" } }],
			},
			{
				step_index: 2,
				source: "SYSTEM",
				type: "CHECKPOINT",
				status: "DONE",
				created_at: ts2,
				input_tokens: 9999,
				output_tokens: 999,
				content: "# Resuming from a compaction",
			},
		]);

		await writeAgyTranscript("conv-nested", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts2,
				content: "Research the codebase",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts3,
				model: "gemini-4-neon-medium",
				input_tokens: 400,
				cache_read_tokens: 100,
				output_tokens: 50,
			},
		]);

		await writeAgyTranscript("conv-omp-delegated", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts3,
				content:
					'<USER_REQUEST>\nYou are executing a delegated "task" subagent task inside a larger workflow.\n</USER_REQUEST>',
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts4,
				model: "gemini-4-neon-medium",
				input_tokens: 800,
				cache_read_tokens: 2000,
				output_tokens: 150,
				tool_calls: [
					{ name: "read_file", args: { Path: "/work/project-a/README.md" } },
					{ name: "run_command", args: { CommandLine: "bun test" } },
				],
			},
		]);

		await writeAgyTranscript("conv-omp-spilled", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts3,
				content:
					"Read the complete task instructions from /tmp/Worker.agy-prompt-0-12345.txt and execute them thoroughly.",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts4,
				model: "gemini-4-neon-low",
				input_tokens: 300,
				cache_read_tokens: 0,
				output_tokens: 60,
			},
		]);

		await syncAllSessions({ workers: 1 });

		const dashboard = await getDashboardStats("24h");
		expect(dashboard.overall.totalRequests).toBe(4);
		expect(dashboard.overall.totalInputTokens).toBe(2500);
		expect(dashboard.overall.totalOutputTokens).toBe(460);
		expect(dashboard.overall.totalCacheReadTokens).toBe(7100);
		expect(Number.isFinite(dashboard.overall.totalCost) && dashboard.overall.totalCost >= 0).toBe(true);

		const byAgentType = new Map(dashboard.byAgentType.map(a => [a.agentType, a]));
		expect(byAgentType.get("main")?.totalRequests).toBe(1);
		expect(byAgentType.get("subagent")?.totalRequests).toBe(3);

		const folders = new Map(dashboard.byFolder.map(f => [f.folder, f]));
		expect(folders.get("/root/my-app")?.totalRequests).toBe(2);
		expect(folders.get("/work/project-a")?.totalRequests).toBe(1);
		expect(folders.get("/work/project-b")?.totalRequests).toBe(1);

		const providers = await getProviderDashboardStats("24h");
		expect(providers.providers.map(p => p.provider)).toEqual([AGY_CLI_PROVIDER]);

		const tools = await getToolDashboardStats("24h");
		const toolCounts = new Map(tools.byTool.map(t => [t.tool, t.calls]));
		expect(toolCounts.get("run_command")).toBe(2);
		expect(toolCounts.get("read_file")).toBe(1);

		// Request details modal resolves the synthetic agy entry back to the PLANNER_RESPONSE payload.
		const recent = getRecentRequests(10);
		const standaloneReq = recent.find(r => r.model === "gemini-4-neon-high");
		expect(standaloneReq?.api).toBe(AGY_CLI_API);
		expect(standaloneReq?.provider).toBe(AGY_CLI_PROVIDER);
		expect(standaloneReq?.usage.input).toBe(1000);
		expect(standaloneReq?.usage.output).toBe(200);
		expect(standaloneReq?.usage.cacheRead).toBe(5000);
		expect(Number.isFinite(standaloneReq?.usage.cost.total) && (standaloneReq?.usage.cost.total ?? -1) >= 0).toBe(
			true,
		);
		const details = await getRequestDetails(standaloneReq!.id!);
		expect(details).not.toBeNull();
		expect(JSON.stringify(details?.output)).toContain("Checking server status now.");
	});

	it("tails appended agy turns incrementally without consuming partial lines and rebuilds folder when summary DB appears", async () => {
		const ts1 = new Date(Date.now() - 20_000).toISOString();
		const ts2 = new Date(Date.now() - 10_000).toISOString();
		const transcriptPath = await writeAgyTranscript("conv-inc", [
			{ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", created_at: ts1, content: "hello" },
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts1,
				model: "gemini-4-neon-high",
				input_tokens: 100,
				cache_read_tokens: 0,
				output_tokens: 25,
			},
		]);

		// Append an incomplete JSON line (no trailing newline) simulating a live write in progress.
		const secondTurn = JSON.stringify({
			step_index: 2,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: ts2,
			model: "gemini-4-neon-high",
			input_tokens: 200,
			cache_read_tokens: 50,
			output_tokens: 40,
		});
		const half = Math.floor(secondTurn.length / 2);
		await fs.appendFile(transcriptPath, secondTurn.slice(0, half));

		// First sync (before conversation_summaries.db exists) records turn 1 with fallback folder "agy".
		await syncAllSessions({ workers: 1 });
		let dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(1);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["agy"]);

		// Complete the second line AND populate conversation_summaries.db -> rebuilds folder and adds turn 2.
		await fs.appendFile(transcriptPath, `${secondTurn.slice(half)}\n`);
		await createAgySummaryDb([
			{ conversationId: "conv-inc", workspaceUris: JSON.stringify(["file:///root/resolved-project"]) },
		]);

		await syncAllSessions({ workers: 1 });
		dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(2);
		expect(dash.overall.totalInputTokens).toBe(300);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["/root/resolved-project"]);
	});

	it("watches agy brain directory in StatsLive and syncs newly written transcripts", async () => {
		await fs.mkdir(path.join(agyDataDir(), "brain"), { recursive: true });
		await createAgySummaryDb([
			{ conversationId: "conv-live", workspaceUris: JSON.stringify(["file:///root/live-proj"]) },
		]);

		const live = new StatsLive();
		try {
			const initial = nextSync(live);
			live.start();
			await initial;

			const targeted = nextSync(live);
			await writeAgyTranscript("conv-live", [
				{
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: new Date().toISOString(),
					model: "gemini-4-neon-high",
					input_tokens: 777,
					cache_read_tokens: 0,
					output_tokens: 33,
				},
			]);
			await targeted;

			await initDb();
			const recent = getRecentRequests(10);
			expect(recent.map(r => [r.provider, r.model, r.folder, r.usage.input])).toEqual([
				[AGY_CLI_PROVIDER, "gemini-4-neon-high", "/root/live-proj", 777],
			]);
		} finally {
			live.stop();
		}
	}, 20_000);

	it("isolates tests and named profiles while preserving PI_CODING_AGENT_DIR and explicit agy overrides", async () => {
		const prevStatsAgy = process.env[STATS_AGY_DATA_DIR_ENV];
		const prevAgyApp = process.env.AGY_APP_DATA_DIR;
		delete process.env[STATS_AGY_DATA_DIR_ENV];
		delete process.env.AGY_APP_DATA_DIR;
		try {
			// Inside bun test with no explicit override, host ~/.gemini/antigravity-cli must not be auto-discovered.
			expect(getAgyAppDataDir()).toBeNull();

			// Syncing an isolated profile with one OMP fixture must count only that fixture.
			const nowIso = new Date().toISOString();
			const fixturePath = path.join(getSessionsDir(), "--tmp--", "isolated-smoke.jsonl");
			await fs.mkdir(path.dirname(fixturePath), { recursive: true });
			await Bun.write(
				fixturePath,
				`${JSON.stringify({ type: "session", version: 3, id: "iso-1", timestamp: nowIso, cwd: "/tmp" })}\n${JSON.stringify(
					{
						type: "model_usage",
						id: "iso-m1",
						parentId: null,
						timestamp: nowIso,
						purpose: "title",
						api: "openai-responses",
						provider: "openai",
						model: "gpt-5",
						stopReason: "stop",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				)}\n`,
			);
			await syncAllSessions({ workers: 1 });
			const dash = await getDashboardStats("24h");
			expect(dash.overall.totalRequests).toBe(1);

			// Non-test runtime resolution via canonical pi-utils profile/config helpers:
			const expectedDefault = path.join(os.homedir(), ".gemini", "antigravity-cli");
			const customAgent = path.join(isolation.current()!.path(), "custom-agent");
			const explicitAgy = path.join(isolation.current()!.path(), "explicit-agy");

			expect(await probeAgyAppDataDir({})).toBe(expectedDefault);
			expect(await probeAgyAppDataDir({ PI_CODING_AGENT_DIR: customAgent })).toBe(expectedDefault);
			expect(await probeAgyAppDataDir({ OMP_PROFILE: "work" })).toBeNull();
			expect(await probeAgyAppDataDir({ OMP_PROFILE: "work", [STATS_AGY_DATA_DIR_ENV]: explicitAgy })).toBe(
				path.resolve(explicitAgy),
			);
			expect(await probeAgyAppDataDir({ PI_CONFIG_DIR: ".omp-isolated-test" })).toBeNull();
			expect(await probeAgyAppDataDir({ [STATS_AGY_DATA_DIR_ENV]: "" })).toBeNull();
		} finally {
			if (prevStatsAgy === undefined) delete process.env[STATS_AGY_DATA_DIR_ENV];
			else process.env[STATS_AGY_DATA_DIR_ENV] = prevStatsAgy;
			if (prevAgyApp === undefined) delete process.env.AGY_APP_DATA_DIR;
			else process.env.AGY_APP_DATA_DIR = prevAgyApp;
		}
	});

	it("repairs folder and subagent attribution on unchanged completed transcripts after summary-only updates", async () => {
		const ts = new Date(Date.now() - 10_000).toISOString();
		await writeAgyTranscript("conv-summary-only", [
			{ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", created_at: ts, content: "Inspect logs" },
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts,
				model: "gemini-4-neon-high",
				input_tokens: 200,
				cache_read_tokens: 50,
				output_tokens: 20,
			},
		]);

		// Initial sync before summary row exists records fallback folder "agy" and agentType "main".
		await syncAllSessions({ workers: 1 });
		let dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(1);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["agy"]);
		expect(dash.byAgentType.find(a => a.agentType === "main")?.totalRequests).toBe(1);
		expect(dash.byAgentType.find(a => a.agentType === "subagent")?.totalRequests ?? 0).toBe(0);

		// Add summary metadata without touching the completed transcript file at all.
		await createAgySummaryDb([
			{
				conversationId: "conv-summary-only",
				workspaceUris: JSON.stringify(["file:///correct"]),
				nestingDepth: 1,
				parentConversationId: "conv-parent",
			},
		]);

		await syncAllSessions({ workers: 1 });
		dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(1);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["/correct"]);
		expect(dash.byAgentType.find(a => a.agentType === "subagent")?.totalRequests).toBe(1);
		expect(dash.byAgentType.find(a => a.agentType === "main")?.totalRequests ?? 0).toBe(0);
	});

	it("coalesces locked summary DB lookups with a short timeout and negative backoff cache without stalling inline sync", async () => {
		const summaryDbPath = await createAgySummaryDb([
			{ conversationId: "conv-lock-1", workspaceUris: JSON.stringify(["file:///root/unlocked-proj"]) },
		]);
		resetAgySummaryCache();

		const locker = new Database(summaryDbPath);
		locker.run("BEGIN EXCLUSIVE");
		locker.run(
			"INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, nesting_depth, parent_conversation_id) VALUES ('conv-lock-hold', '[]', 0, '')",
		);
		try {
			const started = performance.now();
			const concurrent = await Promise.all([
				resolveAgyConversationMeta("conv-lock-1"),
				resolveAgyConversationMeta("conv-lock-2"),
				resolveAgyConversationMeta("conv-lock-3"),
			]);
			const followUp = await resolveAgyConversationMeta("conv-lock-4");
			const elapsedMs = performance.now() - started;

			for (const meta of [...concurrent, followUp]) {
				expect(meta).toEqual({ folder: "agy", isNestedSubagent: false });
			}
			// Must coalesce to a single short busy wait + negative cache backoff rather than 1s per lookup.
			expect(elapsedMs).toBeLessThan(500);
		} finally {
			locker.run("ROLLBACK");
			locker.close();
		}

		// Once unlocked and cache reset, real metadata loads normally.
		resetAgySummaryCache();
		const recovered = await resolveAgyConversationMeta("conv-lock-1");
		expect(recovered).toEqual({ folder: "/root/unlocked-proj", isNestedSubagent: false });
	});

	it("skips ACTIVE PLANNER_RESPONSE snapshots during request detail lookup and returns the ingested DONE record", async () => {
		const ts1 = new Date(Date.now() - 10_000).toISOString();
		const ts2 = new Date(Date.now() - 9_000).toISOString();
		await writeAgyTranscript("conv-active-done", [
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "ACTIVE",
				created_at: ts1,
				model: "gemini-4-neon-high",
				content: "partial",
				input_tokens: 0,
				output_tokens: 0,
				cache_read_tokens: 0,
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts2,
				model: "gemini-4-neon-high",
				content: "final completed answer",
				input_tokens: 17,
				output_tokens: 9,
				cache_read_tokens: 4,
			},
		]);

		await syncAllSessions({ workers: 1 });
		const recent = getRecentRequests(10);
		const req = recent.find(r => r.entryId === "agy:conv-active-done:step:1");
		expect(req).toBeDefined();
		expect(req?.usage.input).toBe(17);

		const details = await getRequestDetails(req!.id!);
		expect(details).not.toBeNull();
		const output = details?.output as { content?: Array<{ type: string; text?: string }>; usage?: { input: number } };
		expect(output.content?.map(c => c.text).join("")).toBe("final completed answer");
		expect(output.usage?.input).toBe(17);
	});

	it("preserves parser, lookup, and cost invariants across 300 seeded randomized malformed/boundary transcripts", async () => {
		// Deterministic Mulberry32 PRNG for reproducible property/fuzz coverage.
		let seed = 0x5a7ea971;
		const nextRand = (): number => {
			seed = (seed + 0x6d2b79f5) >>> 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const randInt = (min: number, max: number): number => min + Math.floor(nextRand() * (max - min + 1));
		const pick = <T>(items: readonly T[]): T => items[randInt(0, items.length - 1)]!;

		const models = [
			"gemini-4-neon-high",
			"gemini-4-neon-medium",
			"gemini-4-neon-low",
			"claude-opus-5-5-medium",
			"unknown-future-model-xhigh",
			"  gemini-4-neon-high  ",
			"",
			"   ",
			null,
			42,
		] as const;
		const statuses = ["DONE", "ERROR", "ACTIVE", "PENDING", "", null, 123] as const;
		const tokenValues = [0, 1, 17, 1_000, 1_000_000, 12.7, -1, -999, null, undefined, "100", {}, []] as const;
		const toolNames = [
			"read_file",
			"run_command",
			"mcp:tool.v1-beta",
			'bash command="ls -la"',
			"   ",
			"!!!invalid!!!",
			"",
			null,
			99,
		] as const;
		const timestamps = [
			new Date(Date.now() - 60_000).toISOString(),
			"2026-11-28T12:00:00.000Z",
			"not-a-timestamp",
			"",
			null,
			1234567890,
		] as const;
		const userContents = [
			"<USER_REQUEST>\nFix the failing unit test\n</USER_REQUEST>",
			'You are executing a delegated "task" subagent task.',
			"Read the complete task instructions from /tmp/work.agy-prompt-1-99.txt",
			"<CONTEXT_SUMMARY>compacted</CONTEXT_SUMMARY>",
			"<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>",
			"# Resuming from a compaction",
			"",
			"   ",
			null,
			42,
		] as const;

		// Invalid or traversal transcript paths must never resolve to a conversation ID.
		const brainDir = path.join(agyDataDir(), "brain");
		const badPaths = [
			path.join(brainDir, ".system_generated", "logs", "transcript.jsonl"),
			path.join(brainDir, "..", "escape", ".system_generated", "logs", "transcript.jsonl"),
			path.join(brainDir, "a", "b", ".system_generated", "logs", "transcript.jsonl"),
			path.join(brainDir, "conv-1", ".system_generated", "logs", "other.jsonl"),
			path.join(agyDataDir(), "other", "conv-1", ".system_generated", "logs", "transcript.jsonl"),
		];
		for (const bad of badPaths) {
			expect(extractAgyConversationId(bad)).toBeNull();
		}

		// Plant decoy entries inside brain/ so directory scanning ignores non-transcripts cleanly.
		await fs.mkdir(path.join(brainDir, ".hidden-dir", ".system_generated", "logs"), { recursive: true });
		await Bun.write(path.join(brainDir, ".hidden-dir", ".system_generated", "logs", "transcript.jsonl"), "{}\n");
		await Bun.write(path.join(brainDir, "stray-file.txt"), "not a dir");
		await fs.mkdir(path.join(brainDir, "empty-conv"), { recursive: true });

		await initDb();
		const startedAt = performance.now();
		const ITERATIONS = 300;
		const validToolNameRe = /^[\w.:-]+$/;

		for (let iter = 0; iter < ITERATIONS; iter++) {
			const cid = `fuzz-conv-${iter}`;
			const transcriptPath = agyTranscriptPath(cid);
			expect(extractAgyConversationId(transcriptPath)).toBe(cid);

			// Periodically mutate conversation_summaries.db with valid or malformed rows.
			if (iter % 15 === 0) {
				const uriChoices = [
					JSON.stringify([`file:///work/fuzz-${iter}`]),
					JSON.stringify(["/work/abs-path"]),
					"not-valid-json",
					JSON.stringify([123, "", "file://%ZZbad", "/work/fallback-path/"]),
					JSON.stringify({ not: "an array" }),
					"[]",
				];
				await createAgySummaryDb([
					{
						conversationId: cid,
						workspaceUris: pick(uriChoices),
						nestingDepth: iter % 30 === 0 ? 1 : 0,
						parentConversationId: iter % 45 === 0 ? "parent-conv" : "",
					},
				]);
				resetAgySummaryCache();
			}

			const lineCount = randInt(0, 12);
			const lines: string[] = [];
			for (let lineIdx = 0; lineIdx < lineCount; lineIdx++) {
				const kind = randInt(0, 5);
				if (kind === 0) {
					// Malformed / non-object JSONL lines
					const junk = pick([
						"{truncated",
						"[1,2,3]",
						'"bare string"',
						"42",
						"null",
						"",
						"   ",
						'{"type": "PLANNER_RESPONSE", "step_index":',
					]);
					lines.push(junk);
				} else if (kind === 1) {
					const content = pick(userContents);
					if (typeof content === "string") {
						expect(typeof isDelegatedAgyPrompt(content)).toBe("boolean");
					}
					lines.push(
						JSON.stringify({
							type: "USER_INPUT",
							step_index: pick([lineIdx, 0, -1, "bad", null]),
							created_at: pick(timestamps),
							content,
						}),
					);
				} else if (kind === 2 || kind === 3 || kind === 4) {
					const toolCallCount = randInt(0, 3);
					const toolCalls =
						randInt(0, 4) === 0
							? "not-an-array"
							: Array.from({ length: toolCallCount }, () =>
									randInt(0, 4) === 0
										? null
										: {
												name: pick(toolNames),
												args: pick([{ a: 1 }, null, "str", [1, 2], undefined]),
											},
								);
					lines.push(
						JSON.stringify({
							type: "PLANNER_RESPONSE",
							step_index: pick([lineIdx, 1, 2, 0, -5, "NaN", null]),
							status: pick(statuses),
							created_at: pick(timestamps),
							model: pick(models),
							input_tokens: pick(tokenValues),
							output_tokens: pick(tokenValues),
							cache_read_tokens: pick(tokenValues),
							content: pick(["answer", "", null, 123]),
							thinking: pick(["thought", "", null]),
							error: pick(["rate limit", null, 404]),
							tool_calls: toolCalls,
						}),
					);
				} else {
					lines.push(
						JSON.stringify({
							type: pick(["CHECKPOINT", "TOOL_RESULT", "UNKNOWN_STEP", null]),
							step_index: lineIdx,
							created_at: pick(timestamps),
							input_tokens: 9999,
						}),
					);
				}
			}

			const sep = iter % 3 === 0 ? "\r\n" : "\n";
			const hasTrailingPartial = iter % 4 === 0;
			const body =
				lines.join(sep) +
				(lines.length > 0 ? sep : "") +
				(hasTrailingPartial ? '{"type":"PLANNER_RESPONSE","step_index":999,"status":"DONE"' : "");

			await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
			await Bun.write(transcriptPath, body);
			const fileBytes = Buffer.byteLength(body, "utf8");

			const parsed = await parseAgyTranscriptFile(transcriptPath);
			expect(parsed.newOffset).toBeGreaterThanOrEqual(0);
			expect(parsed.newOffset).toBeLessThanOrEqual(fileBytes);
			if (hasTrailingPartial) {
				const lastNl = Buffer.from(body, "utf8").lastIndexOf(0x0a);
				expect(parsed.newOffset).toBeLessThanOrEqual(lastNl === -1 ? 0 : lastNl + 1);
			}

			const seenEntryIds = new Set<string>();
			for (const row of parsed.stats) {
				expect(row.provider).toBe(AGY_CLI_PROVIDER);
				expect(row.api).toBe(AGY_CLI_API);
				expect(row.model.trim().length).toBeGreaterThan(0);
				expect(seenEntryIds.has(row.entryId)).toBe(false);
				seenEntryIds.add(row.entryId);
				expect(Number.isInteger(row.usage.input) && row.usage.input >= 0).toBe(true);
				expect(Number.isInteger(row.usage.output) && row.usage.output >= 0).toBe(true);
				expect(Number.isInteger(row.usage.cacheRead) && row.usage.cacheRead >= 0).toBe(true);
				expect(row.usage.cacheWrite).toBe(0);
				expect(row.usage.totalTokens).toBe(row.usage.input + row.usage.output + row.usage.cacheRead);
				expect(Number.isFinite(row.timestamp)).toBe(true);
				expect(row.agentType === "main" || row.agentType === "subagent").toBe(true);
			}
			for (const tc of parsed.toolCalls) {
				expect(validToolNameRe.test(tc.toolName)).toBe(true);
				expect(Number.isFinite(tc.argsChars) && tc.argsChars >= 0).toBe(true);
				expect(tc.callsInTurn).toBeGreaterThanOrEqual(1);
			}
			for (const u of parsed.userStats) {
				expect(Number.isFinite(u.chars) && u.chars >= 0).toBe(true);
				expect(Number.isFinite(u.words) && u.words >= 0).toBe(true);
			}

			// Exercise lookup and DB cost resolution invariants on emitted rows.
			if (parsed.stats.length > 0) {
				const first = parsed.stats[0]!;
				const detail = await getAgySessionEntry(transcriptPath, first.entryId);
				expect(detail).not.toBeNull();
				expect(detail?.type).toBe("message");
				insertMessageStats(parsed.stats);
			}

			// Exercise out-of-range offset reset and incremental tailing from saved cursor.
			if (iter % 10 === 0) {
				const overshot = await parseAgyTranscriptFile(transcriptPath, fileBytes + 128, parsed.parserState);
				expect(overshot.reset).toBe(true);
				expect(overshot.stats.length).toBe(parsed.stats.length);
			}
		}

		// Verify every persisted row has finite non-negative costs.
		for (const row of getRecentRequests(500)) {
			expect(Number.isFinite(row.usage.cost.input) && row.usage.cost.input >= 0).toBe(true);
			expect(Number.isFinite(row.usage.cost.output) && row.usage.cost.output >= 0).toBe(true);
			expect(Number.isFinite(row.usage.cost.cacheRead) && row.usage.cost.cacheRead >= 0).toBe(true);
			expect(Number.isFinite(row.usage.cost.cacheWrite) && row.usage.cost.cacheWrite >= 0).toBe(true);
			expect(Number.isFinite(row.usage.cost.total) && row.usage.cost.total >= 0).toBe(true);
		}

		const elapsedMs = performance.now() - startedAt;
		expect(elapsedMs).toBeLessThan(15_000);
	}, 20_000);
});
