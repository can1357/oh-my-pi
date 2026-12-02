import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgDisplayShimmer,
	cfgMotionResolved,
	cfgTuiMotion,
	cfgTuiSpinnerInterval,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

describe("tui.motion", () => {
	it("fills an unset spinner interval from the preset, keeps one the user set, and silences shimmer below full", () => {
		const settings = Settings.isolated();
		cfgDisplayShimmer.override(settings, "kitt");
		expect(cfgMotionResolved.get(settings)).toEqual({
			spinnerInterval: 80,
			titleSpinnerInterval: 250,
			shimmer: "kitt",
			effects: true,
		});

		cfgTuiMotion.override(settings, "none");
		expect(cfgMotionResolved.get(settings)).toEqual({
			spinnerInterval: 0,
			titleSpinnerInterval: 0,
			shimmer: "disabled",
			effects: false,
		});

		cfgTuiSpinnerInterval.override(settings, 80);
		cfgTuiMotion.override(settings, "reduced");
		expect(cfgMotionResolved.get(settings)).toEqual({
			spinnerInterval: 80,
			titleSpinnerInterval: 80,
			shimmer: "disabled",
			effects: false,
		});
	});

	it("rejects out-of-range file settings", async () => {
		using dir = TempDir.createSync("@omp-motion-");
		const config = dir.join("overlay.yml");
		for (const [tui, message] of [
			[{ spinnerInterval: 10 }, "Spinner interval"],
			[{ maxFps: 0 }, "Max frames per second"],
		] as const) {
			await Bun.write(config, YAML.stringify({ tui }));
			await expect(Settings.loadIsolated({ inMemory: true, configFiles: [config] })).rejects.toThrow(message);
		}
	});
});

describe("--motion / --spinner-interval / --max-fps", () => {
	it("parse their values without consuming the prompt", () => {
		const parsed = parseArgs(["--motion", "NONE", "--spinner-interval", "0", "--max-fps", "4", "hello"]);
		expect(parsed).toMatchObject({ motion: "none", spinnerInterval: 0, maxFps: 4, messages: ["hello"] });
	});

	it("reject unknown modes and out-of-range values", () => {
		expect(() => parseArgs(["--motion", "quiet"])).toThrow("--motion");
		for (const value of ["fast", "2.5", "-1", "10"]) {
			expect(() => parseArgs(["--spinner-interval", value])).toThrow("--spinner-interval");
		}
		for (const value of ["0", "121", "2.5", "fast"]) {
			expect(() => parseArgs(["--max-fps", value])).toThrow("--max-fps");
		}
	});
});
