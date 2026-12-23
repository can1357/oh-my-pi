import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import { closeDb, getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import {
	getCostTimeSeries,
	getOverallStats,
	getSessionRollups,
	getStatsByModel,
	getStatsByProvider,
} from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { getStatsDbPath, VERSION } from "@oh-my-pi/pi-utils";
import { executedStatements } from "./helpers/executed-statements";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-db-");

const codexModel = getBundledModels("openai")
	.sort((a, b) => a.id.localeCompare(b.id))
	.find(
		model =>
			model.id.startsWith("gpt-") &&
			model.cost.input > 0 &&
			model.cost.output > 0 &&
			getBundledModel("openai-codex", model.id) !== undefined,
	);
if (!codexModel) throw new Error("Expected a shared, priced OpenAI/Codex GPT model");
const freeModel = getBundledModels("ollama-cloud").find(
	({ cost }) => cost.input === 0 && cost.output === 0 && cost.cacheRead === 0 && cost.cacheWrite === 0,
);
if (!freeModel) throw new Error("Expected a bundled zero-cost model");

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const CODEX = { model: codexModel.id, provider: "openai-codex", api: "openai-codex-responses" };
const SUPERGROK = { model: "grok-4.6", provider: "xai-oauth", api: "openai-responses" };
const DEEPSEEK = { model: "deepseek-v4-flash", provider: "deepseek", api: "openai-completions" };
const MILLION_INPUT = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 };

/** A Codex request of 1000 input, 500 output, 200 cache-read tokens recorded at $0, with `fields`/`usage` overrides. */
function row(entryId: string, fields: Partial<MessageStats> = {}, usage: Partial<MessageStats["usage"]> = {}) {
	return {
		sessionFile: "/tmp/session.jsonl",
		entryId,
		folder: "/tmp/project",
		...CODEX,
		timestamp: Date.now(),
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		agentType: "main",
		...fields,
		usage: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 0, totalTokens: 1700, cost: ZERO, ...usage },
	} satisfies MessageStats;
}

/** `row` without any recorded cost, as old session payloads may genuinely omit it (zero is not absence). */
function costless(entryId: string, fields: Partial<MessageStats>, usage: Partial<MessageStats["usage"]>) {
	const stats: MessageStats = row(entryId, fields, usage);
	Reflect.deleteProperty(stats.usage, "cost");
	return stats;
}

/** A 1000-token Anthropic prompt split into uncached input, cache reads and cache writes. */
const cacheRow = (entryId: string, cacheRead: number, cacheWrite: number) =>
	row(
		entryId,
		{ model: "claude-sonnet-4-6", provider: "anthropic", api: "anthropic-messages" },
		{ input: 1000 - cacheRead - cacheWrite, output: 0, cacheRead, cacheWrite, totalTokens: 1000 },
	);

/** The Codex row's token buckets priced at `cost`'s per-million rates. */
function expectedCost(cost: { input: number; output: number; cacheRead: number }) {
	const input = cost.input * 1e-3;
	const output = cost.output * 5e-4;
	const cacheRead = cost.cacheRead * 2e-4;
	return { input, output, cacheRead, total: input + output + cacheRead };
}
const codexCost = expectedCost(codexModel.cost);
const grokCost = expectedCost(getBundledModel("xai", "grok-4.6").cost);

const costOf = (entryId: string) => getRecentRequests(10).find(request => request.entryId === entryId);

/** Insert Codex-shaped rows stored at $0 straight into the database file, as an older build left them. */
async function seedZeroCostRows(
	rows: { entryId: string; model: string; provider: string; api: string; totalTokens?: number }[],
	prepare?: (database: Database) => void,
): Promise<void> {
	await initDb();
	closeDb();
	const database = new Database(getStatsDbPath());
	const insert = database.prepare(`
		INSERT INTO messages (
			session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
			input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
			cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total
		) VALUES ('/tmp/session.jsonl', ?, '/tmp/project', ?, ?, ?, ?, 1000, 100, 'stop', 1000, 500, 200, 0, ?, 0, 0, 0, 0, 0, 0)
	`);
	for (const r of rows) insert.run(r.entryId, r.model, r.provider, r.api, Date.now(), r.totalTokens ?? 1700);
	prepare?.(database);
	database.close();
	await initDb();
}

describe("stats subscription cost correction", () => {
	it.each([
		["OpenAI Codex", CODEX, codexCost],
		["SuperGrok (xAI API-equivalent)", SUPERGROK, grokCost],
	])("stores catalog-derived cost when %s session usage has zero cost", async (_, fields, expected) => {
		await initDb();
		insertMessageStats([row("inserted", fields)]);

		const cost = getRecentRequests(1)[0]?.usage.cost;
		expect(expected.total).toBeGreaterThan(0);
		expect(cost?.input).toBeCloseTo(expected.input, 8);
		expect(cost?.output).toBeCloseTo(expected.output, 8);
		expect(cost?.cacheRead).toBeCloseTo(expected.cacheRead, 8);
		expect(cost?.total).toBeCloseTo(expected.total, 8);
	});

	it("uses xAI's higher rate for SuperGrok prompts reaching 200K tokens", async () => {
		await initDb();
		insertMessageStats([
			row("xai-long-context", SUPERGROK, {
				input: 100_000,
				output: 1_000,
				cacheRead: 100_000,
				totalTokens: 201_000,
			}),
		]);

		expect(getRecentRequests(1)[0]?.usage.cost).toMatchObject({
			input: expect.closeTo(0.4, 8),
			output: expect.closeTo(0.012, 8),
			cacheRead: expect.closeTo(0.1, 8),
			total: expect.closeTo(0.512, 8),
		});
	});

	it("marks SuperGrok usage without a reference price as unpriced", async () => {
		await initDb();
		insertMessageStats([row("xai-unpriced", { ...SUPERGROK, model: "test-supergrok-without-reference-price" })]);

		expect(getRecentRequests(1)[0]?.usage.cost.total).toBe(0);
		expect(getStatsByModel()[0]).toMatchObject({ totalCost: 0, unpricedRequests: 1 });
		expect(getStatsByProvider()[0]).toMatchObject({ totalCost: 0, unpricedRequests: 1 });
		expect(getCostTimeSeries()[0]).toMatchObject({ cost: 0, unpricedRequests: 1 });
	});

	it.each([
		["has not run", null, true],
		["last ran for an older release", "0.0.0-older", true],
		["already ran for this release", VERSION, false],
	])("gates the zero-cost backfill on init per release: %s", async (_, mark, repriced) => {
		await seedZeroCostRows(
			[
				{ entryId: "codex-backfilled", ...CODEX },
				{ entryId: "xai-backfilled", ...SUPERGROK },
			],
			database =>
				mark === null
					? database.run("DELETE FROM meta WHERE key = 'catalog_cost_backfill'")
					: database.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('catalog_cost_backfill', ?)", [mark]),
		);

		expect(costOf("codex-backfilled")?.usage.cost.total).toBeCloseTo(repriced ? codexCost.total : 0, 8);
		expect(costOf("xai-backfilled")?.usage.cost.total).toBeCloseTo(repriced ? grokCost.total : 0, 8);
	});

	// If this regresses, the first open after a release writes its cost repairs one statement per message.
	it("reprices each zero-cost row of a large store, a batch of rows per statement", async () => {
		// Pin the rate card rather than read the bundled one, whose prices follow upstream catalog refreshes.
		const tariff = { ...codexModel, cost: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 0 } };
		const lookup = spyOn(catalogModels, "getBundledModel").mockReturnValue(tariff);
		try {
			const database = await initDb();
			const insert = database.prepare(`
				INSERT INTO messages (
					session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
					input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
					cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total
				) VALUES ('/tmp/session.jsonl', ?, '/tmp/project', ?, ?, ?, ?, 1000, 100, 'stop', ?, 500, 200, 0, ?, 0, 0, 0, 0, 0, 0)
			`);
			// Each row's own input token count, so a row given another row's prices is caught.
			const inputs = Array.from({ length: 400 }, (_, index) => 1000 + index);
			for (const [index, input] of inputs.entries()) {
				insert.run(`e${index}`, CODEX.model, CODEX.provider, CODEX.api, Date.now(), input, input + 700);
			}
			insert.finalize();
			database.run("DELETE FROM meta WHERE key IN ('catalog_cost_backfill', 'cost_no_cache_input_v1')");
			closeDb();

			const updates = await executedStatements(/^\s*UPDATE messages\b/, () => initDb());

			const rows = (await initDb())
				.query<Record<string, number>, []>(
					"SELECT cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, cost_no_cache_input FROM messages ORDER BY id",
				)
				.all();
			expect(rows).toEqual(
				inputs.map(input => ({
					cost_input: expect.closeTo(input * 2e-6, 12),
					cost_output: expect.closeTo(500 * 10e-6, 12),
					cost_cache_read: expect.closeTo(200 * 0.5e-6, 12),
					cost_cache_write: 0,
					cost_total: expect.closeTo(input * 2e-6 + 500 * 10e-6 + 200 * 0.5e-6, 12),
					cost_no_cache_input: expect.closeTo((input + 200) * 2e-6, 12),
				})),
			);
			expect(updates.length).toBeGreaterThan(0);
			expect(updates.length).toBeLessThanOrEqual((2 * inputs.length) / 100);
		} finally {
			lookup.mockRestore();
		}
	});

	it("refreshes a historically zero-cost multi-agent row with orchestration usage on re-ingest", async () => {
		// Pin the rate card rather than read the bundled one, whose prices follow upstream catalog refreshes:
		// 2/6/0.2 per million tokens, and 4/12/0.4 for the whole request once prompt input reaches 200K tokens.
		const tariff = {
			...codexModel,
			id: "grok-4.20-multi-agent-0309",
			provider: "xai-oauth",
			cost: {
				input: 2,
				output: 6,
				cacheRead: 0.2,
				cacheWrite: 0,
				longContext: {
					inputThreshold: 200_000,
					inputThresholdInclusive: true,
					input: 4,
					output: 12,
					cacheRead: 0.4,
					cacheWrite: 0,
				},
			},
		};
		// The isolated database holds only this request, so every lookup is for it.
		const lookup = spyOn(catalogModels, "getBundledModel").mockReturnValue(tariff);
		try {
			// A pre-fix ingest priced the row from the four stored buckets only, dropping its orchestration usage.
			const multiAgent = { ...SUPERGROK, model: tariff.id };
			await seedZeroCostRows([{ entryId: "multi-agent", ...multiAgent, totalTokens: 302_700 }]);

			// Re-ingest with the orchestration counters the parser recovers; the cost-refreshing UPSERT reprices it.
			insertMessageStats([
				row("multi-agent", multiAgent, { orchestration: { input: 300_000, output: 1000 }, totalTokens: 302_700 }),
			]);

			// Prompt input (1000 + 200 + 300000) crosses the inclusive 200K tier, so the whole request bills at
			// 4/12/0.4; orchestration input/output are priced alongside the conversation buckets.
			expect(getRecentRequests(1)[0]?.usage.cost).toMatchObject({
				input: expect.closeTo((4 / 1e6) * 301_000, 8),
				output: expect.closeTo((12 / 1e6) * 1_500, 8),
				cacheRead: expect.closeTo((0.4 / 1e6) * 200, 8),
				total: expect.closeTo(1.22208, 8),
			});
		} finally {
			lookup.mockRestore();
		}
	});
});

describe("stats scheduled response costs", () => {
	it("prices missing legacy costs at each response timestamp and retains the resulting history", async () => {
		const database = await initDb();
		insertMessageStats(
			[
				["peak", "2026-09-10T03:00:00Z"],
				["off-peak", "2026-09-10T04:00:00Z"],
			].map(([entryId, timestamp]) =>
				costless(
					entryId,
					{ ...DEEPSEEK, model: "deepseek-v4-pro", timestamp: Date.parse(timestamp) },
					{ input: 0, output: 0, cacheRead: 1_000_000, totalTokens: 1_000_000 },
				),
			),
		);
		expect(costOf("peak")?.usage.cost.total).toBeCloseTo(0.044, 8);
		expect(costOf("off-peak")?.usage.cost.total).toBeCloseTo(0.022, 8);
		// The no-cache estimate prices the cached tokens at each request's input rate: 1.32 peak, 0.66 off-peak.
		const expectOverall = () => {
			expect(getOverallStats().totalCost).toBeCloseTo(0.066, 8);
			expect(getOverallStats().cacheSavings).toBeCloseTo(1 - 0.066 / 1.98, 8);
		};
		expectOverall();

		// Simulate a database predating the no-cache estimate column's backfill.
		database.run("UPDATE messages SET cost_no_cache_input = NULL");
		database.run("DELETE FROM meta WHERE key = 'cost_no_cache_input_v1'");
		closeDb();
		await initDb();
		expectOverall();
	});

	it("reprices recorded zeros on a dated rate card at the card in force for each request", async () => {
		// A dated list-price change, not a recurring tariff: zero usage recorded before its price existed is legacy
		// absence, so it gets priced like any other unscheduled model's.
		const switchAt = Date.parse("2026-12-01T08:00:00Z");
		const dated = {
			...codexModel,
			id: "dated-card-model",
			provider: "google",
			cost: {
				input: 2,
				output: 10,
				cacheRead: 0.1,
				cacheWrite: 0,
				timeBased: {
					offPeakMultiplier: 1,
					peakWindows: [],
					effectiveRates: [
						{ effectiveFrom: -8_640_000_000_000_000, input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
						{ effectiveFrom: switchAt, input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
					],
				},
			},
		};
		// The isolated database holds only these requests, so every lookup is theirs.
		const lookup = spyOn(catalogModels, "getBundledModel").mockReturnValue(dated);
		try {
			const database = await initDb();
			const fields = { provider: dated.provider, model: dated.id, api: "google-generative-ai" };
			insertMessageStats([
				row("intro", { ...fields, timestamp: switchAt - 1 }, MILLION_INPUT),
				row("list", { ...fields, timestamp: switchAt }, MILLION_INPUT),
			]);
			const totals = () =>
				Object.fromEntries(getRecentRequests(2).map(request => [request.entryId, request.usage.cost.total]));
			expect(totals()).toEqual({ intro: 2, list: 4 });

			// Rows ingested at $0 before the card existed are repaired by the release's catalog backfill.
			database.run("UPDATE messages SET cost_input = 0, cost_total = 0");
			database.run("DELETE FROM meta WHERE key = 'catalog_cost_backfill'");
			closeDb();
			await initDb();
			expect(totals()).toEqual({ intro: 2, list: 4 });
		} finally {
			lookup.mockRestore();
		}
	});

	it("reports a scheduled request with no recoverable timestamp as unpriced, not free", async () => {
		await initDb();
		const freeFlat = { provider: freeModel.provider, model: freeModel.id, api: freeModel.api };
		insertMessageStats([
			// `timestamp: 0` is what the parser stores when no timestamp parsed: no tariff of a scheduled card applies.
			costless("undated-scheduled", { ...DEEPSEEK, timestamp: 0 }, MILLION_INPUT),
			// A dated explicit zero is genuinely free.
			row("dated-explicit-zero", { ...DEEPSEEK, timestamp: Date.parse("2026-09-10T03:00:00Z") }, MILLION_INPUT),
			// A free flat card stores no billable price: the timestamp sentinel must not turn it into unknown spend.
			costless("undated-free-flat", { ...freeFlat, timestamp: 0 }, MILLION_INPUT),
			// A recorded zero is a charge, not absent pricing, even on a scheduled card whose timestamp never resolved.
			row("undated-recorded-zero", { ...DEEPSEEK, timestamp: 0 }, MILLION_INPUT),
			row(
				"priced",
				{ model: "claude-sonnet-4-6", provider: "anthropic", api: "anthropic-messages" },
				{ cost: { ...ZERO, total: 1.25 } },
			),
		]);

		const unpriced: Record<string, boolean> = { "undated-scheduled": true, "undated-free-flat": false };
		const zeros = { ...unpriced, "dated-explicit-zero": false, "undated-recorded-zero": false };
		for (const entryId in zeros) {
			expect(costOf(entryId)).toMatchObject({ costUnpriced: zeros[entryId], usage: { cost: { total: 0 } } });
		}
		expect(costOf("priced")?.usage.cost.total).toBeCloseTo(1.25, 8);

		expect(getOverallStats()).toMatchObject({ unpricedRequests: 1, totalRequests: 5 });
		expect(getOverallStats().totalCost).toBeCloseTo(1.25, 8);
		expect(getStatsByModel().find(m => m.model === DEEPSEEK.model)).toMatchObject({
			totalCost: 0,
			unpricedRequests: 1,
		});
		expect(getStatsByModel().find(m => m.model === freeModel.id)).toMatchObject({
			totalCost: 0,
			unpricedRequests: 0,
		});
		expect(getStatsByProvider().find(p => p.provider === "anthropic")).toMatchObject({
			totalCost: 1.25,
			unpricedRequests: 0,
		});
		// The undated rows bucket at the epoch, so ask for the uncut series.
		const series = getCostTimeSeries(null);
		expect(series.reduce((sum, point) => sum + point.unpricedRequests, 0)).toBe(1);
		expect(series.reduce((sum, point) => sum + point.cost, 0)).toBeCloseTo(1.25, 8);
		// The Traces session list reads the same marker through the rollup.
		expect(getSessionRollups()).toMatchObject([{ unpricedRequests: 1, requests: 5 }]);

		closeDb();
		await initDb();
		expect(getOverallStats()).toMatchObject({ unpricedRequests: 1, totalCost: 1.25 });
		for (const entryId in unpriced) expect(costOf(entryId)?.costUnpriced).toBe(unpriced[entryId]);
	});

	it("preserves recorded scheduled charges, including explicit zero, on ingest and reopen", async () => {
		await initDb();
		insertMessageStats(
			[0, 0.75, 1.5].map((total, index) =>
				row(
					`recorded-${index}`,
					{ ...DEEPSEEK, timestamp: Date.parse("2026-09-10T03:00:00Z") + index },
					{ cost: { ...ZERO, output: total, total } },
				),
			),
		);
		for (let pass = 0; pass < 2; pass++) {
			if (pass) {
				closeDb();
				await initDb();
			}
			expect(getOverallStats().totalCost).toBeCloseTo(2.25, 8);
			expect(costOf("recorded-0")?.usage.cost.total).toBe(0);
		}
	});
});

describe("stats cache metrics", () => {
	const unpricedCustom = row(
		"unpriced",
		{ provider: "custom", model: "custom-model" },
		{ input: 1000, output: 0, cacheRead: 0, totalTokens: 1000, cost: { ...ZERO, input: 1, total: 1 } },
	);
	const oneHourWrite = cacheRow("one-hour", 0, 1000);
	oneHourWrite.usage.cost = { ...ZERO, cacheWrite: 0.006, total: 0.006 };
	it.each([
		// 100 uncached + 800 reads at 0.1x + 100 writes at 1.25x = 305, versus 1,000 tokens at the uncached rate.
		["subtracts 5-minute writes from the savings produced by cache reads", [cacheRow("mixed", 800, 100)], 0.695],
		["reports cache writes without reads as negative savings", [cacheRow("write", 0, 1000)], -0.25],
		["charges 1-hour cache writes at their full overhead", [oneHourWrite], -1],
		["excludes unpriced custom models from the savings ratio", [cacheRow("known", 800, 100), unpricedCustom], 0.695],
	])("%s", async (_, rows, savings) => {
		await initDb();
		insertMessageStats(rows);
		expect(getOverallStats().cacheSavings).toBeCloseTo(savings, 8);
	});

	it("rates cache reads against all cacheable prompt tokens", async () => {
		await initDb();
		insertMessageStats([cacheRow("mixed", 800, 100)]);
		expect(getOverallStats().cacheRate).toBeCloseTo(800 / 900, 8);
	});
});

describe("stats cost backfill reads", () => {
	type MessageRow = Record<string, string | number | null>;

	// Pinned rather than the bundled card, whose prices follow upstream catalog refreshes.
	const tariff = { ...codexModel, cost: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 1.25 } };
	const indexBuilds = /^CREATE INDEX IF NOT EXISTS (idx_messages_cost_missing|idx_messages_no_cache_input_missing) /;
	const backfillReads =
		/\bFROM messages\s+WHERE (cost_total = 0 AND total_tokens > 0|cost_no_cache_input IS NULL)\s*$/;

	/** Seeds a store an older release left, with both cost backfills due at the next open; returns its rows. */
	async function seedPendingBackfills(): Promise<MessageRow[]> {
		await initDb();
		closeDb();
		const database = new Database(getStatsDbPath());
		const insert = database.prepare(`
			INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, cost_no_cache_input
			) VALUES ('/tmp/session.jsonl', ?, '/tmp/project', ?, ?, ?, ?, 1000, 100, 'stop',
				?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
		`);
		for (let index = 0; index < 50; index++) {
			// 0: zero cost, no estimate; 1: zero cost; 2: no estimate; 3: settled; 4: no tokens, zero cost, no estimate.
			const kind = index % 5;
			// Token counts grow with the index, so a read limited to larger requests misses the first rows.
			const tokens = kind === 4 ? [0, 0, 0, 0] : [1 + 37 * index, 3 + index, 11 * index, 5 * index];
			const costs = kind === 2 || kind === 3 ? [0.001, 0.002, 0.0003, 0.0004] : [0, 0, 0, 0];
			insert.run(
				`e${index}`,
				CODEX.model,
				CODEX.provider,
				CODEX.api,
				Date.now(),
				...tokens,
				tokens.reduce((total, value) => total + value, 0),
				...costs,
				costs.reduce((total, value) => total + value, 0),
				kind === 1 || kind === 3 ? 0.25 : null,
			);
		}
		insert.finalize();
		database.run("DELETE FROM meta WHERE key IN ('catalog_cost_backfill', 'cost_no_cache_input_v1')");
		database.run("DROP INDEX IF EXISTS idx_messages_cost_missing");
		database.run("DROP INDEX IF EXISTS idx_messages_no_cache_input_missing");
		const rows = database.query<MessageRow, []>("SELECT * FROM messages ORDER BY id").all();
		database.close();
		return rows;
	}

	/** `message` as the open leaves it: repriced at {@link tariff} where each backfill's condition matched it. */
	function repaired(message: MessageRow): MessageRow {
		const [input, output, cacheRead, cacheWrite] = [
			message.input_tokens,
			message.output_tokens,
			message.cache_read_tokens,
			message.cache_write_tokens,
		] as number[];
		const costs = {
			cost_input: (2 / 1e6) * input,
			cost_output: (10 / 1e6) * output,
			cost_cache_read: (0.5 / 1e6) * cacheRead,
			cost_cache_write: (1.25 / 1e6) * cacheWrite,
		};
		const total = costs.cost_input + costs.cost_output + costs.cost_cache_read + costs.cost_cache_write;
		return {
			...message,
			...(message.cost_total === 0 &&
				(message.total_tokens as number) > 0 && {
					...Object.fromEntries(Object.entries(costs).map(([column, cost]) => [column, expect.closeTo(cost, 12)])),
					cost_total: expect.closeTo(total, 12),
				}),
			...(message.cost_no_cache_input === null && {
				cost_no_cache_input: expect.closeTo((2 / 1e6) * (input + cacheRead + cacheWrite), 12),
			}),
		};
	}

	// If this regresses, the first open after each upgrade reads every stored message to find the rows to repair.
	it("builds each backfill's partial index before its read, which searches it", async () => {
		await seedPendingBackfills();

		const executed = await executedStatements(new RegExp(`${indexBuilds.source}|${backfillReads.source}`), () =>
			initDb(),
		);

		// The plans are read after the open, so only the order shows that each index was there for its read.
		const database = await initDb();
		expect(
			executed.map(
				({ sql }) =>
					indexBuilds.exec(sql)?.[1] ??
					database
						.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
						.all()
						.map(row => row.detail),
			),
		).toEqual([
			"idx_messages_cost_missing",
			["SEARCH messages USING INDEX idx_messages_cost_missing (cost_total=?)"],
			"idx_messages_no_cache_input_missing",
			["SEARCH messages USING INDEX idx_messages_no_cache_input_missing (cost_no_cache_input=?)"],
		]);
		// A full index on the same column plans the same SEARCH but holds, and updates, an entry for every message.
		expect(
			database
				.query<{ name: string; sql: string }, []>(
					"SELECT name, sql FROM sqlite_master WHERE name IN ('idx_messages_cost_missing', 'idx_messages_no_cache_input_missing') ORDER BY name",
				)
				.all()
				.map(({ name, sql }) => [name, sql.replace(/\s+/g, " ").split(" WHERE ")[1]]),
		).toEqual([
			["idx_messages_cost_missing", "cost_total = 0 AND total_tokens > 0"],
			["idx_messages_no_cache_input_missing", "cost_no_cache_input IS NULL"],
		]);
	});

	// If this regresses, an open with no backfill to run holds the write lock to read the table for an unused index.
	it("builds no index on a store whose backfills already ran", async () => {
		await seedPendingBackfills();
		const database = new Database(getStatsDbPath());
		database.run(
			"INSERT OR REPLACE INTO meta (key, value) VALUES ('catalog_cost_backfill', ?), ('cost_no_cache_input_v1', 'complete')",
			[VERSION],
		);
		database.close();

		expect(await executedStatements(indexBuilds, () => initDb())).toEqual([]);
	});

	// If this regresses, an upgrade leaves zero-cost or unestimated rows unrepaired, or rewrites rows it must keep.
	it("repairs every row each backfill's condition matches and keeps every other row", async () => {
		const lookup = spyOn(catalogModels, "getBundledModel").mockReturnValue(tariff);
		try {
			const rows = await seedPendingBackfills();

			const database = await initDb();

			expect(database.query<MessageRow, []>("SELECT * FROM messages ORDER BY id").all()).toEqual(rows.map(repaired));
		} finally {
			lookup.mockRestore();
		}
	});
});
