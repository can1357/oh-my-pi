/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import {
	buildWrappedCards,
	WRAPPED_NOTICE_MS,
	WrappedDeck,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/wrapped";
import "../../src/ui/styles/panels/wrapped";
import { casualReport } from "../helpers/wrapped-report";

/** The deck's last row (the keys line), painted plain at `width`. */
function keysLine(deck: WrappedDeck, width: number): string {
	const env = staticEnvironment(loadThemeSync("dark"), { now: 0, reduceMotion: true });
	return createRoot(dispose => {
		try {
			const root = resolveChildren(<col role="omp.wrapped" term={{ deck }} />)()[0]!;
			const rows = paintNode(env, root, width, 24).rows.map(row => stripEscapes(row));
			return rows.at(-1)!;
		} finally {
			dispose();
		}
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe("wrapped keys line", () => {
	it("keeps both export formats, star and close visible when paused, muted and starred", () => {
		vi.useFakeTimers();
		const cards = buildWrappedCards(casualReport());
		const deck = new WrappedDeck(cards, {
			shareable: new Set(cards.map(card => card.id)),
			onShare: () => {},
			music: { muted: false, setMuted: () => {}, stop: () => {} },
		});
		try {
			const wide = keysLine(deck, 160);
			expect(wide).toContain("back");
			expect(wide).toContain("save gif");
			expect(wide).toContain("save video");
			for (const key of ["p", "m", "s"]) deck.key(key);
			vi.advanceTimersByTime(WRAPPED_NOTICE_MS);
			expect(deck.paused() && deck.muted() && deck.starred().size === 1).toBe(true);
			for (const width of [60, 80]) {
				const line = keysLine(deck, width);
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				expect(line).toMatch(/s unstar/);
				expect(line).toMatch(/g (gif|save 1 as gif)/);
				expect(line).toMatch(/v (mp4|save video)/);
				expect(line).toMatch(/close/);
				expect(line).toContain("paused");
			}
		} finally {
			deck.dispose();
		}
	});
});
