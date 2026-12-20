import * as path from "node:path";
import type { BunPlugin } from "bun";

const defaultNoticesPath = path.resolve(import.meta.dir, "../../natives/THIRD-PARTY-NOTICES.txt");

/**
 * Embeds `@oh-my-pi/pi-natives/THIRD-PARTY-NOTICES.txt` even when the natives
 * package is external or loaded via a split bundle. An external text import
 * would be hoisted to a top-level import of `dist/cli.js`, reading the
 * installed addon's notices on every launch instead of only for `omp --license`.
 */
export function createNativeNoticesPlugin(noticesPath: string = defaultNoticesPath): BunPlugin {
	return {
		name: "inline-native-notices",
		setup(build) {
			build.onResolve({ filter: /^@oh-my-pi\/pi-natives\/THIRD-PARTY-NOTICES\.txt$/ }, () => ({
				path: noticesPath,
			}));
		},
	};
}
