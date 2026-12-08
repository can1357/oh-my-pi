import { expect, it } from "bun:test";
import * as path from "node:path";
import { __computeBundledSelfPackageRoot } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";

// The npm-prebuilt `dist/cli.js` self-package-root computation backs `sourceShimPath` in installed-package mode.
it.each([
	[
		"C:\\Users\\me\\.bun\\install\\global\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist",
		path.win32,
		"C:\\Users\\me\\.bun\\install\\global\\node_modules\\@oh-my-pi\\pi-coding-agent",
	],
	[
		"/home/me/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist",
		path.posix,
		"/home/me/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent",
	],
	["C:\\repo\\packages\\coding-agent\\src\\extensibility\\plugins", path.win32, "C:\\repo\\packages\\coding-agent"],
	["/repo/packages/coding-agent/src/extensibility/plugins", path.posix, "/repo/packages/coding-agent"],
])("derives the bundled-self package root from %s", (metaDir, pathApi, expected) => {
	expect(__computeBundledSelfPackageRoot(metaDir, pathApi)).toBe(expected);
});
