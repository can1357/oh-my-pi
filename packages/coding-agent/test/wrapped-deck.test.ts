import { describe, expect, it } from "bun:test";
import {
	buildWrappedCards,
	censorWord,
	WRAPPED_CARD_MS,
	WrappedDeck,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/wrapped";
import { casualReport } from "./helpers/wrapped-report";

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

	it("stars shareable cards and saves the starred ones in deck order, else the card shown", () => {
		const cards = buildWrappedCards(casualReport());
		const shared: [readonly string[], string][] = [];
		const deck = new WrappedDeck(cards, {
			shareable: new Set(cards.map(c => c.id).filter(id => id !== "words")),
			onShare: (ids, format) => shared.push([ids, format]),
		});
		try {
			deck.key("g");
			expect(shared).toEqual([[["intro"], "gif"]]);
			deck.go(cards.length - 1);
			deck.key("s");
			deck.go(1);
			deck.key("s");
			expect(deck.starred().size).toBe(2);
			deck.key("g");
			expect(shared[1]).toEqual([[cards[1]!.id, "outro"], "gif"]);
			deck.key("v");
			expect(shared[2]).toEqual([[cards[1]!.id, "outro"], "mp4"]);
			deck.key("s");
			expect(deck.starred().has(cards[1]!.id)).toBe(false);

			deck.go(cards.findIndex(c => c.id === "words"));
			deck.key("s");
			expect(deck.starred().has("words")).toBe(false);
			expect(deck.notice()).toMatch(/GIFs and videos/);
			deck.key("g");
			expect(shared[3]).toEqual([["outro"], "gif"]);
			deck.go(cards.length - 1);
			deck.key("s");
			expect(deck.notice()).toMatch(/g for GIF, v for video/);
			deck.go(0);
			deck.key("v");
			expect(shared[4]).toEqual([["intro"], "mp4"]);
		} finally {
			deck.dispose();
		}
	});

	it("refuses to save a private card shown with nothing starred", () => {
		const cards = buildWrappedCards(casualReport());
		const shared: (readonly string[])[] = [];
		const deck = new WrappedDeck(cards, { shareable: new Set(), onShare: ids => shared.push(ids) });
		try {
			deck.key("g");
			deck.key("v");
			expect(shared).toEqual([]);
			expect(deck.notice()).toContain("save them with v");
		} finally {
			deck.dispose();
		}
	});
});
