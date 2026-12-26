import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { CleanseCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/cleanse-command-controller";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode fork placement bridge", () => {
	const h = useModeHarness({ session: () => ({ settings: Settings.isolated({ "compaction.enabled": false }) }) });

	it("finishes side-request teardown before an idle handoff fork", async () => {
		const disposing = Promise.withResolvers<void>();
		const btw = vi.spyOn(BtwController.prototype, "dispose").mockReturnValueOnce(disposing.promise);
		const other = [OmfgController, CleanseCommandController].map(controller =>
			vi.spyOn(controller.prototype, "dispose"),
		);
		const fork = vi.spyOn(CommandController.prototype, "forkInPlace").mockResolvedValue(true);
		const result = h.mode.forkForHandoff();
		expect(btw).toHaveBeenCalledTimes(1);
		expect(fork).not.toHaveBeenCalled();
		disposing.resolve();
		expect(await result).toBe(true);
		for (const dispose of other) expect(dispose).toHaveBeenCalledTimes(1);
		expect(fork).toHaveBeenCalledWith({ requireIdle: true });
	});

	it.each([
		["an in-place fork tears down", undefined, 1],
		["a pane fork keeps", "pane", 0],
	] as const)("%s the current session's side controllers", async (_label, placement, disposals) => {
		const disposers = [BtwController, OmfgController, CleanseCommandController].map(controller =>
			vi.spyOn(controller.prototype, "dispose"),
		);
		vi.spyOn(CommandController.prototype, "handleForkCommand").mockResolvedValue();

		await h.mode.handleForkCommand(placement);

		for (const dispose of disposers) expect(dispose).toHaveBeenCalledTimes(disposals);
	});
});
