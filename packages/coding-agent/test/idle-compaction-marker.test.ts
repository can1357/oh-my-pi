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
import { EVAL_STATE_CONTEXT_TYPE } from "../src/eval/state";
import { SessionManager } from "../src/session/session-manager";
import { createCompactionMarker } from "../src/session/transcript/idle-compaction-marker";
import { IdleCompactionMarker } from "../src/ui/transcript/messages/markers";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";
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
	test("a legacy cold-resume marker after an eval snapshot enriches the expandable summary instead of repeating it", async () => {
		const manager = SessionManager.inMemory();
		const kept = manager.appendMessage({ role: "user", content: "Earlier prompt", timestamp: 1 });
		const marker = createCompactionMarker(
			{ method: "remote", trigger: "cold-resume", tokensBefore: 678603, tokensAfter: 80505 },
			new Date(2).toISOString(),
		);
		manager.appendCompaction("Resume point", undefined, kept, 678603, { method: "remote", tokensAfter: 80505 });
		manager.appendMessage({
			role: "custom",
			customType: EVAL_STATE_CONTEXT_TYPE,
			content: "state",
			display: false,
			timestamp: 2,
		});
		manager.appendCustomMessageEntry(marker.customType, marker.content, true, marker.details, "agent", 3, true);
		const ctx = createInteractiveModeContext();
		for (const message of manager.buildSessionContext({ transcript: true, collapseCompactedHistory: true })
			.messages) {
			if (message.role === "compactionSummary" || message.role === "custom") ctx.presentMessage(message);
		}
		await using ui = await nativeShell(ctx.shell);
		const symbols = currentTheme().symbols;
		const dividers = ui.surface().main.filter(node => node.p.role === "omp.compaction");
		expect(dividers).toMatchObject([
			{
				p: {
					collapsible: true,
					head: [
						{
							t: `${symbols.symbol("icon.compact.remote")} Server compacted ${symbols.symbol("icon.compact.cold") || "[cold]"}`.trimStart(),
						},
						{ t: " · 679K" },
						{ t: " → " },
						{ t: "81K tokens" },
					],
				},
			},
		]);
		expect(ui.node("md").p.text).toBe("Resume point");
	});
	test("sends consecutive shakes to Tern as standalone compaction dividers, not a packed notice", async () => {
		const ctx = createInteractiveModeContext();
		const timestamp = new Date(0).toISOString();
		ctx.presentMessage(createCompactionMarker({ ...info, trigger: "shake", tokensAfter: 210000 }, timestamp));
		ctx.presentMessage(
			createCompactionMarker(
				{
					method: "spotlight",
					trigger: "model-switch",
					tokensBefore: 626000,
					tokensAfter: 57000,
				},
				timestamp,
			),
		);
		await using ui = await nativeShell(ctx.shell);
		const symbols = currentTheme().symbols;
		expect(ui.surface().main).toMatchObject([
			{
				k: "section",
				p: {
					role: "omp.compaction",
					head: [{ t: `${symbols.symbol("icon.compact.shake")} Shaken · 280K → 210K tokens`.trimStart() }],
				},
			},
			{
				k: "section",
				p: {
					role: "omp.compaction",
					head: [
						{
							t: `${symbols.symbol("icon.compact.spotlight")} Spotlighted · on model switch · 626K → 57K tokens`.trimStart(),
						},
					],
				},
			},
		]);
	});
});
