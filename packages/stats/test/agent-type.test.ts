import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getOverviewStats } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { classifyAgentType } from "@oh-my-pi/omp-stats/parser";
import { getUsageAttribution } from "@oh-my-pi/omp-stats/rollup";
import type { AgentType, MessageStats } from "@oh-my-pi/omp-stats/types";
import { getConfigRootDir, getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { executedStatements } from "./helpers/executed-statements";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-agent-type-");

function makeMessage(entryId: string, agentType: AgentType, [input, output, cacheRead]: number[]): MessageStats {
	return {
		sessionFile: `/tmp/${agentType}.jsonl`,
		entryId,
		folder: "/tmp/project",
		model: "claude-sonnet-4.5",
		provider: "anthropic",
		api: "anthropic-messages",
		timestamp: Date.now(),
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input,
			output,
			cacheRead,
			cacheWrite: 0,
			totalTokens: input + output + cacheRead,
			cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
		},
		agentType,
	};
}

const project = () => path.join(getSessionsDir(), "--work--pi");
const session = () => path.join(project(), "1700000000000_abc");

describe("classifyAgentType", () => {
	it.each([
		["the root transcript", ["..", "1700000000000_abc.jsonl"], "main"],
		["a subagent", ["AuthLoader.jsonl"], "subagent"],
		["the advisor", ["__advisor.jsonl"], "advisor"],
		// A subagent's own advisor still counts as advisor, however deep it nests.
		["a subagent's advisor", ["AuthLoader", "__advisor.jsonl"], "advisor"],
		// A subagent that spawned its own subagent is still a subagent.
		["a nested subagent", ["AuthLoader", "Nested.jsonl"], "subagent"],
		// Named (multi-advisor) transcripts `__advisor.<slug>.jsonl` also count as advisor.
		["a named advisor", ["__advisor.arch.jsonl"], "advisor"],
		["a subagent's named advisor", ["AuthLoader", "__advisor.security.jsonl"], "advisor"],
		// `__advisor-2.jsonl` (output-manager bump namespace) is NOT an advisor transcript.
		["an output-manager bump", ["__advisor-2.jsonl"], "subagent"],
	])("classifies %s by its location inside the session directory", (_, parts, expected) => {
		expect(classifyAgentType(path.join(session(), ...parts))).toBe(expected);
	});
});

describe("getUsageAttribution byAgentType", () => {
	it("groups token usage and requests by agent type, through the overview payload too", async () => {
		await initDb();
		insertMessageStats([
			makeMessage("m1", "main", [100, 50, 10]),
			makeMessage("m2", "main", [100, 50, 10]),
			makeMessage("s1", "subagent", [40, 20, 0]),
			makeMessage("a1", "advisor", [10, 5, 0]),
		]);

		const byType = new Map(getUsageAttribution().byAgentType.map(stat => [stat.agentType, stat]));
		expect(byType.get("main")).toMatchObject({
			totalRequests: 2,
			totalInputTokens: 200,
			totalOutputTokens: 100,
			totalCacheReadTokens: 20,
		});
		expect(byType.get("subagent")).toMatchObject({ totalRequests: 1, totalInputTokens: 40 });
		expect(byType.get("advisor")).toMatchObject({ totalRequests: 1, totalOutputTokens: 5 });
		const overview = await getOverviewStats("all");
		expect(overview.byAgentType.map(stat => stat.agentType).sort()).toEqual(["advisor", "main", "subagent"]);
	});
});

describe("agent_type migration backfill", () => {
	it("adds the column and reclassifies legacy rows by transcript path on init", async () => {
		// A pre-agent_type database: the messages schema as it existed before this feature.
		await fs.mkdir(getConfigRootDir(), { recursive: true });
		const legacy = new Database(getStatsDbPath());
		legacy.run(`
			CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT, session_file TEXT NOT NULL, entry_id TEXT NOT NULL,
				folder TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL, api TEXT NOT NULL,
				timestamp INTEGER NOT NULL, duration INTEGER, ttft INTEGER, stop_reason TEXT NOT NULL, error_message TEXT,
				input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
				cache_write_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, premium_requests REAL NOT NULL,
				cost_input REAL NOT NULL, cost_output REAL NOT NULL, cost_cache_read REAL NOT NULL,
				cost_cache_write REAL NOT NULL, cost_total REAL NOT NULL,
				UNIQUE(session_file, entry_id)
			);
		`);
		const insert = legacy.prepare(`
			INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total
			) VALUES (?, ?, '/work/pi', 'claude-sonnet-4.5', 'anthropic', 'anthropic-messages', ?, 1000, 100, 'stop',
				100, 50, 0, 0, 150, 0, 0.01, 0.02, 0, 0, 0.03)
		`);
		const files = [
			path.join(project(), "1700000000000_abc.jsonl"),
			path.join(session(), "AuthLoader.jsonl"),
			path.join(session(), "__advisor.jsonl"),
		];
		for (const [index, file] of files.entries()) insert.run(file, `e${index + 1}`, Date.now());
		legacy.close();

		await initDb();
		const byType = new Map(getUsageAttribution().byAgentType.map(stat => [stat.agentType, stat.totalRequests]));
		expect(Object.fromEntries(byType)).toEqual({ main: 1, subagent: 1, advisor: 1 });
	});

	// If this regresses, the first open after the upgrade rewrites a large store one statement per transcript.
	it("reclassifies every transcript of a large store, a batch of transcripts per statement", async () => {
		const database = await initDb();
		const insert = database.prepare(`
			INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total
			) VALUES (?, ?, '/work/pi', 'claude-sonnet-4.5', 'anthropic', 'anthropic-messages', ?, 1000, 100, 'stop',
				100, 50, 0, 0, 150, 0, 0.01, 0.02, 0, 0, 0.03)
		`);
		const subagents = Array.from({ length: 600 }, (_, index) => path.join(session(), `Agent${index}.jsonl`));
		const files = [
			path.join(project(), "1700000000000_abc.jsonl"),
			path.join(session(), "__advisor.jsonl"),
			...subagents,
		];
		for (const [index, file] of files.entries()) insert.run(file, `e${index}`, Date.now());
		insert.finalize();
		database.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('agent_type_v1', 'pending')");
		closeDb();

		const updates = await executedStatements(/\bUPDATE messages SET agent_type\b/, () => initDb());

		const counts = (await initDb())
			.query<{ agent_type: string; rows: number }, []>(
				"SELECT agent_type, COUNT(*) AS rows FROM messages GROUP BY agent_type ORDER BY agent_type",
			)
			.all();
		expect(counts).toEqual([
			{ agent_type: "advisor", rows: 1 },
			{ agent_type: "main", rows: 1 },
			{ agent_type: "subagent", rows: 600 },
		]);
		expect(updates.length).toBeGreaterThan(0);
		expect(updates.length).toBeLessThanOrEqual(files.length / 100);
	});
});
