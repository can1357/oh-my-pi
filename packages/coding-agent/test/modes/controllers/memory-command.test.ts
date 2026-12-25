import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";

describe("CommandController /memory stats and /memory diagnose", () => {
	it.each([
		["off", "/memory stats", "Memory backend is off — there is nothing to show."],
		["off", "/memory diagnose", "Memory backend is off — there is nothing to show."],
		["local", "/memory stats", "Memory stats is not available for the local backend."],
	])("backend %p: %s warns %p", async (backend, command, warning) => {
		const showWarning = vi.fn();
		const session = {
			settings: Settings.isolated({ "memory.backend": backend }),
			sessionManager: { getCwd: () => "/tmp/project" },
		};
		const ctx = { commandSession: () => session, showWarning } as unknown as InteractiveModeContext;
		await new CommandController(ctx).handleMemoryCommand(command);
		expect(showWarning).toHaveBeenCalledWith(warning);
	});
});
