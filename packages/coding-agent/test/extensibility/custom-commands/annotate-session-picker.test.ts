import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRender, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionCustomFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { selectSessionTextReviewSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/text-source";
import type { CustomCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { extensionOutput, extensionTheme, singleNode } from "../../../src/ui/extensions/render-output";

const HOST: ExtensionUiHost = { requestRender() {}, size: () => ({ columns: 120, rows: 40 }), suspend: run => run() };

/** A finished assistant reply whose request was retried, so its settled request note has text. */
function retriedReply(): SessionMessageEntry {
	return {
		type: "message",
		id: "assistant-1",
		parentId: null,
		timestamp: "2026-12-20T00:00:00.000Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "annotate me" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			providerRetries: [{ at: 1_800_000_000_000, attempt: 1, maxAttempts: 11, status: 529, delayMs: 8_000 }],
			timestamp: 2,
		} as unknown as AgentMessage,
	};
}

/**
 * Open the session picker through the command's real `ui.custom` path, paint the picker, and return its
 * plain-text screen. The picker is then dismissed so the selection promise settles.
 */
async function pickerScreen(settings: Settings): Promise<string> {
	let screen = "";
	const ctx = {
		hasUI: true,
		cwd: "/workspace",
		sessionManager: {
			getBranch: () => [retriedReply()],
			getCwd: () => "/workspace",
			getSessionId: () => "session-1",
			getArtifactsDir: () => null,
		},
		ui: {
			notify: () => undefined,
			custom: async <T>(factory: ExtensionCustomFactory<T>): Promise<T> => {
				const done = (_result: T): void => {};
				const output: ExtensionRender = await factory(
					HOST,
					extensionTheme(currentTheme()),
					KeybindingsManager.inMemory(),
					done as never,
				);
				const adapted = extensionOutput(output);
				if (adapted === undefined) throw new Error("picker drew nothing");
				const node = singleNode(adapted);
				const term = createTestTerminal(() => ({ layer: node }), { columns: 120, rows: 40 });
				try {
					term.render();
					screen = term.screen().join("\n");
				} finally {
					term.dispose();
				}
				return undefined as T;
			},
		},
	} as unknown as CustomCommandContext;

	await withActiveSettings(settings, () => selectSessionTextReviewSource(ctx));
	return screen;
}

describe("/annotate session picker request warnings", () => {
	it("shows the settled request note when display.requestWarnings is enabled", async () => {
		const settings = Settings.isolated({ "display.requestWarnings": true });
		expect(await pickerScreen(settings)).toContain("1 provider retry (529)");
	});

	it("hides the settled request note when display.requestWarnings is disabled", async () => {
		const settings = Settings.isolated({ "display.requestWarnings": false });
		expect(await pickerScreen(settings)).not.toContain("provider retry");
	});
});
