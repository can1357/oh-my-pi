import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { scanPrepaintArgv } from "../src/cli/prepaint";
import { overlaysKeepPrepaint } from "../src/modes/startup-composer";
import { restoreEnvValue } from "./helpers/settings-test-state";

test.each([
	[["-e", "empty.ts", "--no-session"], true],
	[["--extension", "./ext/index.ts"], true],
	[["--extension=empty.ts"], true],
	[["--append-system-prompt", "You are running inside Tern.", "--no-session"], true],
	[["-e", "empty.ts", "-p", "hello"], false],
	[["--model", "gpt-5"], false],
	[["--resume-prefix", '["tern-kata","agent","--"]', "--no-session"], true],
])("prepaint evaluates flags independently of value-flag values (#20158): %j", (argv, safe) => {
	expect(scanPrepaintArgv(argv).safe).toBe(safe);
});

test("collects overlays and applies the last valid prepaint override", () => {
	expect(scanPrepaintArgv(["--config", "a.yml", "--config=b.yml", "--no-lsp"])).toEqual({
		mode: "on",
		safe: true,
		overlays: ["a.yml", "b.yml"],
	});
	expect(scanPrepaintArgv(["--prepaint", "force", "-p", "hi"])).toMatchObject({ mode: "force", safe: false });
	for (const args of [["--prepaint=force", "--prepaint=off"], ["--prepaint=sometimes"], ["--prepaint"]]) {
		expect(scanPrepaintArgv(args).mode).toBe("off");
	}
});

test.each([
	["settings unrelated to the first frame", "tui:\n  maxFps: 60\nlsp:\n  diagnosticsOnWrite: false\n", false, true],
	["nested prepaint settings", "tui:\n  screen: fullscreen\n", false, false],
	["legacy scalar", "theme: my-custom-theme\n", false, false],
	["settings via PI_CONFIG_FILES", "startup:\n  quiet: true\n", true, false],
	["missing overlay", undefined, false, false],
])("honors overlay policy before painting: %s", async (_case, yaml, fromEnv, safe) => {
	using dir = TempDir.createSync("omp-prepaint-");
	const overlay = dir.join("overlay.yml");
	if (yaml !== undefined) await Bun.write(overlay, yaml);
	const previous = process.env.PI_CONFIG_FILES;
	restoreEnvValue("PI_CONFIG_FILES", fromEnv ? overlay : undefined);
	try {
		expect(await overlaysKeepPrepaint(fromEnv ? [] : [overlay])).toBe(safe);
	} finally {
		restoreEnvValue("PI_CONFIG_FILES", previous);
	}
});
