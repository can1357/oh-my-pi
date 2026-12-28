import { afterAll, expect, it } from "bun:test";
import {
	__resolveTypeBoxShimPath,
	__validateLegacyPiPackageRootOverrides,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

// #2168: compiled builds could silently drop an extra entrypoint, so filesystem overrides are
// validated and missing ones fall through to native resolution. #3423: compiled mode uses
// `omp-legacy-pi-bundled:` virtual specifiers, which bunfs cannot probe and must always pass.
it("keeps virtual overrides unprobed and drops filesystem overrides missing on disk", () => {
	const probed: string[] = [];
	const result = __validateLegacyPiPackageRootOverrides(
		{
			"@oh-my-pi/pi-ai": "omp-legacy-pi-bundled:@oh-my-pi/pi-ai",
			"@oh-my-pi/pi-utils": "omp-legacy-pi-bundled:@oh-my-pi/pi-utils",
			"@oh-my-pi/pi-coding-agent": "/dev/source/legacy-pi-coding-agent-shim.ts",
			"@oh-my-pi/pi-tui": "/$bunfs/root/packages/tui/src/index.js",
		},
		p => {
			probed.push(p);
			return !p.startsWith("/$bunfs/");
		},
	);
	expect(result).toEqual({
		"@oh-my-pi/pi-ai": "omp-legacy-pi-bundled:@oh-my-pi/pi-ai",
		"@oh-my-pi/pi-utils": "omp-legacy-pi-bundled:@oh-my-pi/pi-utils",
		"@oh-my-pi/pi-coding-agent": "/dev/source/legacy-pi-coding-agent-shim.ts",
	});
	expect(probed.sort()).toEqual([
		"/$bunfs/root/packages/tui/src/index.js",
		"/dev/source/legacy-pi-coding-agent-shim.ts",
	]);
});

// #3414: in dev mode a missing typebox shim resolves to null so bare typebox imports fall through.
it.each([
	{ compiled: true, exists: false, expected: "omp-legacy-pi-bundled:typebox", probes: 0 },
	{ compiled: false, exists: true, expected: "/dev/src/typebox.ts", probes: 1 },
	{ compiled: false, exists: false, expected: null, probes: 1 },
])("resolves the typebox shim path (compiled=$compiled, exists=$exists)", ({ compiled, exists, expected, probes }) => {
	let probeCount = 0;
	const result = __resolveTypeBoxShimPath(compiled, "/dev/src/typebox.ts", () => {
		probeCount++;
		return exists;
	});
	expect(result).toBe(expected);
	expect(probeCount).toBe(probes);
});
