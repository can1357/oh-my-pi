import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProviderDashboardStats, getProviderWindowStats } from "@oh-my-pi/omp-stats/aggregator";
import { initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import {
	computeUsageWindowStats,
	readUsageSnapshots,
	sumFleetTokens,
	type UsageSnapshotRow,
} from "@oh-my-pi/omp-stats/usage-windows";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-providers-");

const T0 = Date.UTC(2026, 6, 20, 10, 0, 0);
const MINUTE = 60_000;

/** A prov-a/acct-1 5h-limit snapshot `minutes` after T0 at `usedFraction`. */
function snapshot(minutes: number, usedFraction: number | null, overrides: Partial<UsageSnapshotRow> = {}) {
	return {
		recordedAt: T0 + minutes * MINUTE,
		provider: "prov-a",
		accountKey: "acct-1",
		email: null,
		accountId: null,
		limitId: "5h",
		label: "5h limit",
		windowLabel: "5h",
		usedFraction,
		status: null,
		...overrides,
	} satisfies UsageSnapshotRow;
}

function message(entryId: string, overrides: Partial<MessageStats>): MessageStats {
	return {
		sessionFile: "/tmp/session.jsonl",
		entryId,
		folder: "/tmp/project",
		model: "model-x",
		provider: "prov-a",
		api: "openai-completions",
		timestamp: T0,
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 600,
			output: 300,
			cacheRead: 100,
			cacheWrite: 0,
			totalTokens: 1000,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
		},
		agentType: "main",
		...overrides,
	};
}

function createAgentDb(rows: UsageSnapshotRow[]): void {
	const dbPath = getAgentDbPath();
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath);
	try {
		db.run(`
			CREATE TABLE usage_history (
				id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL, provider TEXT NOT NULL,
				account_key TEXT NOT NULL, email TEXT, account_id TEXT, limit_id TEXT NOT NULL, label TEXT NOT NULL,
				window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER
			)
		`);
		const insert = db.prepare(
			`INSERT INTO usage_history (recorded_at, provider, account_key, email, account_id, limit_id, label, window_label, used_fraction, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const r of rows) {
			insert.run(
				r.recordedAt,
				r.provider,
				r.accountKey,
				r.email,
				r.accountId,
				r.limitId,
				r.label,
				r.windowLabel,
				r.usedFraction,
				r.status,
			);
		}
	} finally {
		db.close();
	}
}

describe("computeUsageWindowStats", () => {
	it("derives consumption, cycles, peak utilization, and capacity from snapshot deltas", () => {
		// Account 1 burns 0.1→0.5→0.9, resets to 0.2, climbs to 0.4: 1.0 windows.
		// Account 2 burns 0.3→0.8→1.0 (exhausted), resets to 0.1: 0.7 windows.
		const acct2 = { accountKey: "acct-2" };
		const rows = [
			snapshot(0, 0.1),
			snapshot(1, 0.3, acct2),
			snapshot(2, 0.5),
			snapshot(3, 0.8, acct2),
			snapshot(4, 0.9),
			snapshot(5, 1.0, { ...acct2, status: "exhausted" }),
			snapshot(6, 0.2),
			snapshot(7, 0.1, acct2),
			snapshot(8, 0.4),
		];
		const { usageSeries, windowInsights } = computeUsageWindowStats(rows, new Map([["prov-a", 1_700_000]]));

		expect(windowInsights).toEqual([
			expect.objectContaining({
				provider: "prov-a",
				windowKey: "5h",
				accounts: 2,
				cycles: 2,
				fractionConsumed: expect.closeTo(1.7, 10),
				// 1.7M provider tokens over 1.7 windows → one window ≈ 1M tokens.
				estTokensPerWindow: 1_000_000,
				// Peak: acct-1 at 0.9 while acct-2 hits 1.0 → 1.9 combined.
				peakConcurrentFraction: expect.closeTo(1.9, 10),
				// ceil(1.9 / 0.9) = 3 accounts to keep peak under 90% of fleet capacity.
				idealAccounts: 3,
				exhaustedEvents: 1,
			}),
		]);
		expect(usageSeries).toHaveLength(2);
		const acct1 = usageSeries.find(s => s.accountKey === "acct-1");
		expect(acct1?.points.map(p => p.usedFraction)).toEqual([0.1, 0.5, 0.9, 0.2, 0.4]);
		expect(usageSeries.find(s => s.accountKey === "acct-2")?.points.some(p => p.exhausted)).toBe(true);
	});

	it("withholds capacity extrapolation when too little of the window was consumed", () => {
		const { windowInsights } = computeUsageWindowStats(
			[snapshot(0, 0.5), snapshot(1, 0.52)],
			new Map([["prov-a", 1_000_000]]),
		);
		expect(windowInsights[0]).toMatchObject({
			fractionConsumed: expect.closeTo(0.02, 10),
			estTokensPerWindow: null,
			idealAccounts: 1,
		});
	});

	it("never merges distinct limits sharing a window label", () => {
		// Anthropic reports an overall 7-day window and a model-scoped one with the same "7 Day" window label.
		// Grouping by label interleaved the two fraction series per account, inflating consumption from oscillation:
		// here 0.8 - 0.1 = 0.7 fake burn per interleaved pair.
		const overall = { windowLabel: "7 Day", limitId: "7d", label: "Claude 7 Day" };
		const opus = { windowLabel: "7 Day", limitId: "7d:opus", label: "Claude 7 Day (Opus)" };
		const rows = [
			snapshot(0, 0.8, overall),
			snapshot(1, 0.1, opus),
			snapshot(2, 0.9, overall),
			snapshot(3, 0.15, opus),
		];
		const { windowInsights } = computeUsageWindowStats(rows, new Map([["prov-a", 1_000_000]]));

		// The limit label (not the shared window label) tells the two apart.
		expect(
			windowInsights
				.map(i => [i.windowKey, i.windowLabel, i.fractionConsumed, i.cycles])
				.sort((a, b) => `${a[0]}`.localeCompare(`${b[0]}`)),
		).toEqual([
			["7d", "Claude 7 Day", expect.closeTo(0.1, 10), 0],
			["7d:opus", "Claude 7 Day (Opus)", expect.closeTo(0.05, 10), 0],
		]);
	});

	it("suffixes the window label when the limit label lacks the duration", () => {
		// A provider can expose daily and weekly limits under the same limit label.
		const rows = [
			snapshot(0, 0.2, { limitId: "g:daily", label: "Usage (Google)", windowLabel: "Daily" }),
			snapshot(0, 0.1, { limitId: "g:weekly", label: "Usage (Google)", windowLabel: "Weekly" }),
		];
		const { windowInsights } = computeUsageWindowStats(rows, new Map());
		expect(windowInsights.map(i => i.windowLabel).sort()).toEqual([
			"Usage (Google) · Daily",
			"Usage (Google) · Weekly",
		]);
	});

	// Codex ids name a report slot: Team reports 5h as `primary` and 7d as `secondary`, while weekly-only ProLite
	// reports 7d as `primary` (#15664).
	const codex = (accountKey: string, slot: string, window: string | null, usedFraction: number | null = null) =>
		snapshot(0, usedFraction, {
			provider: "openai-codex",
			accountKey,
			limitId: `openai-codex:${slot}`,
			label: window ?? "7 days",
			windowLabel: window,
		});
	const inOrder = (rows: UsageSnapshotRow[]) => rows.map((row, i) => ({ ...row, recordedAt: T0 + i * MINUTE }));

	it.each(["team", "prolite"])("groups Codex slots by recorded window across plans when %s reports last", last => {
		const team = [
			codex("team", "primary", "5 hours", 0.2),
			codex("team", "secondary", "7 days", 0.1),
			codex("team", "primary", "5 hours", 0.5),
			codex("team", "secondary", "7 days", 0.2),
		];
		const prolite = [codex("prolite", "primary", "7 days", 0.3), codex("prolite", "primary", "7 days", 0.6)];
		const rows = inOrder(last === "team" ? [...prolite, ...team] : [...team, ...prolite]);
		const { usageSeries, windowInsights } = computeUsageWindowStats(rows, new Map());

		expect(
			windowInsights
				.map(i => ({ label: i.windowLabel, accounts: i.accounts, consumed: i.fractionConsumed }))
				.sort((a, b) => a.label.localeCompare(b.label)),
		).toEqual([
			{ label: "5 hours", accounts: 1, consumed: expect.closeTo(0.3, 10) },
			{ label: "7 days", accounts: 2, consumed: expect.closeTo(0.4, 10) },
		]);
		expect(usageSeries.map(s => `${s.accountKey} ${s.windowLabel}`).sort()).toEqual([
			"prolite 7 days",
			"team 5 hours",
			"team 7 days",
		]);
	});

	it("keeps same-duration Codex meters and windows of unknown duration apart", () => {
		const rows = inOrder([
			codex("team", "secondary", "7 days", 0.1),
			codex("prolite", "primary", "7 days", 0.2),
			{ ...codex("acct-1", "spark:secondary", "7 days"), label: "7 days (Spark)" },
			// Duration unreported, or a row predating window labels: never guess the window from the slot.
			codex("team", "primary", "Primary window", 0.3),
			codex("legacy", "primary", null, 0.4),
		]);
		const { windowInsights } = computeUsageWindowStats(rows, new Map());
		expect(windowInsights.map(i => `${i.windowLabel} ×${i.accounts}`).sort()).toEqual([
			"7 days (Spark) ×1",
			"7 days ×1",
			"7 days ×2",
			"Primary window ×1",
		]);
	});
});

describe("sumFleetTokens", () => {
	it("sums all four token components per provider across clients, null when empty", () => {
		const client = (installId: string, provider: string, [input, output, read, write]: number[]) => ({
			installId,
			firstSeen: T0,
			lastSeen: T0,
			providers: [
				{
					provider,
					requests: 1,
					inputTokens: input,
					outputTokens: output,
					cacheReadTokens: read,
					cacheWriteTokens: write,
					costUsd: 0,
				},
			],
		});
		const tokens = sumFleetTokens([
			client("install-1", "prov-a", [100, 20, 300, 4]),
			client("install-2", "prov-a", [1, 2, 3, 4]),
			client("install-3", "prov-b", [10, 0, 0, 0]),
		]);
		expect([tokens?.get("prov-a"), tokens?.get("prov-b")]).toEqual([434, 10]);
		// No reports must read as "no data" (fall back to local stats), not zero burn.
		expect(sumFleetTokens([])).toBeNull();
	});
});

describe("readUsageSnapshots", () => {
	it("returns rows at or after sinceMs and empty results without an agent db", () => {
		// No agent.db yet: must not throw.
		expect(readUsageSnapshots(0)).toEqual([]);
		createAgentDb([snapshot(-1, 0.1), snapshot(1, 0.3, { email: "a@example.com" })]);
		expect(readUsageSnapshots(T0)).toEqual([
			expect.objectContaining({
				provider: "prov-a",
				accountKey: "acct-1",
				email: "a@example.com",
				usedFraction: 0.3,
			}),
		]);
	});

	it("waits for a contended database instead of returning no snapshots", async () => {
		createAgentDb([snapshot(0, 0.3)]);
		const locker = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
db.run("BEGIN EXCLUSIVE");
process.stdout.write("locked\\n");
// This integration probe needs a real SQLite lock lifetime; fake timers cannot advance a separate process.
await Bun.sleep(100);
db.run("COMMIT");
db.close();`,
				getAgentDbPath(),
			],
			{ env: { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" },
		);
		const output = locker.stdout.getReader();
		const ready = await output.read();
		output.releaseLock();
		expect(new TextDecoder().decode(ready.value)).toContain("locked");

		const rows = readUsageSnapshots(0);
		const [exitCode, stderr] = await Promise.all([locker.exited, new Response(locker.stderr).text()]);
		expect(exitCode, stderr).toBe(0);
		expect(rows).toHaveLength(1);
	});
});

describe("getProviderDashboardStats", () => {
	it("aggregates per-provider totals, hourly burn, and window insights end to end", async () => {
		await initDb();
		insertMessageStats([
			message("a1", {}),
			message("a2", { timestamp: T0 + MINUTE, stopReason: "error" }),
			message("b1", {
				provider: "prov-b",
				model: "model-y",
				timestamp: T0 + 2 * MINUTE,
				usage: {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				},
			}),
		]);
		createAgentDb([snapshot(0, 0.1), snapshot(1, 0.6)]);

		const stats = await getProviderDashboardStats("all");
		expect(stats.providers.map(p => p.provider)).toEqual(["prov-a", "prov-b"]);
		expect(stats.providers[0]).toMatchObject({ totalRequests: 2, failedRequests: 1, totalTokens: 2000, models: 1 });

		// All prov-a messages land in one hour bucket. Bun test pins JS `Date` to UTC while SQLite 'localtime' uses
		// the OS timezone, so assert the grouping/summing contract rather than a specific hour value.
		const provAHours = stats.hourly.filter(p => p.provider === "prov-a");
		expect(provAHours).toEqual([
			expect.objectContaining({ hour: expect.any(Number), totalTokens: 2000, outputTokens: 600, requests: 2 }),
		]);
		expect(provAHours[0].hour).toBeGreaterThanOrEqual(0);
		expect(provAHours[0].hour).toBeLessThan(24);
		expect(stats.series.some(p => p.provider === "prov-b" && p.totalTokens === 150)).toBe(true);

		const windows = await getProviderWindowStats("all", "prov-a");
		// prov-a burned 2000 tokens over 0.5 windows → 4000 tokens per window.
		expect(windows.windowInsights).toEqual([
			expect.objectContaining({ fractionConsumed: expect.closeTo(0.5, 10), estTokensPerWindow: 4000 }),
		]);
		expect(windows.usageSeries.map(s => s.accountLabel)).toEqual(["acct-1"]);
		// Series are only shipped for the requested provider.
		expect((await getProviderWindowStats("all", "prov-b")).usageSeries).toEqual([]);
	});
});
