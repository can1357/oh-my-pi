import { afterEach, expect, test, vi } from "bun:test";
import * as natives from "@oh-my-pi/pi-natives";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";

afterEach(() => {
	vi.restoreAllMocks();
});

test("a host-route call hands the native peer the configured devices and microphone processing", async () => {
	const peerOptions: unknown[] = [];
	// bun types a class export's spy implementation as `never`; a plain constructible function suffices.
	const peerSpy = vi.spyOn(natives, "LiveWebRtcPeer") as unknown as {
		mockImplementation(implementation: (...args: unknown[]) => object): void;
	};
	peerSpy.mockImplementation(function (
		_onEvent: unknown,
		_onLevels: unknown,
		_onFailure: unknown,
		_onMute: unknown,
		options: unknown,
	) {
		peerOptions.push(options);
		return { createOffer: async () => "v=0 offer", close: async () => {}, stats: () => ({}), setMuted: () => {} };
	});
	const controller = new LiveSessionController({
		session: {
			// No Codex login: the call stops right after the peer made its offer.
			modelRegistry: { authStorage: { oauth: { access: async () => undefined } } },
			model: { provider: "openai-codex" },
			settings: Settings.isolated({
				"live.provider": "codex",
				"live.inputDevice": "usb-mic",
				"live.outputDevice": "desk-speakers",
				"live.noiseSuppression": false,
			}),
			sessionId: "s1",
			messages: [],
			sessionManager: { appendCustomEntry: () => "" },
			subscribe: () => () => {},
		} as unknown as LiveSessionControllerOptions["session"],
		extractAssistantText: () => "",
		// No remote viewers: the call takes the host route, with the devices the settings name.
		remoteAudio: {
			state: () => ({ endpoints: [] }),
			offer: async () => "",
			answer: async () => {},
			mute: async () => {},
			close: async () => {},
		},
		hostDevices: () => ({
			inputs: [{ id: "usb-mic", name: "USB Microphone", isDefault: false }],
			outputs: [{ id: "desk-speakers", name: "Desk Speakers", isDefault: false }],
		}),
		callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
	});

	await expect(controller.start()).rejects.toThrow("No Codex OAuth credential");
	expect(peerOptions).toEqual([
		{
			inputDeviceId: "usb-mic",
			outputDeviceId: "desk-speakers",
			echoCancellation: true,
			noiseSuppression: false,
			autoGain: true,
			audioDumpDir: undefined,
		},
	]);
});
