import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTuiMaxInlineImages } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { useModeHarness } from "./helpers/tcodingagen19";

/** `tui.maxInlineImages` bounds the terminal's live inline images; 0 lifts the bound (#20843). */
describe("InteractiveMode tui.maxInlineImages", () => {
	const h = useModeHarness({ session: () => ({ settings: Settings.isolated({ "tui.maxInlineImages": 2 }) }) });

	it("applies the configured budget at startup and follows live changes", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const images = h.mode.shell.host!.driver.images;
		expect(images.budget).toBe(2);

		cfgTuiMaxInlineImages.override(h.session.settings, 0);
		// Live settings listeners run coalesced on the next microtask.
		await Promise.resolve();
		expect(images.budget).toBe(0);
	});
});
