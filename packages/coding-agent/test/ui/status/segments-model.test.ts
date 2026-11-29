/**
 * The status line's `model` segment display options: the provider prefix and the
 * `name`/`id`/`full` display modes.
 */
import { describe, expect, it } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { StatusLineSegmentOptions, StatusLineSettings } from "../../../src/modes/view-model/status-line/types";
import type { StatusFacts } from "../../../src/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "../../../src/ui/status/segments";
import { createStatusLine } from "../../../src/ui/status/status-line";
import "../../../src/ui/styles/status";
import { corpusStatusFacts } from "./fixture";

function text(facts: StatusFacts, model?: StatusLineSegmentOptions["model"]): string | undefined {
	const settings = effectiveStatusSettings({
		preset: "custom",
		sessionAccent: false,
		segmentOptions: { model: { showThinkingLevel: false, ...model } },
	});
	return segmentView("model", facts, settings)
		?.spans.map(part => part.t)
		.join("");
}

const opus: StatusFacts = {
	...corpusStatusFacts(),
	model: { id: "claude-opus-4-8", name: "Claude Opus 4.8", provider: "anthropic", thinking: true },
};

const gateway: StatusFacts = {
	...corpusStatusFacts(),
	model: { id: "google/gemini-3.7-flash", name: "Gemini 3.7 Flash", provider: "openrouter", thinking: false },
};

describe("status line model segment", () => {
	const bare: StatusFacts = { ...opus, model: { id: "claude-opus-4-8", name: "Claude Opus 4.8", thinking: true } };
	const unnamed: StatusFacts = { ...opus, model: { id: "glm-5", name: "glm-5", thinking: false } };
	const custom: StatusFacts = {
		...opus,
		model: { id: "glm-5", name: "GLM-5", provider: "my_Custom", thinking: false },
	};
	it.each([
		[opus, {}, "Opus 4.8"],
		[opus, { showProvider: true }, "Anthropic/Opus 4.8"],
		[opus, { display: "id" }, "claude-opus-4-8"],
		[gateway, { display: "id", showProvider: true }, "openrouter/google/gemini-3.7-flash"],
		[opus, { display: "full" }, "claude-opus-4-8 (Opus 4.8)"],
		[opus, { display: "full", showProvider: true }, "anthropic/claude-opus-4-8 (Opus 4.8)"],
		[unnamed, { display: "full" }, "glm-5"],
		[gateway, { display: "id", showProvider: true, maxLength: 20 }, "openrouter/google/g…"],
		[opus, { maxLength: 20 }, "Opus 4.8"],
		[bare, { showProvider: true }, "Opus 4.8"],
		[custom, { showProvider: true }, "my_Custom/GLM-5"],
	] as const)("formats model labels (%#)", (facts, options, expected) => {
		expect(text(facts, options)).toBe(expected);
	});

	it("marks blocked priority in the model status, then clears the icon when priority is off", () => {
		const settings = effectiveStatusSettings({ sessionAccent: false });
		const icon = ` ${currentTheme().symbols.icon("fast")}`;
		const blocked = segmentView("model", { ...opus, fastBlocked: true }, settings);
		expect(blocked?.spans).toContainEqual({ t: icon, s: "error" });
		expect(segmentView("model", opus, settings)?.spans.map(part => part.t)).not.toContain(icon);
	});

	const dirty: StatusFacts = {
		...opus,
		model: { id: "claude\nopus\t4-8", name: "Claude Opus 4.8", provider: "anthropic", thinking: false },
	};
	const id = { display: "id", showProvider: true } as const;
	it.each([
		[{ ...opus, fastTier: "priority" }, {}, "Opus 4.8 >>"],
		[{ ...opus, fastBlocked: true }, {}, "Opus 4.8 >>"],
		[{ ...opus, fastTier: "ultrafast" }, {}, "Opus 4.8 >>>"],
		[dirty, id, "anthropic/claude opus 4-8"],
	] as const)("renders the model label %p on one terminal row", (facts, options, expected) => {
		const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: ["model"],
			rightSegments: [],
			segmentOptions: { model: { ...options, showThinkingLevel: false } },
		};
		createRoot(dispose => {
			try {
				const { preview } = createStatusLine({
					settings: () => settings,
					facts: () => facts,
					placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				});
				const rows = paintNode(env, preview(undefined), 80).rows.map(row => Bun.stripANSI(row).trim());
				expect(rows).toHaveLength(1);
				expect(rows[0]).toEndWith(expected);
			} finally {
				dispose();
			}
		});
	});
});
