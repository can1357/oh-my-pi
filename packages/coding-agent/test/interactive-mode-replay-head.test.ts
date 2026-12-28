import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { useModeHarness } from "./helpers/tcodingagen19";

/**
 * A rewind (or `/tree` jump) replays the transcript and clears terminal history. The welcome card
 * and the header lines under it are not session messages, so the replay must keep them on top
 * instead of dropping them with the old transcript.
 */
describe("InteractiveMode transcript replay", () => {
	const h = useModeHarness({
		terminal: { rows: 60, version: "9.9.9", settings: Settings.isolated({ "startup.quiet": false }) },
	});

	it("keeps the welcome card and config warnings above a history-clearing replay", async () => {
		const { session, term } = h;
		session.configWarnings.push("theme.dark names a missing theme");
		const mode = new InteractiveMode(session, "9.9.9", undefined, undefined, undefined, undefined, term.frame);
		try {
			await mode.init();
			session.sessionManager.appendMessage({ role: "user", content: "kept prompt", timestamp: Date.now() });
			await mode.renderInitialMessages({ clearTerminalHistory: true });
			await term.settle();
		} finally {
			mode.stop();
		}

		const shown = term.text();
		const welcome = shown.indexOf("v9.9.9");
		const warning = shown.indexOf("Warning: theme.dark names a missing theme");
		expect(welcome).toBeGreaterThanOrEqual(0);
		expect(warning).toBeGreaterThan(welcome);
		expect(shown.indexOf("kept prompt")).toBeGreaterThan(warning);
	});
});
