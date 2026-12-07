import { describe, expect, it } from "bun:test";
import { initDb, insertMessageStats, insertToolCalls } from "@oh-my-pi/omp-stats/db";
import {
	getDailyActivityFromRollup,
	getOverallStats,
	getRollupStatus,
	getSessionRollups,
	getStatsByFolder,
	getStatsByModel,
	getTimeSeries,
	getToolStats,
	getToolTimeSeries,
	refreshRollups,
} from "@oh-my-pi/omp-stats/rollup";
import type { ToolCallStats } from "@oh-my-pi/omp-stats/types";
import { BASE, HOUR, message, minutes } from "./helpers/ustats2";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-rollup-");

const toolCall = (entryId: string, timestamp: number, toolName: string): ToolCallStats => ({
	sessionFile: `/tmp/${entryId}.jsonl`,
	entryId,
	toolCallId: `${entryId}-${toolName}`,
	folder: "/work/a",
	toolName,
	model: "model-x",
	provider: "prov",
	timestamp,
	agentType: "main",
	callsInTurn: 1,
	argsChars: 10,
});

const snapshot = (cutoff: number | null) => ({
	overall: getOverallStats(cutoff),
	byModel: getStatsByModel(cutoff),
	byFolder: getStatsByFolder(cutoff),
	series: getTimeSeries({ cutoff, bucketMs: HOUR }),
	tools: getToolStats(cutoff),
	toolSeries: getToolTimeSeries({ cutoff, bucketMs: HOUR }),
	sessions: getSessionRollups().sort((a, b) => a.sessionFile.localeCompare(b.sessionFile)),
});

describe("rollups", () => {
	it("answer range queries identically before and after dirty hours are rolled", async () => {
		await initDb();
		insertMessageStats([
			message("a"),
			message("b", { timestamp: minutes(50), stopReason: "error", model: "model-y", folder: "/work/b" }),
			message("c", { timestamp: minutes(65), duration: null, ttft: null }),
			message("d", { timestamp: BASE + 3 * HOUR, agentType: "subagent" }),
		]);
		insertToolCalls([toolCall("a", minutes(10), "grep"), toolCall("d", BASE + 3 * HOUR, "read")]);
		// Splits the first hour: excludes "a" (…:10) but keeps "b" (…:50).
		const cutoff = minutes(30);

		const raw = snapshot(cutoff);
		const rawAll = snapshot(null);
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);

		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(snapshot(cutoff)).toEqual(raw);
		expect(snapshot(null)).toEqual(rawAll);

		// "c" has no timing, so averages cover only the timed requests.
		expect(raw.overall).toMatchObject({
			totalRequests: 3,
			failedRequests: 1,
			avgDuration: 2000,
			avgTokensPerSecond: 20,
		});
		expect(raw.tools.map(t => t.tool)).toEqual(["read"]);
		expect(rawAll.overall.totalRequests).toBe(4);
		expect(rawAll.tools.map(t => t.tool).sort()).toEqual(["grep", "read"]);
		expect(rawAll.sessions.find(s => s.sessionFile === "/tmp/d.jsonl")).toMatchObject({ requests: 1, toolCalls: 1 });

		// A row written into an already rolled hour shows before the next refresh.
		insertMessageStats([message("late", { timestamp: minutes(20), model: "model-late" })]);
		const withLate = snapshot(null);
		expect(withLate.overall.totalRequests).toBe(5);
		expect(withLate.byModel.map(m => m.model).sort()).toEqual(["model-late", "model-x", "model-y"]);
		await refreshRollups();
		expect(snapshot(null)).toEqual(withLate);
	});

	it("leaves daily activity to the exact query in half-hour-offset timezones", async () => {
		await initDb();
		insertMessageStats([message("a")]);
		await refreshRollups();
		const previousTz = process.env.TZ;
		process.env.TZ = "Asia/Kolkata";
		try {
			expect(new Date().getTimezoneOffset()).toBe(-330);
			expect(getDailyActivityFromRollup(BASE - 24 * HOUR)).toBeNull();
		} finally {
			if (previousTz === undefined) delete process.env.TZ;
			else process.env.TZ = previousTz;
		}
	});
});
