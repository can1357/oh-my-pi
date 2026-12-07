import { beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { CleanseCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/cleanse-command-controller";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import * as terminalLaunch from "../src/subprocess/terminal-launch";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode fork placement bridge", () => {
	beforeEach(() => {
		vi.spyOn(terminalLaunch, "launchTerminal").mockImplementation(async ({ multiplexer, placement }) => ({
			multiplexer,
			placement,
		}));
	});

	const h = useModeHarness({ session: () => ({ settings: Settings.isolated({ "compaction.enabled": false }) }) });

	it.each([
		["an in-place fork tears down", undefined, null, 1],
		["a pane fork keeps", "pane", "tmux", 0],
		["a bare Rex fork keeps", undefined, "rex", 0],
	] as const)("%s the current session's side controllers", async (_label, placement, host, disposals) => {
		await h.session.sessionManager.ensureOnDisk();
		vi.spyOn(terminalLaunch, "detectTerminalLaunchMultiplexer").mockReturnValue(host);
		const disposers = [BtwController, OmfgController, CleanseCommandController].map(controller =>
			vi.spyOn(controller.prototype, "dispose"),
		);
		vi.spyOn(h.mode.session, "fork").mockResolvedValue(true);

		await h.mode.handleForkCommand(placement);

		expect(terminalLaunch.launchTerminal).toHaveBeenCalledTimes(host === null ? 0 : 1);
		for (const dispose of disposers) expect(dispose).toHaveBeenCalledTimes(disposals);
	});
});
