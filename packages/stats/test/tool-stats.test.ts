import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getToolDashboardStats, syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getFrustrationByModel, getRecentRequests, initDb, setFileOffset } from "@oh-my-pi/omp-stats/db";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getToolStats, getToolStatsByModel } from "@oh-my-pi/omp-stats/rollup";
import type { ToolUsageStats } from "@oh-my-pi/omp-stats/types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-tool-stats-");

const MODEL = "gpt-5.4";
const PROVIDER = "openai";
const TS1 = "2026-06-24T10:00:00.000Z";
const TS2 = "2026-06-24T10:05:00.000Z";

const GREP_ARGS_1 = { pattern: "x" };
const READ_ARGS = { path: "/tmp/f" };
const GREP_ARGS_2 = { pattern: "yz" };
const GREP_RESULT_1 = "grep hit: src/index.ts:42";
const READ_ERROR_RESULT = "read failed: ENOENT";
const GREP_RESULT_2 = "ok";
const SKIPPED = "Skipped due to queued user message.";

/** An assistant turn issuing `calls` (`[id, name, args]`), billed `[totalTokens, outputTokens, cost]`. */
function turn(
	id: string,
	timestamp: string,
	calls: [string, string, Record<string, unknown>][],
	[totalTokens, output, total]: [number, number, number] = [40, 8, 0.004],
	parentId: string | null = null,
) {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "ok" },
				...calls.map(([callId, name, args]) => ({ type: "toolCall", id: callId, name, arguments: args })),
			],
			api: "openai-responses",
			provider: PROVIDER,
			model: MODEL,
			usage: {
				input: 10,
				output,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
			},
			stopReason: "toolUse",
			timestamp: Date.parse(timestamp),
			duration: 10,
			ttft: 5,
		},
	};
}

function result(
	id: string,
	parentId: string,
	timestamp: string,
	toolCallId: string,
	toolName: string,
	text: string,
	isError = false,
	details?: unknown,
) {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }],
			isError,
			details,
			timestamp: Date.parse(timestamp),
		},
	};
}

const userEntry = (id: string, timestamp: string, content: string) => ({
	type: "message",
	id,
	timestamp,
	message: { role: "user", content },
});

async function writeSessionFile(fileName: string, id: string, entries: unknown[], parentSession?: string) {
	const sessionFile = path.join(getSessionsDir(), "--tmp--tool-stats", fileName);
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp: new Date().toISOString(),
		cwd: "/tmp/project",
		parentSession,
	};
	await Bun.write(sessionFile, `${[header, ...entries].map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return sessionFile;
}

/** Turn 1 calls grep+read in one request (grep succeeds, read errors); turn 2 calls grep alone and succeeds. */
const STANDARD = [
	turn(
		"asst-1",
		TS1,
		[
			["call-1", "grep", GREP_ARGS_1],
			["call-2", "read", READ_ARGS],
		],
		[100, 20, 0.01],
	),
	result("tr-1", "asst-1", TS1, "call-1", "grep", GREP_RESULT_1),
	result("tr-2", "asst-1", TS1, "call-2", "read", READ_ERROR_RESULT, true),
	turn("asst-2", TS2, [["call-3", "grep", GREP_ARGS_2]], [40, 8, 0.004], "tr-2"),
	result("tr-3", "asst-2", TS2, "call-3", "grep", GREP_RESULT_2),
];

function toolRow(rows: ToolUsageStats[], tool: string): ToolUsageStats {
	const row = rows.find(r => r.tool === tool);
	if (!row) throw new Error(`missing aggregate row for tool "${tool}"`);
	return row;
}

/** Turn 1's request splits across its two calls; turn 2 is grep's alone: 100/2 + 40 = 90 tokens, and so on. */
function expectStandardAggregates(stats: ToolUsageStats[]): void {
	expect(stats).toHaveLength(2);
	expect(toolRow(stats, "grep")).toMatchObject({
		calls: 2,
		errors: 0,
		resultChars: GREP_RESULT_1.length + GREP_RESULT_2.length,
		argsChars: JSON.stringify(GREP_ARGS_1).length + JSON.stringify(GREP_ARGS_2).length,
		totalTokensShare: expect.closeTo(90, 6),
		outputTokensShare: expect.closeTo(18, 6),
		costShare: expect.closeTo(0.009, 8),
		lastUsed: Date.parse(TS2),
	});
	expect(toolRow(stats, "read")).toMatchObject({
		calls: 1,
		errors: 1,
		resultChars: READ_ERROR_RESULT.length,
		argsChars: JSON.stringify(READ_ARGS).length,
		totalTokensShare: expect.closeTo(50, 6),
		outputTokensShare: expect.closeTo(10, 6),
		costShare: expect.closeTo(0.005, 8),
		lastUsed: Date.parse(TS1),
	});
}

/** Push the file's mtime past the stored one, so an incremental sync re-reads it regardless of fs granularity. */
async function bumpMtime(file: string): Promise<void> {
	const bumped = new Date(Date.now() + 1_000);
	await fs.utimes(file, bumped, bumped);
}

describe("tool usage stats pipeline", () => {
	it("ingests tool calls and results end-to-end and splits turn usage across calls", async () => {
		await writeSessionFile("session.jsonl", "sess0001", STANDARD);
		await syncAllSessions({ workers: 1 });

		const stats = getToolStats();
		expectStandardAggregates(stats);

		// Per-model breakdown carries the fixture model/provider with the same split.
		const byModel = getToolStatsByModel();
		expect(byModel.map(row => [row.tool, row.model, row.provider, row.calls, row.totalTokensShare]).sort()).toEqual([
			["grep", MODEL, PROVIDER, 2, expect.closeTo(90, 6)],
			["read", MODEL, PROVIDER, 1, expect.closeTo(50, 6)],
		]);

		// Dashboard payload reuses the same aggregates and buckets the calls.
		const dashboard = await getToolDashboardStats("all");
		expect(dashboard.byTool).toEqual(stats);
		const totals: Record<string, [number, number]> = {};
		for (const point of dashboard.series) {
			const [calls, errors] = totals[point.tool] ?? [0, 0];
			totals[point.tool] = [calls + point.calls, errors + point.errors];
		}
		expect(totals).toEqual({ grep: [2, 0], read: [1, 1] });
	});

	it.each([
		{ name: "a skipped call that never executed", details: { __synthetic: true, executed: false }, expected: false },
		{ name: "a synthetic result marked executed", details: { __synthetic: true, executed: true }, expected: true },
		{ name: "executed: false without the synthetic marker", details: { executed: false }, expected: true },
		{
			name: "an interrupted call that had started",
			details: { __interrupted: true, source: "interrupt_skipped", execution: "started" },
			expected: true,
		},
	])("counts $name as error=$expected", async ({ details, expected }) => {
		const sessionFile = await writeSessionFile("session.jsonl", "synthetic", [
			turn("asst-1", TS1, [["call-1", "wait", {}]]),
			result("tr-1", "asst-1", TS1, "call-1", "wait", SKIPPED, true, details),
		]);

		const parsed = await parseSessionFile(sessionFile);
		expect(parsed.toolCalls.map(call => call.isError)).toEqual([expected]);
	});

	it("excludes skipped non-executions from error totals without dropping calls or real errors", async () => {
		await writeSessionFile("session.jsonl", "skipped", [
			...STANDARD,
			turn("asst-skipped", TS2, [["call-skipped", "wait", {}]]),
			result("tr-skipped", "asst-skipped", TS2, "call-skipped", "wait", SKIPPED, true, {
				__synthetic: true,
				source: "interrupt_skipped",
				executed: false,
			}),
		]);
		const expectCounts = () => {
			const stats = getToolStats();
			expect([toolRow(stats, "wait").calls, toolRow(stats, "wait").errors, toolRow(stats, "read").errors]).toEqual([
				1, 0, 1,
			]);
		};
		await syncAllSessions({ workers: 1 });
		expectCounts();

		// Model a database last synced before non-executions were classified separately.
		const database = await initDb();
		database.run("UPDATE tool_calls SET is_error = 1 WHERE tool_call_id = 'call-skipped'");
		database.run("INSERT OR REPLACE INTO meta VALUES ('tool_calls_v2', 'complete')");
		database.run("DELETE FROM meta WHERE key = 'tool_calls_v3'");
		closeDb();
		await syncAllSessions({ workers: 1 });
		expectCounts();
	});

	it("links a result that lands in a later sync pass without duplicating the call", async () => {
		const sessionFile = await writeSessionFile("session.jsonl", "sess0002", [
			turn("asst-1", TS1, [["call-1", "grep", GREP_ARGS_1]]),
		]);
		await syncAllSessions({ workers: 1 });
		// First pass: the call is recorded but no result has arrived yet.
		expect(getToolStats()).toMatchObject([{ tool: "grep", calls: 1, resultChars: 0, errors: 0 }]);

		// The toolResult is appended after the first pass consumed the file.
		const lateResultText = "late failure output";
		const late = result("tr-1", "asst-1", TS2, "call-1", "grep", lateResultText, true);
		await fs.appendFile(sessionFile, `${JSON.stringify(late)}\n`);
		await bumpMtime(sessionFile);
		await syncAllSessions({ workers: 1 });

		expect(getToolStats()).toMatchObject([{ tool: "grep", calls: 1, resultChars: lateResultText.length, errors: 1 }]);
	});

	it("does not double-count tool calls copied into a forked session file", async () => {
		const parentFile = await writeSessionFile("01_parent.jsonl", "parent00", STANDARD);
		// `createBranchedSession` deep-copies the parent's entries (same entry ids, timestamps, and tool call ids).
		await writeSessionFile("02_fork.jsonl", "fork0000", STANDARD, parentFile);
		await syncAllSessions({ workers: 1 });

		expectStandardAggregates(getToolStats());
	});

	it("keeps tool aggregates stable across repeated syncs of unchanged data", async () => {
		const sessionFile = await writeSessionFile("session.jsonl", "sess0003", STANDARD);
		await syncAllSessions({ workers: 1 });
		const first = getToolStats();
		expectStandardAggregates(first);

		// Plain re-sync: the offset table short-circuits the unchanged file.
		await syncAllSessions({ workers: 1 });
		expect(getToolStats()).toEqual(first);
		// Bumped mtime with identical content: re-examined from its stored offset, nothing re-ingested.
		await bumpMtime(sessionFile);
		await syncAllSessions({ workers: 1 });
		expect(getToolStats()).toEqual(first);
	});

	it("repairs missing and stale rows during full replay without invalidating retained request IDs", async () => {
		const file = await writeSessionFile("session.jsonl", "replay", [
			userEntry("user-1", TS1, "Please inspect the file."),
			...STANDARD,
			turn("reply", TS2, [], [10, 2, 0.001], "user-1"),
		]);
		await syncAllSessions({ workers: 1 });
		const before = getToolStats();
		const retainedIds = () =>
			getRecentRequests()
				.filter(row => row.entryId !== "asst-1")
				.map(row => ({ entryId: row.entryId, id: row.id }));
		const retained = retainedIds();
		// Model an interrupted older replay that advanced its cursor but left removed records behind.
		const content = await Bun.file(file).text();
		const stale = [
			userEntry("stale-user", TS2, "Obsolete request."),
			turn("stale-reply", TS2, [["stale-call", "read", READ_ARGS]], [10, 2, 0.001], "stale-user"),
		];
		await fs.appendFile(file, `${stale.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		await syncAllSessions({ workers: 1 });
		await fs.writeFile(file, content);
		const parsed = await parseSessionFile(file);
		if (!parsed.parserState) throw new Error("fixture transcript disappeared");
		setFileOffset(file, parsed.newOffset, parsed.parserState.mtimeMs, parsed.parserState);

		const database = await initDb();
		database.run("DELETE FROM messages WHERE entry_id = 'asst-1'");
		database.run("DELETE FROM tool_calls WHERE tool_call_id = 'call-1'");
		database.run("UPDATE tool_calls SET result_chars = NULL, is_error = NULL WHERE tool_call_id = 'call-2'");
		database.run("UPDATE user_messages SET model = NULL, provider = NULL");
		database.run("INSERT OR REPLACE INTO meta VALUES ('session_reconciliation', 'pending')");
		await syncAllSessions({ workers: 1 });

		expect(retainedIds()).toEqual(retained);
		expect(getToolStats()).toEqual(before);
		expect(getFrustrationByModel().map(row => [row.model, row.provider, row.messages])).toEqual([
			[MODEL, PROVIDER, 1],
		]);
	});

	it("collapses provider-polluted tool names and skips nameless calls", async () => {
		// Real-world shapes when a gateway hands the model's whole invocation text back as the function name (see
		// sanitizeToolName): inlined `key=value` args, parenthesized args, a shell command in the name slot with a
		// stray in-band closer, and whitespace-only noise that carries no tool identity at all.
		const curl = "curl --resolve oracle.example:443:127.0.0.1 -k https://oracle.example --max-time 5</arg-value>";
		await writeSessionFile("session.jsonl", "sess0004", [
			turn(
				"asst-1",
				TS1,
				[
					["call-1", 'bash command="ls -la /repo" i="List repo"', {}],
					["call-2", 'bash(i="Probe repo", timeout=30)</arg-value>', {}],
					["call-3", curl, { i: "Comparing cert routes" }],
					["call-4", 'grep -rn "token" --include=*.go . | head -10', {}],
					["call-5", "  \u0000\t  ", {}],
				],
				[100, 20, 0.01],
			),
			result("tr-1", "asst-1", TS1, "call-3", curl, "000", true),
		]);
		await syncAllSessions({ workers: 1 });

		const stats = getToolStats();
		// Surviving rows collapse onto their leading identifier token; the nameless call is dropped entirely.
		expect(stats.map(row => row.tool).sort()).toEqual(["bash", "curl", "grep"]);
		expect(toolRow(stats, "bash").calls).toBe(2);
		expect(toolRow(stats, "curl")).toMatchObject({ calls: 1, errors: 1 });
		// The dashboard's per-model rows, the source of the tool filter dropdown, see the same collapsed names.
		expect(
			getToolStatsByModel()
				.map(row => row.tool)
				.sort(),
		).toEqual(["bash", "curl", "grep"]);
	});
});
