import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { SOFT_WRAP_START } from "@oh-my-pi/pi-tui/text/soft-wrap";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/messages";
import { ensureTheme } from "../../../src/ui/theme/service";
import { AssistantMessageBlock } from "../../../src/ui/transcript/messages/assistant-message";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function createAssistantMessage(markdown: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: markdown }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
});

describe("assistant message soft wraps", () => {
	it("repaints a settled message with soft-wrap marks once the host copies rows itself", () => {
		ensureTheme();
		const plain = staticEnvironment(currentTheme(), { now: 0, reduceMotion: true });
		const marking = staticEnvironment(currentTheme(), { now: 0, reduceMotion: true, softWraps: true });
		const message = createAssistantMessage("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu");
		createRoot(dispose => {
			try {
				const nodes = resolveChildren(() =>
					AssistantMessageBlock({ model: { message: signal(message), finalized: signal(true) } }),
				)();
				const paint = (env: typeof plain) => nodes.flatMap(node => renderBlock(node, 30, { env }).rows);

				const unmarked = paint(plain);
				expect(unmarked.length).toBeGreaterThan(1);
				expect(unmarked.some(row => row.includes(SOFT_WRAP_START))).toBe(false);
				expect(paint(marking).some(row => row.includes(SOFT_WRAP_START))).toBe(true);
				expect(paint(plain).some(row => row.includes(SOFT_WRAP_START))).toBe(false);
			} finally {
				dispose();
			}
		});
	});
});
