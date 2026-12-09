import { describe, expect, test } from "bun:test";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import {
	formatIdleCompactionLabel,
	isIdleCompactionMarkerInfo,
	type IdleCompactionMarkerInfo,
} from "../src/session/transcript/idle-compaction-marker";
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
		).toBe("cold-resume compact (shake, fallback from spotlight) · 280K → 0 tokens");
	});
	test("uses freed tokens when no before/after comparison is available", () => {
		expect(
			formatIdleCompactionLabel({ ...info, trigger: "idle-timer", tokensFreed: 1500, fallbackFrom: "shake" }),
		).toBe("idle compact (shake) · freed 1.5K tokens");
		expect(formatIdleCompactionLabel({ ...info, tokensBefore: 0, tokensAfter: 0, tokensFreed: 1500 })).toBe(
			"cold-resume compact (shake) · freed 1.5K tokens",
		);
		expect(formatIdleCompactionLabel(info)).toBe("cold-resume compact (shake) · 280K tokens");
	});
	test("paints the idle-compaction divider with the transcript label", () => {
		const node = single(IdleCompactionMarker({ info }));
		expect(node.props()).toMatchObject({ role: "omp.marker.idle-compaction" });
		expect(paintNode(corpusEnvironment("dark"), node, 100).rows.map(stripEscapes).join("\n")).toContain(
			"cold-resume compact (shake) · 280K tokens",
		);
	});
});
