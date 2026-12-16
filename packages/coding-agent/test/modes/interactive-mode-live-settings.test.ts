import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import * as themeService from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";

import {
	cfgGitChildRepoDiscovery,
	cfgStatusLineContextLine,
	cfgStatusLineLeftSegments,
	cfgSymbolPreset,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgHideThinkingBlock, cfgProseOnlyThinking } from "@oh-my-pi/pi-coding-agent/session/settings";

describe("InteractiveMode live settings", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let reportGlyphProtocol: (supported: boolean) => void;
	let term: ModeTerminal;

	beforeAll(async () => {
		themeService.initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-live-ui-settings-");
		const settings = await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { "startup.quiet": true, "statusLine.preset": "custom" },
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		// The terminal's Glyph Protocol reply arrives as a driver capability change.
		term = createModeTerminal();
		await term.start();
		const driver = term.frame.shell.host!.driver;
		const capabilities = driver.capabilities;
		let glyphs = false;
		Object.defineProperty(driver, "capabilities", { configurable: true, get: () => ({ ...capabilities, glyphs }) });
		const listeners: (() => void)[] = [];
		vi.spyOn(driver, "onCapabilities").mockImplementation(listener => {
			const notify = () => listener(driver.capabilities);
			listeners.push(notify);
			return () => listeners.splice(listeners.indexOf(notify), 1);
		});
		reportGlyphProtocol = supported => {
			glyphs = supported;
			for (const notify of listeners) notify();
		};
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		await mode.init({ suppressWelcomeIntro: true });
	});

	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
		await themeService.setSymbolPreset("unicode");
		vi.restoreAllMocks();
	});

	it("applies status-line and thinking-visibility changes made outside the settings panel", async () => {
		cfgStatusLineLeftSegments.set(session.settings, ["time", "model"]);
		cfgStatusLineContextLine.set(session.settings, "off");
		cfgHideThinkingBlock.set(session.settings, true);
		await Promise.resolve();

		const effective = mode.statusLine.settings();
		expect(effective.leftSegments).toEqual(["time", "model"]);
		expect(effective.contextLine).toBe("off");
		expect(mode.hideThinkingBlock).toBe(true);
	});

	it("invalidates the idle checkout on both child discovery transitions", async () => {
		const invalidate = vi.spyOn(mode.statusLine, "invalidateVcs");
		cfgGitChildRepoDiscovery.set(session.settings, false);
		await Promise.resolve();
		expect(invalidate).toHaveBeenCalledTimes(1);
		cfgGitChildRepoDiscovery.set(session.settings, true);
		await Promise.resolve();
		expect(invalidate).toHaveBeenCalledTimes(2);
	});

	it("coalesces restored agent registrations and renders their final state", async () => {
		const sync = vi.spyOn(mode, "syncRunningSubagentBadge");
		const badge = vi.spyOn(mode.statusLine, "setRunningSubagents");
		const registry = AgentRegistry.global();
		const ids = Array.from({ length: 100 }, (_, index) => `restore-burst-${index}`);
		vi.useFakeTimers();
		try {
			for (const id of ids) {
				registry.register({ id, displayName: id, kind: "sub", session: null, status: "running" });
			}
			expect(sync).not.toHaveBeenCalled();
			vi.advanceTimersByTime(100);
			expect(sync).toHaveBeenCalledTimes(1);
			expect(badge.mock.calls.at(-1)?.[0]).toEqual(expect.arrayContaining(ids));
			for (const id of ids) registry.unregister(id);
			vi.advanceTimersByTime(100);
			expect(sync).toHaveBeenCalledTimes(2);
			expect(badge.mock.calls.at(-1)?.[0].some(id => ids.includes(id))).toBe(false);
		} finally {
			vi.useRealTimers();
			for (const id of ids) registry.unregister(id);
		}
	});

	it.each([
		[true, "unicode"],
		[false, "nerd"],
	] as const)(
		"honors explicit symbol preference after Glyph Protocol confirmation (%s)",
		async (explicit, expected) => {
			if (explicit) cfgSymbolPreset.set(session.settings, "unicode");
			await themeService.setSymbolPreset("unicode");
			reportGlyphProtocol(true);
			expect(themeService.getThemePreferences().symbolPreset).toBe(expected);
			if (explicit) expect(currentTheme().symbols.preset).toBe("unicode");
		},
	);

	it("routes /settings hide-thinking changes through the shared display resync", async () => {
		// /settings regression: the branch must run the exact same propagation as
		// the Ctrl+T keybinding — reveal resync plus one history replay — so rows
		// already retired from the viewport are re-rendered under the new
		// visibility (#10177).
		// Thinking on, so the raw preference flip below also flips the effective
		// visibility every block renders by — that is the #10177 path this
		// guards (a raw flip that leaves the effective value alone must skip the
		// replay; see the test below).
		session.setThinkingLevel(ThinkingLevel.High);
		await Promise.resolve();
		expect(mode.effectiveHideThinkingBlock).toBe(false);
		const replayHistory = vi.spyOn(mode.shell.host!, "replayHistory");

		cfgHideThinkingBlock.set(session.settings, true);
		await Promise.resolve();

		expect(mode.hideThinkingBlock).toBe(true);
		expect(replayHistory).toHaveBeenCalledTimes(1);
	});

	it("does not replay the terminal when a hide-thinking preference flip leaves visibility hidden", async () => {
		// Regression: an on-disk reload or programmatic update flipped the raw
		// hideThinkingBlock preference while thinking was off and the session had
		// produced no displayable reasoning, so effectiveHideThinkingBlock stayed
		// hidden on both sides of the update. The batch compared the raw
		// preference and replayed the whole terminal anyway — an avoidable
		// stall/flicker on a long transcript for a change nothing observes. The
		// preference must still persist; only the destructive replay must go away.
		session.setThinkingLevel(ThinkingLevel.Off);
		await Promise.resolve();
		expect(mode.effectiveHideThinkingBlock).toBe(true);
		const replayHistory = vi.spyOn(mode.shell.host!, "replayHistory");

		cfgHideThinkingBlock.set(session.settings, true);
		await Promise.resolve();
		expect(mode.hideThinkingBlock).toBe(true);

		// Same no-op in the other direction: the persisted preference flips back
		// while thinking is still hidden.
		cfgHideThinkingBlock.set(session.settings, false);
		await Promise.resolve();

		expect(mode.hideThinkingBlock).toBe(false);
		expect(cfgHideThinkingBlock.get(session.settings)).toBe(false);
		expect(replayHistory).not.toHaveBeenCalled();
	});

	it("does not replay the terminal when a prose-only preference update carries no change", async () => {
		// The proseOnlyThinking propagation is value-guarded against the mode's
		// cached field, but the batch below diffs on the listener's snapshot. The
		// two disagree whenever the mode's field already holds the value the
		// snapshot is landing on: the constructor resolves the setting when the
		// mode is built while the coalesced listener only subscribes later in
		// init(), so a settings layer resolving in between leaves the mode's
		// field ahead of the listener's snapshot. Such a batch must owe nothing —
		// in particular not a transcript rebuild for a change nothing observes.
		expect(mode.proseOnlyThinking).toBe(true);
		// Thinking must be visible for the flip to be observable at all: a hidden
		// thinking block renders no rows, so the prose mode changes nothing on
		// screen and owes no rebuild (see the test below).
		session.setThinkingLevel(ThinkingLevel.High);
		await Promise.resolve();
		expect(mode.effectiveHideThinkingBlock).toBe(false);
		const rebuildChat = vi.spyOn(mode, "rebuildChatFromMessages");
		const replayHistory = vi.spyOn(mode.shell.host!, "replayHistory");

		// A real flip establishes the one rebuild the change owes.
		cfgProseOnlyThinking.set(session.settings, false);
		await Promise.resolve();
		expect(mode.proseOnlyThinking).toBe(false);
		expect(rebuildChat).toHaveBeenCalledTimes(1);
		expect(replayHistory).not.toHaveBeenCalled();

		// The mode's field runs ahead of the listener's snapshot, so the batch below
		// diffs on the snapshot while the mode already renders the value it lands on.
		mode.proseOnlyThinking = true;
		cfgProseOnlyThinking.set(session.settings, true);
		await Promise.resolve();
		expect(mode.proseOnlyThinking).toBe(true);
		expect(cfgProseOnlyThinking.get(session.settings)).toBe(true);
		// Nothing observes a difference, so the batch owes nothing.
		expect(rebuildChat).toHaveBeenCalledTimes(1);
		expect(replayHistory).not.toHaveBeenCalled();
	});

	it("does not replay the terminal when a prose-only change lands while thinking is hidden", async () => {
		// A hidden thinking block renders no rows, so the prose mode changes
		// nothing on screen: it only decides how a block is formatted if it is
		// shown later. Rebuilding the transcript anyway clears and re-renders an
		// arbitrarily long transcript for a change nothing observes — the same
		// stall the adjacent effective-visibility guard avoids. The mode state
		// must still carry the new mode, but the destructive rebuild must wait
		// until thinking is visible.
		session.setThinkingLevel(ThinkingLevel.Off);
		await Promise.resolve();
		expect(mode.effectiveHideThinkingBlock).toBe(true);
		// A completed reply presented under the old mode carries that mode as a
		// plain snapshot the block re-reads when it repaints.
		const view = mode.presentAssistant({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "reasoning", thinkingSignature: "sig" },
				{ type: "text", text: "the answer" },
			],
			api: "openai-completions",
			provider: "test",
			model: "test-model",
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
		} as unknown as AssistantMessage);
		expect(view.model.proseOnlyThinking).toBe(true);
		const rebuildChat = vi.spyOn(mode, "rebuildChatFromMessages");
		const replayHistory = vi.spyOn(mode.shell.host!, "replayHistory");

		cfgProseOnlyThinking.set(session.settings, false);
		await Promise.resolve();

		// The preference lands on the mode...
		expect(mode.proseOnlyThinking).toBe(false);
		expect(cfgProseOnlyThinking.get(session.settings)).toBe(false);
		// ...and the presented reply's snapshot follows the new mode, so showing
		// the block later formats it the new way instead of the old one.
		expect(view.model.proseOnlyThinking).toBe(false);
		// ...but nothing is rebuilt for a change no row can show.
		expect(rebuildChat).not.toHaveBeenCalled();
		expect(replayHistory).not.toHaveBeenCalled();
	});
});
