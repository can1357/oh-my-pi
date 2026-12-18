import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";

export const start = new Date(2026, 0, 1).getTime();
export const day = 86_400_000;

/** A light user's year: a few days, no subagents, no swears, no comeback, one model. */
export function casualReport(): WrappedReport {
	return {
		year: 2026,
		start,
		end: start + 40 * day,
		days: 41,
		time: {
			hours: 12,
			hoursByMonth: [8, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
			activeDays: 6,
			longestStreak: { from: "2026-01-03", to: "2026-01-05", days: 3 },
			currentStreak: null,
			daily: [
				{ day: "2026-01-03", count: 20 },
				{ day: "2026-01-04", count: 15 },
				{ day: "2026-01-05", count: 10 },
			],
			promptsByHour: Array.from({ length: 24 }, (_, h) => (h === 14 ? 30 : h >= 9 && h <= 17 ? 5 : 0)),
			latestNight: null,
		},
		voice: {
			prompts: 75,
			typedWords: 3_000,
			pastedChars: 0,
			medianWordsByMonth: [12, null, null, null, null, null, null, null, null, null, null, null],
			swears: 0,
			topSwears: [],
			please: 4,
			thanks: 2,
			sorry: 0,
			esc: 3,
			escPeak: null,
			first: { at: start + 2 * day, text: "hi" },
		},
		models: {
			models: 1,
			providers: 1,
			prompted: 1,
			top: null,
			eras: [],
			labs: [],
			champions: 1,
			quickChampions: 1,
			topRun: null,
			apiCost: 0,
			cacheSaved: 0,
			cacheHitRate: 0,
			requests: 200,
		},
		agent: {
			toolCalls: 300,
			toolOutputChars: 5_000,
			topTools: [{ name: "read", calls: 200 }],
			subagents: 0,
			swarm: null,
			marathon: null,
		},
		projects: {
			milestones: [{ n: 1, at: start + 2 * day, text: "hi" }],
			projects: 1,
			top: [{ name: "app", days: 5, prompts: 70 }],
			topShare: 1,
			titles: Array.from({ length: 12 }, () => null),
			comeback: null,
			requestsByMonth: [150, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
			promptsByMonth: [50, 25, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		},
	};
}
