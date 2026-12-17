import { expect, it } from "bun:test";
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { buildWrappedCards } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/wrapped";
import {
	WRAPPED_ENTRANCE_MS,
	WRAPPED_SCENE_HEIGHT,
	WRAPPED_SCENE_WIDTH,
	wrappedCardMoves,
	wrappedSceneSvg,
} from "@oh-my-pi/pi-coding-agent/wrapped/card-svg";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";

const start = new Date(2026, 0, 1).getTime();
const end = new Date(2026, 2, 10).getTime();
const report: WrappedReport = {
	year: 2026,
	start,
	end,
	days: 69,
	time: {
		hours: 100,
		hoursByMonth: [10, 60, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		activeDays: 25,
		longestStreak: { from: "2026-01-02", to: "2026-01-07", days: 6 },
		currentStreak: null,
		daily: [],
		promptsByHour: Array.from({ length: 24 }, (_, i) => (i === 8 ? 1500 : 0)),
		latestNight: { start: end - 7_200_000, end, prompts: 20 },
	},
	voice: {
		prompts: 1500,
		typedWords: 18000,
		pastedChars: 0,
		medianWordsByMonth: [10, null, 14, null, null, null, null, null, null, null, null, null],
		swears: 2,
		topSwears: [],
		please: 10,
		thanks: 1,
		sorry: 0,
		esc: 5,
		escPeak: null,
		first: null,
	},
	models: {
		models: 5,
		providers: 1,
		prompted: 4,
		top: null,
		eras: [{ model: "example", from: 1, to: 3, share: 0.8 }],
		labs: [{ lab: "example", models: 5, prompts: 1500 }],
		champions: 2,
		quickChampions: 1,
		topRun: null,
		apiCost: 300,
		cacheSaved: 30,
		cacheHitRate: 0.1,
		requests: 4200,
	},
	agent: {
		toolCalls: 12000,
		toolOutputChars: 5000,
		topTools: [{ name: "edit", calls: 10000 }],
		subagents: 60,
		swarm: null,
		marathon: null,
	},
	projects: {
		milestones: [{ n: 1, at: start, text: '<b>&"' }],
		projects: 1,
		top: [],
		topShare: 1,
		titles: [],
		comeback: null,
		requestsByMonth: [600, 2700, 900, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		promptsByMonth: [200, 800, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0],
	},
};

it("rasterizes the deck with literal prompt text and holds every picture except the starfield still", async () => {
	const cards = buildWrappedCards(report);
	const encoder = new TextEncoder();
	for (const [index, card] of cards.entries()) {
		const scene = { card, progress: { index, count: cards.length, fill: 0.6 }, footer: "omp Wrapped 2026" };
		const svg = wrappedSceneSvg({ ...scene, age: WRAPPED_ENTRANCE_MS * 2 });
		const later = wrappedSceneSvg({ ...scene, age: WRAPPED_ENTRANCE_MS * 3 });
		const moving = card.visual.kind === "stars";
		expect(wrappedCardMoves(card)).toBe(moving);
		expect(svg === later).toBe(!moving);
		if (moving) expect(wrappedSceneSvg({ ...scene, age: WRAPPED_ENTRANCE_MS * 2 })).toBe(svg);
		if (card.visual.kind === "list") expect(svg).toContain("&lt;b&gt;&amp;&quot;");
		if (card.ord) expect(svg).not.toContain(`>${card.ord}</text>`);
		const png = await rasterizeSvg(encoder.encode(svg), WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT);
		expect(parseImageMetadata(png)).toMatchObject({ mimeType: "image/png", width: 440, height: 760 });
	}
});
