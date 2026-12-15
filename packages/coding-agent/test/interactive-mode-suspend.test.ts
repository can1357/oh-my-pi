import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { createModeHarness } from "./helpers/tcodingagen19";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("InteractiveMode.suspend", () => {
	it("re-enables enhanced paste and clears title handoff when still running", async () => {
		const h = await createModeHarness({
			startTerminal: true,
			terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			const pasteSpy = vi.spyOn(InputController.prototype, "enableEnhancedPaste");
			const handoffSpy = vi.spyOn(titleGenerator, "setTerminalTitleHandoff");
			pasteSpy.mockClear();
			handoffSpy.mockClear();

			const result = await h.mode.suspend(async () => "ok");

			expect(result).toBe("ok");
			expect(handoffSpy.mock.calls).toEqual([[true], [false]]);
			expect(pasteSpy).toHaveBeenCalledTimes(1);
		} finally {
			await h.dispose();
		}
	});

	it("does not re-enable enhanced paste when stopped mid-suspend while still clearing title handoff", async () => {
		const h = await createModeHarness({
			startTerminal: true,
			terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			const pasteSpy = vi.spyOn(InputController.prototype, "enableEnhancedPaste");
			const handoffSpy = vi.spyOn(titleGenerator, "setTerminalTitleHandoff");
			pasteSpy.mockClear();
			handoffSpy.mockClear();

			await h.mode.suspend(async () => {
				h.mode.stop();
			});

			expect(handoffSpy.mock.calls).toEqual([[true], [false]]);
			expect(pasteSpy).not.toHaveBeenCalled();
		} finally {
			await h.dispose();
		}
	});
});
