import { expect, it } from "bun:test";
import { resolveDaemonSpawnOptions } from "../../src/launch/spawn-options";

it.each([
	["win32", false, false, { detached: false, windowsHide: true }],
	["win32", true, false, { detached: false, windowsHide: false }],
	// A consoleless daemon must not hide a windowed app (headed Chromium) along with its console (#22459).
	["win32", false, true, { detached: false, windowsHide: false }],
	["linux", false, false, { detached: true }],
] as const)(
	"spawns a %s daemon child with inheritable console %s, window %s",
	(platform, hostHasInheritableConsole, window, options) => {
		expect(resolveDaemonSpawnOptions({ platform, hostHasInheritableConsole, window })).toEqual(options);
	},
);
