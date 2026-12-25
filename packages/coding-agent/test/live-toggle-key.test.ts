import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { KeybindingsConfig } from "@oh-my-pi/pi-coding-agent/config/keybindings/config-file";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { LiveTransport } from "@oh-my-pi/pi-coding-agent/live/transport";
import { buildHotkeysMarkdown } from "@oh-my-pi/pi-coding-agent/ui/keys/hotkeys";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { PowerAssertion } from "@oh-my-pi/pi-natives";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("live voice key", () => {
	const extensionShortcut = vi.fn();
	const runtime = new ExtensionRuntime();
	let extension: Extension;
	const h = useModeHarness({
		terminal: { columns: 80, rows: 24 },
		settingsOverrides: { "git.enabled": false },
		setup: async ({ dir }) => {
			extension = await loadExtensionFromFactory(
				pi => pi.registerShortcut("ctrl+l", { handler: extensionShortcut }),
				dir,
				new EventBus(),
				runtime,
				"ctrl-l-extension",
			);
		},
		session: ({ dir, sessionManager, modelRegistry }) => ({
			settings: Settings.isolated({ "live.endpoint": "http://127.0.0.1:9/v1" }),
			extensionRunner: new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
		}),
	});

	beforeEach(() => {
		extensionShortcut.mockClear();
		vi.spyOn(PowerAssertion, "start").mockImplementation(() => {
			throw new Error("no power assertion in tests");
		});
	});
	afterEach(() => vi.restoreAllMocks());

	/** Start the mode with `bindings` as the user keymap; returns the spy counting the calls placed. */
	async function start(bindings: KeybindingsConfig = {}) {
		vi.spyOn(KeybindingsManager, "create").mockReturnValue(KeybindingsManager.inMemory(bindings));
		const connect = vi.spyOn(LiveTransport.prototype, "connect").mockResolvedValue(undefined);
		// init() defers startup work that ends with the model-connection prewarm: let it land first.
		const startupRan = Promise.withResolvers<void>();
		vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		await startupRan.promise;
		await h.term.settle();
		return connect;
	}

	const inCall = () => h.term.screen().some(row => row.includes("⎋ end"));

	async function runLiveCommand(): Promise<void> {
		h.term.type("/live");
		await h.term.settle();
		h.term.press("enter");
		await h.term.waitFor(inCall);
	}

	it("places no call on Ctrl+L by default, while /live places one", async () => {
		const connect = await start();
		h.term.press("ctrl+l");
		await h.term.settle();
		expect(inCall()).toBe(false);
		expect(h.mode.composer.text()).toBe("");
		expect(connect).not.toHaveBeenCalled();
		expect(extensionShortcut).not.toHaveBeenCalled();

		await runLiveCommand();
		await h.term.waitFor(() => connect.mock.calls.length === 1);
		h.term.press("escape");
		await h.term.waitFor(() => !inCall());
	});

	it("starts and stops a call on Ctrl+L once assigned, ahead of an extension shortcut", async () => {
		const connect = await start({ "app.live.toggle": "ctrl+l" });
		h.term.press("ctrl+l");
		await h.term.waitFor(inCall);
		await h.term.waitFor(() => connect.mock.calls.length === 1);
		h.term.press("ctrl+l");
		await h.term.waitFor(() => !inCall());
		await h.term.settle();

		await runLiveCommand();
		await h.term.waitFor(() => connect.mock.calls.length === 2);
		h.term.press("escape");
		await h.term.waitFor(() => !inCall());
		expect(extensionShortcut).not.toHaveBeenCalled();
	});

	it("keeps an action remapped to Ctrl+L ahead of an extension shortcut", async () => {
		await start({ "app.history.search": "ctrl+l" });
		const search = vi.spyOn(h.mode, "showHistorySearch").mockImplementation(() => {});
		h.term.press("ctrl+l");
		await h.term.settle();
		expect(search).toHaveBeenCalledTimes(1);
		expect(extensionShortcut).not.toHaveBeenCalled();
	});
});

it("lists the live voice key in /hotkeys only when one is assigned", () => {
	expect(buildHotkeysMarkdown(KeybindingsManager.inMemory())).not.toContain("live voice");
	expect(buildHotkeysMarkdown(KeybindingsManager.inMemory({ "app.live.toggle": "f8" }))).toContain(
		"| `F8` | Start/stop live voice mode (/live) |",
	);
});
