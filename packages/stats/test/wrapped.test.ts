import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { initDb, insertMessageStats, insertUserMessageStats } from "@oh-my-pi/omp-stats/db";
import type { UserMessageStats } from "@oh-my-pi/omp-stats/types";
import { computeWrappedReport } from "@oh-my-pi/omp-stats/wrapped";
import { message } from "./helpers/ustats2";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-wrapped-");

const YEAR = 2025;
const SESSIONS = "/home/u/.omp/agent/sessions";
const MAIN = `${SESSIONS}/--work-app--/2025-01-01T10-00-00-000Z_main1.jsonl`;

/** Local wall-clock time in {@link YEAR}. */
const at = (month: number, day: number, hour = 12, minute = 0) =>
	new Date(YEAR, month - 1, day, hour, minute).getTime();

let seq = 0;
function prompt(timestamp: number, over: Partial<UserMessageStats> = {}): UserMessageStats {
	seq++;
	return {
		sessionFile: MAIN,
		entryId: `u${seq}`,
		folder: "/work-app/",
		timestamp,
		model: "claude-opus-4-5",
		provider: "anthropic",
		chars: 11,
		words: 2,
		yelling: 0,
		profanity: 0,
		anguish: 0,
		negation: 0,
		repetition: 0,
		blame: 0,
		prose: "hello there",
		proseHash: "",
		...over,
	};
}

describe("computeWrappedReport", () => {
	it("counts only prompts typed into main sessions outside temp locations", async () => {
		await initDb();
		insertUserMessageStats([
			prompt(at(3, 2)),
			// Subagent assignment and advisor brief: nested transcripts of the main session.
			prompt(at(3, 2, 13), { sessionFile: `${SESSIONS}/--work-app--/2025-01-01T10-00-00-000Z_main1/Explore.jsonl` }),
			prompt(at(3, 2, 14), {
				sessionFile: `${SESSIONS}/--work-app--/2025-01-01T10-00-00-000Z_main1/__advisor.jsonl`,
			}),
			// Temp folders and a test agent rooted in the temp dir.
			prompt(at(3, 3), { sessionFile: `${SESSIONS}/--tmp-scratch--/s.jsonl`, folder: "/tmp-scratch/" }),
			prompt(at(3, 4), { sessionFile: `${SESSIONS}/-var-folders-x/s.jsonl`, folder: "/var-folders-x/" }),
			prompt(at(3, 5), {
				sessionFile: path.join(os.tmpdir(), "agent/sessions/--work-app--/s.jsonl"),
				folder: "/work-app/",
			}),
			// Outside the year.
			prompt(new Date(YEAR - 1, 11, 31, 23, 59).getTime()),
		]);

		const report = await computeWrappedReport(YEAR);
		expect(report?.voice.prompts).toBe(1);
		expect(report?.time.activeDays).toBe(1);
		expect(report?.time.daily).toEqual([{ day: "2025-03-02", count: 1 }]);
		expect(report?.projects.promptsByMonth[2]).toBe(1);
	});

	it("unions overlapping main conversations and prompts into one timeline", async () => {
		await initDb();
		const main = (id: string, timestamp: number, folder: string) =>
			message(id, { sessionFile: `${SESSIONS}/--${folder}--/s-${id}.jsonl`, folder: `/${folder}/`, timestamp });
		insertMessageStats([
			// Session A 10:00–10:50, session B 10:20–10:40 inside it, then A again at 11:00 (10 idle minutes).
			main("a1", at(5, 6, 10, 0), "work-a"),
			main("a2", at(5, 6, 10, 50), "work-a"),
			main("b1", at(5, 6, 10, 20), "work-b"),
			main("b2", at(5, 6, 10, 40), "work-b"),
			main("a3", at(5, 6, 11, 0), "work-a"),
			// Subagent traffic never extends a sitting.
			message("sub", {
				sessionFile: `${SESSIONS}/--work-a--/s-a1/task.jsonl`,
				folder: "/work-a/",
				timestamp: at(5, 6, 11, 10),
				agentType: "subagent",
			}),
		]);
		insertUserMessageStats([prompt(at(5, 6, 10, 5))]);

		const report = await computeWrappedReport(YEAR);
		expect(report?.time.hours).toBeCloseTo(1, 6);
		expect(report?.time.hoursByMonth[4]).toBeCloseTo(1, 6);
		expect(report?.end).toBe(at(5, 6, 11, 0));
	});

	it("ends the current streak on the last active day", async () => {
		await initDb();
		const days = [1, 2, 3, 10, 11, 12, 13, 14, 20, 21];
		insertUserMessageStats(days.map(day => prompt(at(1, day))));

		const report = await computeWrappedReport(YEAR);
		expect(report?.time.longestStreak).toEqual({ from: "2025-01-10", to: "2025-01-14", days: 5 });
		expect(report?.time.currentStreak).toEqual({ from: "2025-01-20", to: "2025-01-21", days: 2 });
		expect(report?.days).toBe(21);

		// Conversation activity the day after the last prompt moves `end` past the streak.
		insertMessageStats([message("late", { sessionFile: MAIN, folder: "/work-app/", timestamp: at(1, 22, 9) })]);
		const later = await computeWrappedReport(YEAR);
		expect(later?.days).toBe(22);
		expect(later?.time.currentStreak).toBeNull();
		expect(later?.time.longestStreak?.days).toBe(5);
	});

	it("reports a month's median words only from 20 prompts on", async () => {
		await initDb();
		const january = Array.from({ length: 20 }, (_, i) => prompt(at(1, 1 + i), { words: i + 1 }));
		const february = Array.from({ length: 19 }, (_, i) => prompt(at(2, 1 + i), { words: 5 }));
		insertUserMessageStats([...january, ...february]);

		const report = await computeWrappedReport(YEAR);
		expect(report?.voice.medianWordsByMonth.slice(0, 3)).toEqual([11, null, null]);
	});

	it("flags reached prompt milestones and the latest prompt", async () => {
		await initDb();
		const many = Array.from({ length: 1000 }, (_, i) =>
			prompt(at(4, 1) + i * 1000, i === 0 ? {} : { prose: "x".repeat(60), chars: 60 }),
		);
		insertUserMessageStats(many);

		const exact = await computeWrappedReport(YEAR);
		expect(exact?.projects.milestones).toEqual([
			{ n: 1, at: at(4, 1), text: "hello there" },
			{ n: 1000, at: at(4, 1) + 999_000, text: null },
		]);

		insertUserMessageStats([prompt(at(4, 2), { prose: "ship it", chars: 7 })]);
		const past = await computeWrappedReport(YEAR);
		expect(past?.projects.milestones.map(m => m.n)).toEqual([1, 1000, 1001]);
		expect(past?.projects.milestones[2]).toEqual({ n: 1001, at: at(4, 2), text: "ship it" });
	});

	it("is null for a year without prompts", async () => {
		await initDb();
		insertUserMessageStats([prompt(new Date(YEAR - 1, 5, 1).getTime())]);
		insertMessageStats([message("only-agent", { sessionFile: MAIN, folder: "/work-app/", timestamp: at(6, 1) })]);

		expect(await computeWrappedReport(YEAR)).toBeNull();
	});
});
