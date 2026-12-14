import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/messages";
import { printRows } from "../../../src/ui/print-rows";
import { setThinkingFaint } from "../../../src/ui/styles/messages/thinking-faint";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
} from "../../../src/ui/transcript/messages/assistant-message";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const DARK = loadThemeSync("dark");
const LIGHT = loadThemeSync("light");
const FAINT = "\x1b[2m";
const WIDTH = 120;
const THINKING = { type: "thinking", thinking: "private reasoning" } as const;
const ANSWER = { type: "text", text: "Visible answer" } as const;

const message = (content: AssistantMessage["content"]) => assistantMessage(content, { timestamp: Date.now() });

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	setThinkingFaint(false);
});
afterEach(() => {
	resetSettingsForTest();
	setThinkingFaint(false);
	setCurrentTheme(restoreTheme);
});

/** Raw painted rows of a settled assistant block. */
function settledRows(content: AssistantMessage["content"], theme: ResolvedTheme): string[] {
	setCurrentTheme(theme);
	const model: AssistantMessageModel = {
		message: signal(message(content)),
		finalized: signal(true),
		hideThinking: signal(false),
	};
	return printRows(() => AssistantMessageBlock({ model }), WIDTH);
}

/** Raw rows of a live block showing the hidden-thinking pulse. */
function pulseRows(theme: ResolvedTheme): string[] {
	const value = signal<AssistantMessage | undefined>(message([THINKING]));
	const model: AssistantMessageModel = {
		message: value,
		transient: signal(true),
		finalized: signal(false),
		hideThinking: signal(true),
	};
	const term = createTestTerminal(() => ({ main: AssistantMessageBlock({ model }) }), {
		columns: WIDTH,
		rows: 40,
		theme,
	});
	try {
		term.render();
		return [...term.rows()];
	} finally {
		term.dispose();
	}
}

function plainRows(rows: readonly string[]): string[] {
	return rows.map(row => Bun.stripANSI(row).trimEnd());
}

describe("assistant thinking faint painting", () => {
	it("adds SGR 2 to thinking prose and the hidden-thinking pulse on dark themes, never to the answer", () => {
		setThinkingFaint(true);
		const prose = settledRows([THINKING, ANSWER], DARK);
		const thinkingRow = prose.findIndex(row => Bun.stripANSI(row).includes("private reasoning"));
		const answerRow = prose.findIndex(row => Bun.stripANSI(row).includes("Visible answer"));
		expect(thinkingRow).toBeGreaterThanOrEqual(0);
		expect(answerRow).toBeGreaterThanOrEqual(0);
		expect(prose[thinkingRow]).toContain(FAINT);
		expect(prose[answerRow]).not.toContain(FAINT);

		const pulse = pulseRows(DARK);
		const pulseRow = pulse.findIndex(row => Bun.stripANSI(row).includes("Thinking"));
		expect(pulseRow).toBeGreaterThanOrEqual(0);
		expect(pulse[pulseRow]).toContain(FAINT);
	});

	it("leaves bytes unchanged by default", () => {
		const prose = settledRows([THINKING, ANSWER], DARK);
		expect(plainRows(prose).some(row => row.includes("private reasoning"))).toBe(true);
		expect(prose.some(row => row.includes(FAINT))).toBe(false);

		const pulse = pulseRows(DARK);
		expect(plainRows(pulse).some(row => row.includes("Thinking"))).toBe(true);
		expect(pulse.some(row => row.includes(FAINT))).toBe(false);
	});

	it("never adds SGR 2 on light themes even when enabled", () => {
		setThinkingFaint(true);
		const prose = settledRows([THINKING, ANSWER], LIGHT);
		expect(plainRows(prose).some(row => row.includes("private reasoning"))).toBe(true);
		expect(prose.some(row => row.includes(FAINT))).toBe(false);

		const pulse = pulseRows(LIGHT);
		expect(plainRows(pulse).some(row => row.includes("Thinking"))).toBe(true);
		expect(pulse.some(row => row.includes(FAINT))).toBe(false);
	});
});
