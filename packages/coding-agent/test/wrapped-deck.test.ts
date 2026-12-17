import { describe, expect, it } from "bun:test";
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import {
	buildWrappedCards,
	censorWord,
	WRAPPED_CARD_MS,
	WrappedDeck,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/wrapped";

const start = new Date(2026, 0, 1).getTime();
const day = 86_400_000;

/** A light user's year: a few days, no subagents, no swears, no comeback, one model. */
function casualReport(): WrappedReport {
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

describe("buildWrappedCards", () => {
	it("skips cards a light year has no data for and flips the ones it can tell differently", () => {
		const cards = buildWrappedCards(casualReport());
		const ids = cards.map(c => c.id);
		expect(ids[0]).toBe("intro");
		expect(ids.at(-1)).toBe("outro");
		for (const missing of [
			"army",
			"comeback",
			"latest-night",
			"ride-or-die",
			"receipt",
			"marathon",
			"titles",
			"growth",
		])
			expect(ids).not.toContain(missing);
		expect(ids).toContain("peak-hour");
		expect(ids).not.toContain("night-owl");
		const jar = cards.find(c => c.id === "swear-jar")!;
		expect(jar.hero).toBe("$0");
		expect(jar.unit).toBe("clean mouth");
		expect(cards.find(c => c.id === "words")!.copy).toContain("pages");
		expect(cards.find(c => c.id === "esc")!.kicker).toBe("The patient one");
	});

	it("numbers each category's cards among the ones shown", () => {
		const cards = buildWrappedCards(casualReport());
		const time = cards.filter(c => c.category === "time");
		expect(time.map(c => c.ord)).toEqual(time.map((_, i) => `${i + 1}/${time.length}`));
	});

	it("censors swear words in the swear-jar copy", () => {
		const report = casualReport();
		report.voice.swears = 12;
		report.voice.topSwears = [
			{ word: "fuck", count: 7 },
			{ word: "shit", count: 5 },
		];
		const copy = buildWrappedCards(report).find(c => c.id === "swear-jar")!.copy;
		expect(copy).toContain("f*ck");
		expect(copy).toContain("sh*t");
		expect(copy).not.toContain("fuck");
	});
});

describe("censorWord", () => {
	it("stars the first inner vowel, else the second letter", () => {
		expect(censorWord("stupid")).toBe("st*pid");
		expect(censorWord("fucking")).toBe("f*cking");
		expect(censorWord("wtf")).toBe("w*f");
	});
});

describe("WrappedDeck", () => {
	it("steps with keys, clamps at the ends, and holds its timer while paused", () => {
		let now = 1_000;
		let closed = 0;
		const muted: boolean[] = [];
		const deck = new WrappedDeck(buildWrappedCards(casualReport()), {
			now: () => now,
			onClose: () => closed++,
			music: { muted: false, setMuted: m => muted.push(m), stop: () => {} },
		});
		try {
			expect(deck.key("left")).toBe(true);
			expect(deck.index()).toBe(0);
			expect(deck.key("right")).toBe(true);
			expect(deck.key("space")).toBe(true);
			expect(deck.index()).toBe(2);
			expect(deck.transition()?.dir).toBe(1);
			now += WRAPPED_CARD_MS / 2;
			deck.key("p");
			now += WRAPPED_CARD_MS;
			expect(deck.progress()).toBeCloseTo(0.5);
			deck.key("p");
			now += WRAPPED_CARD_MS / 4;
			expect(deck.progress()).toBeCloseTo(0.75);
			deck.key("m");
			expect(muted).toEqual([true]);
			expect(deck.muted()).toBe(true);
			deck.go(999);
			expect(deck.index()).toBe(deck.cards.length - 1);
			expect(deck.key("x")).toBe(false);
			deck.key("q");
			expect(closed).toBe(1);
		} finally {
			deck.dispose();
		}
	});
});
