import { describe, expect, it, vi } from "bun:test";
import * as tty from "node:tty";
import * as parentWatchdog from "@oh-my-pi/pi-coding-agent/subprocess/parent-watchdog";
import { useModeHarness } from "./helpers/tcodingagen19";

/**
 * The terminal's parent watchdog is armed once per process, by `runInteractiveMode` (main.ts).
 * `init` runs again after `stop`, and `omp render` and tests build modes in processes that are
 * not the terminal's, so `init` arms none, even when the process's descriptors are terminals.
 */
describe("InteractiveMode parent watchdog", () => {
	const h = useModeHarness();

	it("is not armed by init, even on a terminal", async () => {
		vi.spyOn(tty, "isatty").mockReturnValue(true);
		const start = vi.spyOn(parentWatchdog, "startParentWatchdog").mockImplementation(() => {});
		await h.mode.init();
		expect(start).not.toHaveBeenCalled();
	});
});
