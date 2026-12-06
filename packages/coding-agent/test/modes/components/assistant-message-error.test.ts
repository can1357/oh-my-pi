import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/messages";
import { printRows } from "../../../src/ui/print-rows";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
} from "../../../src/ui/transcript/messages/assistant-message";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterEach(() => resetSettingsForTest());

const WIDTH = 120;
const THINKING = { type: "thinking", thinking: "private reasoning", duration: 8_000 } as const;
const ANSWER = { type: "text", text: "Visible answer" } as const;

/**
 * The in-flight streaming partial always carries stopReason "stop" (proxy.ts seeds it), so
 * "still streaming" is keyed off the block not yet being finalized.
 */
const message = (content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}) =>
	assistantMessage(content, { timestamp: Date.now(), ...extra });

/** A settled assistant block's plain rows. */
function settledLines(value: AssistantMessage, hideThinking = false): string[] {
	const model: AssistantMessageModel = {
		message: signal(value),
		finalized: signal(true),
		hideThinking: signal(hideThinking),
	};
	return printRows(() => AssistantMessageBlock({ model }), WIDTH).map(line => Bun.stripANSI(line).trimEnd());
}

describe("assistant message block error rendering", () => {
	// A proxy 502 returns its own HTML page as the body; AnthropicApiError folds that whole
	// document into `errorMessage`. Reprinting every line floods scrollback with its blank lines.
	it("renders a multi-line HTML error body without the blank-line flood, clamped and wrapped", () => {
		const body = Array.from({ length: 25 }, (_, i) => `marker-${i} <div>content</div>`).join("\n\n");
		const lines = settledLines(message([], { stopReason: "error", errorMessage: `${"x".repeat(300)}\n\n${body}` }));
		let run = 0;
		for (const line of lines) {
			run = line === "" ? run + 1 : 0;
			expect(run).toBeLessThanOrEqual(1);
		}
		expect(lines.length).toBeLessThan(15);
		// MAX_TRANSCRIPT_ERROR_ROWS is 8 and the wrapped long line spends several: only early markers survive.
		expect(lines.filter(line => line.includes("marker-")).length).toBeLessThanOrEqual(7);
		expect(lines.some(line => line.includes("marker-0"))).toBe(true);
		expect(lines.some(line => line.includes("marker-24"))).toBe(false);
		// Every row fits, and the 300-char line wraps fully readable rather than ending in an ellipsis.
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(WIDTH);
		const kept = lines.filter(line => !line.includes("more lines"));
		expect((kept.join("").match(/x/g) ?? []).length).toBe(300);
		expect(kept.some(line => line.includes("…"))).toBe(false);
	});

	it("renders a short single-line error unchanged", () => {
		const lines = settledLines(message([], { stopReason: "error", errorMessage: "overloaded_error: Overloaded" }));
		expect(lines.some(line => line.includes("Error: overloaded_error: Overloaded"))).toBe(true);
	});
});

it.each([
	[true, false],
	[false, true],
])("settled thinking with hideThinking=%p shows the reasoning: %p", (hide, shown) => {
	const text = settledLines(message([THINKING, ANSWER]), hide).join("\n");
	expect(text.includes("private reasoning")).toBe(shown);
	// The hidden row shows only the muted "Thought for 8s" placeholder; with the thinking
	// visible the terminal painter draws the md body alone, never the head label.
	expect(text.includes("Thought for 8s")).toBe(hide);
	expect(text).toContain("Visible answer");
});

describe("assistant message block streaming thinking pulse", () => {
	// First frame of the expanding/shrinking ✻ pulse; deterministic right after updateContent.
	const PULSE = "✻";

	/** A live (streaming) block on a terminal whose clock stays at 0. */
	function liveBlock(hideThinking = true) {
		const value = signal<AssistantMessage | undefined>(undefined);
		const finalized = signal(false);
		const reduceMotion = signal(false);
		const model: AssistantMessageModel = {
			message: value,
			transient: signal(true),
			finalized,
			hideThinking: signal(hideThinking),
		};
		const term = createTestTerminal(() => ({ main: AssistantMessageBlock({ model }) }), {
			columns: WIDTH,
			rows: 40,
			theme: loadThemeSync("dark"),
			reduceMotion,
		});
		const render = (content?: AssistantMessage["content"]) => {
			if (content) value.set(message(content));
			term.render();
			return term.screen().join("\n");
		};
		return { term, finalized, reduceMotion, value, render };
	}

	it.each([
		["shows a described pulse in place of hidden reasoning", [THINKING], true, true],
		["hides the pulse when thinking is visible", [THINKING], false, false],
		[
			"hides the pulse once a tool call streams",
			[THINKING, { type: "toolCall", id: "t1", name: "read", arguments: {} }],
			true,
			false,
		],
	] as const)("%s", (_, content, hide, pulse) => {
		const block = liveBlock(hide);
		try {
			const text = block.render([...content]);
			expect(text.includes(`${PULSE} Thinking`)).toBe(pulse);
			expect(text.includes("private reasoning")).toBe(!hide);
			// Never a bare glyph on its own row.
			expect(text.split("\n").some(line => /^[✻✼❉❊✺✹✸✶]$/.test(line.trim()))).toBe(false);
		} finally {
			block.term.dispose();
		}
	});

	it("holds the pulse on its first facet while motion is reduced (tui.motion: none)", () => {
		const block = liveBlock();
		try {
			block.reduceMotion.set(true);
			block.value.set(message([THINKING]));
			block.term.tick(5_000);
			expect(block.term.screen().join("\n")).toContain(`${PULSE} Thinking`);
		} finally {
			block.term.dispose();
		}
	});

	it("removes the pulse when the block is finalized", () => {
		const block = liveBlock();
		try {
			expect(block.render([THINKING])).toContain(PULSE);
			block.finalized.set(true);
			const text = block.render();
			expect(text).not.toContain(PULSE);
			expect(text).not.toContain("private reasoning");
		} finally {
			block.term.dispose();
		}
	});

	it("keeps the pulse across thinking deltas on a live block, then yields to text", () => {
		const block = liveBlock();
		try {
			expect(block.render([{ type: "thinking", thinking: "a" }])).toContain(PULSE);
			expect(block.render([{ type: "thinking", thinking: "ab" }])).toContain(PULSE);
			const text = block.render([{ type: "thinking", thinking: "abc" }, ANSWER]);
			expect(text).not.toContain(PULSE);
			expect(text).toContain("Visible answer");
		} finally {
			block.term.dispose();
		}
	});
});
