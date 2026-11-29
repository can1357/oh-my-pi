import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import {
	closeDb,
	getFileOffset,
	getRecentRequests,
	initDb,
	insertMessageStats,
	insertToolCalls,
} from "@oh-my-pi/omp-stats/db";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-malformed-");

const ENTRY_TIME = "2026-07-12T00:00:00.000Z";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const USAGE = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: ZERO_COST };

/** An Anthropic assistant entry stamped `timestamp` on its envelope (`null` omits it). */
function assistantEntry(id: string, message: Record<string, unknown>, timestamp: string | null = ENTRY_TIME): string {
	return JSON.stringify({
		type: "message",
		id,
		...(timestamp === null ? {} : { timestamp }),
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-fable-5",
			...message,
		},
	});
}

async function writeSession(lines: string[]): Promise<string> {
	const file = path.join(getSessionsDir(), "--tmp--malformed", "session.jsonl");
	await Bun.write(file, `${lines.join("\n")}\n`);
	return file;
}

/** Parse `lines`, store every request (all must insert), and return the parse. */
async function parseAndStore(lines: string[]) {
	const result = await parseSessionFile(await writeSession(lines));
	await initDb();
	expect(insertMessageStats(result.stats)).toBe(result.stats.length);
	return result;
}

const stored = (entryId: string) => getRecentRequests(10).find(request => request.entryId === entryId);

// Regression: a persisted assistant message missing `stopReason`, usage/token fields or cost components used to
// bind NULL into stats.db's NOT NULL columns and crash the entire sync with SQLITE_CONSTRAINT_NOTNULL. The parser
// must coerce or skip malformed entries so the batch always inserts.
describe("malformed session entries", () => {
	it("coerces missing stopReasons, token counts, timestamps and partial legacy costs into insertable rows", async () => {
		const result = await parseAndStore([
			assistantEntry("no-stop", { content: [{ type: "text", text: "hi" }], usage: USAGE, timestamp: 1752000000000 }),
			assistantEntry("no-stop-error", { content: [], usage: USAGE, timestamp: 1752000001000, errorMessage: "boom" }),
			assistantEntry("no-tokens", { content: [], stopReason: "stop", usage: { cost: ZERO_COST } }),
			assistantEntry("total-only", {
				content: [],
				stopReason: "stop",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 1 } },
			}),
			assistantEntry("input-only", {
				content: [],
				model: "claude-sonnet-4-6",
				stopReason: "stop",
				usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 1 } },
			}),
		]);

		expect(result.stats.map(s => s.stopReason)).toEqual(["aborted", "error", "stop", "stop", "stop"]);
		// Missing token counts zero-fill; a missing message timestamp falls back to the entry's.
		expect(result.stats[2]).toMatchObject({ timestamp: Date.parse(ENTRY_TIME), usage: { totalTokens: 0 } });
		expect(stored("total-only")?.usage.cost).toEqual({ ...ZERO_COST, total: 1 });
		// Partial components are preserved when the total is missing.
		expect(stored("input-only")?.usage.cost).toEqual({ ...ZERO_COST, input: 1, total: 1 });
	});

	it("skips assistant entries with no usage or model attribution", async () => {
		const file = await writeSession([
			assistantEntry("a1", { content: [], stopReason: "stop" }),
			JSON.stringify({
				type: "message",
				id: "a2",
				timestamp: ENTRY_TIME,
				message: { role: "assistant", content: [], stopReason: "stop", usage: USAGE },
			}),
			assistantEntry("ok", { content: [], stopReason: "stop", usage: USAGE, timestamp: 1752000002000 }),
		]);

		expect((await parseSessionFile(file)).stats.map(s => s.entryId)).toEqual(["ok"]);
	});

	it("ignores malformed content blocks and keeps tool_calls insertable when the turn lacks a message timestamp", async () => {
		const file = await writeSession([
			assistantEntry("a1", {
				content: [
					null,
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
					{ type: "toolCall", name: "broken" }, // no id: unattributable, must be skipped
				],
				usage: USAGE,
			}),
			assistantEntry("a2", { content: [], usage: USAGE, timestamp: 1752000001000 }),
		]);

		const result = await parseSessionFile(file);
		expect(result.stats.map(s => s.entryId)).toEqual(["a1", "a2"]);
		expect(result.toolCalls.map(c => [c.toolCallId, c.timestamp])).toEqual([["call-1", Date.parse(ENTRY_TIME)]]);
		await initDb();
		expect(insertToolCalls(result.toolCalls)).toBe(1);
	});
});

// Thursday 02:00 UTC, inside DeepSeek's weekday [01:00, 04:00) peak window.
const PEAK_TIME = "2026-09-10T02:00:00.000Z";
const DEEPSEEK_PEAK = Date.parse(PEAK_TIME);
const MILLION_INPUT = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };

/** A DeepSeek entry; `message` overrides its message fields, `envelope` its envelope timestamp. */
const deepseekEntry = (id: string, message: Record<string, unknown>, envelope: string | null = PEAK_TIME) =>
	assistantEntry(
		id,
		{
			provider: "deepseek",
			model: "deepseek-v4-flash",
			api: "openai-completions",
			stopReason: "stop",
			content: [],
			...message,
		},
		envelope,
	);
/** Scheduled usage with neither a message nor an envelope timestamp. */
const NO_TIMESTAMP = deepseekEntry("no-timestamp", { usage: MILLION_INPUT }, null);

// Regression: an entry that omits `usage.cost` outright was ingested with a synthesized zero, and
// `resolveStoredCost` freezes any recorded charge on a scheduled card, so legacy DeepSeek peak usage was stored as
// exactly $0 and `backfillMissingCatalogCosts` never revisits scheduled rows to repair it. Absence must stay
// absent until the request timestamp prices it.
describe("legacy entries without a recorded price", () => {
	it("estimates the stored cost at the request timestamp instead of freezing zero", async () => {
		const result = await parseAndStore([
			deepseekEntry("unpriced", { usage: MILLION_INPUT, timestamp: DEEPSEEK_PEAK }),
			deepseekEntry("explicit-zero", { usage: { ...MILLION_INPUT, cost: ZERO_COST }, timestamp: DEEPSEEK_PEAK }),
		]);
		// The omitted counter is derived from the conversation buckets.
		expect(result.stats.map(s => s.usage.totalTokens)).toEqual([1_000_000, 1_000_000]);

		for (let pass = 0; pass < 2; pass++) {
			if (pass) {
				closeDb();
				await initDb();
			}
			// 1M uncached input tokens at the peak card's $0.30/M; a recorded zero is a real charge and stays zero.
			expect(stored("unpriced")?.usage.cost.total).toBeCloseTo(0.3, 8);
			expect(stored("explicit-zero")?.usage.cost.total).toBe(0);
			expect(getOverallStats().totalCost).toBeCloseTo(0.3, 8);
		}
		// Uncached-equivalent prompt cost 2 x $0.30 against $0.30 of recorded prompt charges.
		expect(getOverallStats().cacheSavings).toBeCloseTo(0.5, 8);
	});

	it("leaves scheduled usage unpriced when the entry has no recoverable timestamp", async () => {
		const result = await parseAndStore([NO_TIMESTAMP]);
		expect(result.stats[0].timestamp).toBe(0);
		// The parser's `0` sentinel is not a 1970 request: never bill a peak or off-peak card from it, and never let
		// the missing charge report savings.
		expect(getRecentRequests(1)[0]?.usage.cost.total).toBe(0);
		expect(getOverallStats()).toMatchObject({ totalCost: 0, cacheSavings: 0 });
	});

	it("recovers the entry timestamp when the message timestamp is the zero sentinel", async () => {
		const result = await parseAndStore([deepseekEntry("zero-sentinel", { timestamp: 0, usage: MILLION_INPUT })]);
		expect(result.stats[0].timestamp).toBe(DEEPSEEK_PEAK);
		// Recovered peak time prices at the peak card instead of unpriced.
		expect(getRecentRequests(1)[0]).toMatchObject({
			costUnpriced: false,
			usage: { cost: { total: expect.closeTo(0.3, 8) } },
		});
		expect(getOverallStats()).toMatchObject({ unpricedRequests: 0, totalCost: expect.closeTo(0.3, 8) });
	});

	// Regression: the derived total is summed with `+` over runtime values a foreign session can make any type. A
	// string bucket passed the nullish check and concatenated (`input: "10"` plus the six absent buckets became
	// "10000000", ten million tokens). `1e999` is legal JSON that parses to `Infinity`: it satisfied the
	// "well-formed" fast path and bound an infinite count into a NOT NULL column; a non-finite total did the same.
	it("counts a non-numeric or non-finite token bucket as absent", async () => {
		const entry = (id: string, usage: string) =>
			`{"type":"message","id":"${id}","timestamp":"${PEAK_TIME}","message":{"role":"assistant","content":[],"provider":"deepseek","model":"deepseek-v4-flash","api":"openai-completions","stopReason":"stop","timestamp":${DEEPSEEK_PEAK},"usage":${usage}}}`;
		const result = await parseAndStore([
			entry("string-bucket", '{"input":"10","output":0,"cacheRead":0,"cacheWrite":0}'),
			entry("infinite-bucket", '{"input":1e999,"output":0,"cacheRead":0,"cacheWrite":0}'),
			entry("infinite-total", '{"input":10,"output":5,"cacheRead":0,"cacheWrite":0,"totalTokens":1e999}'),
		]);
		// A finite provider total is authoritative; only a non-finite one is derived.
		const expected: [string, number, number][] = [
			["string-bucket", 0, 0],
			["infinite-bucket", 0, 0],
			["infinite-total", 10, 15],
		];
		expect(result.stats.map(s => [s.entryId, s.usage.input, s.usage.totalTokens])).toEqual(expected);
		expect(expected.map(([id]) => [id, stored(id)?.usage.input, stored(id)?.usage.totalTokens])).toEqual(expected);
	});

	// Regression: the marker only reaches history through a re-parse, and every earlier sentinel is already spent
	// for an existing database. Without the unpriced sentinel, a row ingested before the column existed keeps
	// `cost_unpriced = 0` forever and its unknown scheduled spend reports as free.
	it("re-parses history to mark pre-existing unpriced rows once, then leaves offsets alone", async () => {
		const file = await writeSession([NO_TIMESTAMP]);
		// Bootstrap the schema, then plant the pre-marker state directly.
		await initDb();
		closeDb();
		const sessionStats = await fs.stat(file);
		const raw = new Database(getStatsDbPath());
		raw.exec("DELETE FROM messages");
		raw.exec("DELETE FROM file_offsets");
		// A database from the previous release has never seen this key at all.
		raw.exec("DELETE FROM meta WHERE key = 'messages_cost_unpriced_v1'");
		// Every sentinel that also wipes `file_offsets` is spent, so only the unpriced marker's can trigger a re-parse.
		for (const key of [
			"user_messages_v9",
			"tool_calls_v1",
			"user_message_links_v1",
			"premium_requests_priority_v2",
			"messages_cost_reingest_v1",
		]) {
			raw.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, 'complete')").run(key);
		}
		raw.prepare(
			`INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, cost_unpriced
			) VALUES (?, 'no-timestamp', '/tmp/malformed', 'deepseek-v4-flash', 'deepseek', 'openai-completions', 0,
				'stop', 1000000, 0, 0, 0, 1000000, 0, 0, 0, 0, 0, 0, 0)`,
		).run(file);
		raw.prepare("INSERT INTO file_offsets (session_file, offset, last_modified) VALUES (?, ?, ?)").run(
			file,
			sessionStats.size,
			sessionStats.mtimeMs,
		);
		raw.close();

		// The unpriced sentinel is absent, so this sync wipes the offsets and the UPSERT rewrites the row with the
		// marker the ingest now derives.
		await syncAllSessions();
		expect(getRecentRequests(1)[0]).toMatchObject({
			entryId: "no-timestamp",
			costUnpriced: true,
			usage: { cost: { total: 0 } },
		});
		expect(getOverallStats()).toMatchObject({ unpricedRequests: 1, totalCost: 0 });

		// The sync settled the sentinel, so reopening must not wipe the offsets it just wrote: a stale enrolment
		// would re-parse every session on every start.
		const offsets = getFileOffset(file);
		expect(offsets).not.toBeNull();
		closeDb();
		const meta = new Database(getStatsDbPath());
		expect(meta.prepare("SELECT value FROM meta WHERE key = ?").get("messages_cost_unpriced_v1")).toEqual({
			value: "complete",
		});
		meta.close();
		await initDb();
		expect(getFileOffset(file)).toEqual(offsets);
	});
});
