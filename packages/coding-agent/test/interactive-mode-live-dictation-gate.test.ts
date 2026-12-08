import { describe, expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/live-command-controller";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt";
import { cfgSttEnabled } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { nativeShell } from "./helpers/native-shell";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode live mode vs. composer dictation", () => {
	const h = useModeHarness({ setup: () => cfgSttEnabled.override(settings, true) });

	it("refuses live mode while a microphone click is still loading the recognizer", async () => {
		const pendingStart = Promise.withResolvers<void>();
		// The controller stays `idle` until the recognizer finishes loading.
		vi.spyOn(STTController.prototype, "start").mockReturnValue(pendingStart.promise);
		const liveCommand = vi.spyOn(LiveCommandController.prototype, "handleCommand").mockResolvedValue(undefined);
		const showWarning = vi.spyOn(h.mode, "showWarning").mockImplementation(() => {});

		await h.mode.handleLiveCommand();
		expect(liveCommand).toHaveBeenCalledTimes(1);

		await using ui = await nativeShell(h.mode.shell);
		ui.click("row", "dictation");
		await h.mode.handleLiveCommand();

		expect(liveCommand).toHaveBeenCalledTimes(1);
		expect(showWarning).toHaveBeenCalledWith("Finish the current speech-to-text capture before starting live mode.");
		pendingStart.resolve();
	});
});
