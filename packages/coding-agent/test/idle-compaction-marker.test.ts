import { describe, expect, test } from "bun:test";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ThemeSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import {
	formatIdleCompactionLabel,
	isIdleCompactionMarkerInfo,
	type IdleCompactionMarkerInfo,
} from "../src/session/compaction/labels";
import { IdleCompactionMarker } from "../src/ui/transcript/messages/markers";
import { single } from "./ui/transcript/messages/harness";

const info: IdleCompactionMarkerInfo = { method: "shake", trigger: "cold-resume", tokensBefore: 280000 };

describe("idle compaction marker", () => {
	test("validates persisted details before rendering", () => {
		expect(isIdleCompactionMarkerInfo(info)).toBe(true);
		expect(
			isIdleCompactionMarkerInfo({ ...info, tokensAfter: 0, tokensFreed: 280000, fallbackFrom: "spotlight" }),
		).toBe(true);
		for (const value of [
			null,
			{},
			{ ...info, trigger: "manual" },
			{ ...info, method: "none" },
			{ ...info, tokensBefore: "280000" },
			{ ...info, tokensAfter: NaN },
			{ ...info, tokensFreed: -1 },
			{ ...info, fallbackFrom: "unknown" },
		])
			expect(isIdleCompactionMarkerInfo(value)).toBe(false);
	});
	test("labels cold resume with the actual method and before/after counts when known", () => {
		expect(
			formatIdleCompactionLabel({ ...info, fallbackFrom: "spotlight", tokensAfter: 0, tokensFreed: 280000 }),
		).toBe("Shaken [cold] · 280K → 0 tokens · fallback from Spotlight");
	});
	test("uses freed tokens when no before/after comparison is available", () => {
		expect(
			formatIdleCompactionLabel({ ...info, trigger: "idle-timer", tokensFreed: 1500, fallbackFrom: "shake" }),
		).toBe("Shaken · while idle · 1.5K tokens freed");
		expect(formatIdleCompactionLabel({ ...info, tokensBefore: 0, tokensAfter: 0, tokensFreed: 1500 })).toBe(
			"Shaken [cold] · 1.5K tokens freed",
		);
		expect(formatIdleCompactionLabel(info)).toBe("Shaken [cold] · 280K tokens");
	});
	test("replays the same cold Smolscan with the reader's symbols, not the writer's", () => {
		const marker = { ...info, method: "smolscan" } satisfies IdleCompactionMarkerInfo;
		const unicode = new ThemeSymbols({ preset: "unicode", emoji: { vs16Wide: true, bareFits: true } });
		expect(formatIdleCompactionLabel(marker, unicode)).toBe("🤌 Smolscanned ❄️ · 280K tokens");
		expect(formatIdleCompactionLabel(marker, new ThemeSymbols({ preset: "nerd" }))).toBe(
			"󰪽 Smolscanned 󰜗 · 280K tokens",
		);
		expect(formatIdleCompactionLabel(marker, new ThemeSymbols({ preset: "ascii" }))).toBe(
			"Smolscanned [cold] · 280K tokens",
		);
	});
	test("paints the idle-compaction divider with the transcript label", () => {
		const node = single(IdleCompactionMarker({ info }));
		const painted = paintNode(corpusEnvironment("dark"), node, 100).rows.map(stripEscapes).join("\n");
		expect(painted).toContain(`── ${formatIdleCompactionLabel(info, currentTheme().symbols)} ──`);
	});
});
