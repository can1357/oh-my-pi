import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgComputerEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { acpSlash } from "../helpers/codingagen-29";

function computer(enabled = false, available = true, extra: Record<string, unknown> = {}) {
	const settings = Settings.isolated({ "computer.enabled": enabled, ...extra });
	const h = acpSlash({
		settings,
		getEvalPreludes: () => (cfgComputerEnabled.get(settings) && available ? [{ name: "computer" }] : []),
		isFastModeEnabled: () => false,
		isUltrafastModeEnabled: () => false,
		isSlowModeEnabled: () => false,
	});
	return { ...h, enabled: () => cfgComputerEnabled.get(settings), settings };
}

describe("/computer slash command", () => {
	it.each([
		[false, true, "Computer use enabled for this session."],
		[true, false, "Computer use disabled for this session."],
	])("toggles a session from %p to %p without persisting", async (from, to, message) => {
		const h = computer(from);
		expect(await h.run("/computer")).toEqual({ consumed: true });
		expect(h.enabled()).toBe(to);
		expect(h.settings.getGlobalSettings()).toEqual({});
		expect(h.output).toHaveBeenCalledWith(message);
	});

	it("reports effective computer use and settings in /session info without changing them", async () => {
		const h = computer(true, true, {
			"computer.display": "display-2",
			"computer.maxWidth": 1600,
			"computer.maxHeight": 900,
			"computer.takeover": "refuse",
		});
		await h.run("/session info");
		expect(h.enabled()).toBe(true);
		expect(h.printed()).toContain("Computer use: enabled\nComputer prelude: active");
		expect(h.printed()).toContain("display=display-2, maxWidth=1600, maxHeight=900, takeover=refuse");
	});

	it("rolls back when the session has no computer prelude", async () => {
		const h = computer(false, false);
		await h.run("/computer");
		expect(h.enabled()).toBe(false);
		expect(h.settings.getGlobalSettings()).toEqual({});
		expect(h.output).toHaveBeenCalledWith("Computer use is unavailable in this session.");
	});

	it("sets computer use explicitly instead of toggling when on or off is repeated", async () => {
		const h = computer();
		for (const [arg, enabled] of [
			["on", true],
			["off", false],
		] as const) {
			await h.run(`/computer ${arg}`);
			await h.run(`/computer ${arg}`);
			expect(h.enabled()).toBe(enabled);
		}
	});

	it("rejects the old status argument without toggling", async () => {
		const h = computer();
		expect(await h.run("/computer status")).toEqual({ consumed: true, failed: true });
		expect(h.enabled()).toBe(false);
	});
});
