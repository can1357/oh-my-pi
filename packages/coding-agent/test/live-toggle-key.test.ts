import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import { buildHotkeysMarkdown } from "@oh-my-pi/pi-coding-agent/ui/keys/hotkeys";
import { PowerAssertion } from "@oh-my-pi/pi-natives";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("live voice key", () => {
	const h = useModeHarness({
		terminal: { columns: 80, rows: 24 },
		settingsOverrides: { "git.enabled": false },
		session: () => ({ settings: Settings.isolated({ "live.endpoint": "http://127.0.0.1:9/v1" }) }),
	});
	/** Host audio of every call placed: an entry is an opened microphone. */
	let microphones: LiveTransportOptions["hostAudio"][];

	beforeEach(async () => {
		microphones = [];
		vi.spyOn(PowerAssertion, "start").mockImplementation(() => {
			throw new Error("no power assertion in tests");
		});
		// bun types a class export's spy implementation as `never`; a constructible stand-in suffices.
		const transport = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
			mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
		};
		transport.mockImplementation(function (options: LiveTransportOptions) {
			microphones.push(options.hostAudio);
			return {
				connect: async () => {},
				setMuted: async () => {},
				send: async () => {},
				close: async () => {},
			};
		});
		// init() defers startup work that ends with the model-connection prewarm: let it land first.
		const startupRan = Promise.withResolvers<void>();
		vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		await startupRan.promise;
		await h.term.settle();
	});
	afterEach(() => vi.restoreAllMocks());

	const inCall = () => h.term.screen().some(row => row.includes("⎋ end"));

	async function runLiveCommand(): Promise<void> {
		h.term.type("/live");
		await h.term.settle();
		h.term.press("enter");
		await h.term.waitFor(inCall);
		await h.term.waitFor(() => microphones.length > 0);
	}

	it("opens no microphone on Ctrl+L by default, while /live starts a call", async () => {
		h.term.press("ctrl+l");
		await h.term.settle();
		expect(inCall()).toBe(false);
		expect(h.mode.composer.text()).toBe("");
		expect(microphones).toEqual([]);

		await runLiveCommand();
		expect(microphones).toHaveLength(1);
		expect(microphones[0]).toBeDefined();
		h.term.press("escape");
		await h.term.waitFor(() => !inCall());
	});

	it("starts and stops a call on Ctrl+L once assigned, and /live still starts one", async () => {
		h.mode.keybindings.setUserBindings({ "app.live.toggle": "ctrl+l" });
		h.term.press("ctrl+l");
		await h.term.waitFor(inCall);
		await h.term.waitFor(() => microphones.length > 0);
		expect(microphones[0]).toBeDefined();
		h.term.press("ctrl+l");
		await h.term.waitFor(() => !inCall());
		await h.term.settle();

		await runLiveCommand();
		expect(microphones).toHaveLength(2);
		h.term.press("escape");
		await h.term.waitFor(() => !inCall());
	});
});

it("lists the live voice key in /hotkeys only when one is assigned", () => {
	expect(buildHotkeysMarkdown(KeybindingsManager.inMemory())).not.toContain("live voice");
	expect(buildHotkeysMarkdown(KeybindingsManager.inMemory({ "app.live.toggle": "f8" }))).toContain(
		"| `F8` | Start/stop live voice mode (/live) |",
	);
});
