import { expect, it } from "bun:test";
import { resolveDaemonSpawnOptions } from "../../src/launch/spawn-options";

it.each([
	["win32", false, { detached: false, windowsHide: true }],
	["win32", true, { detached: false, windowsHide: false }],
	["linux", false, { detached: true }],
] as const)("spawns a %s daemon with inheritable console %s", (platform, hostHasInheritableConsole, options) => {
	expect(resolveDaemonSpawnOptions({ platform, hostHasInheritableConsole })).toEqual(options);
});
