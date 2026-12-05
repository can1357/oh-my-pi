import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { CleanseCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/cleanse-command-controller";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import * as terminalLaunch from "../src/subprocess/terminal-launch";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode fork placement bridge", () => {
	const h = useModeHarness({ session: () => ({ settings: Settings.isolated({ "compaction.enabled": false }) }) });

	it.each([
		["an in-place fork tears down", undefined, null, 1],
		["a pane fork keeps", "pane", null, 0],
		["a bare Rex fork keeps", undefined, "rex", 0],
	] as const)("%s the current session's side controllers", async (_label, placement, host, disposals) => {
		vi.spyOn(terminalLaunch, "detectTerminalLaunchMultiplexer").mockReturnValue(host);
		const disposers = [BtwController, OmfgController, CleanseCommandController].map(controller =>
			vi.spyOn(controller.prototype, "dispose"),
		);
		vi.spyOn(CommandController.prototype, "handleForkCommand").mockResolvedValue();

		await h.mode.handleForkCommand(placement);

		for (const dispose of disposers) expect(dispose).toHaveBeenCalledTimes(disposals);
	});
});
