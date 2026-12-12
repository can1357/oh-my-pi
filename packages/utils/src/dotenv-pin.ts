import * as os from "node:os";
import { getAccessibleCwd, getProjectDir, normalizePathForComparison } from "./dirs";

/** Project current when this module loads: where `process.env` got its dotenv values (Bun's autoload and `env`'s read). */
export const launchProjectDir = getAccessibleCwd();
export const homeDir = os.homedir();
// A home launch makes the project `.env` the same file as `~/.env`. Pinning home here would treat every
// `~/.env` name as a project value and strip it from child shells, which every other launch lets through,
// so a home launch keeps the lazy pin: the project current at the first lookup.
let dotenvProjectDir: string | undefined;

/**
 * The project whose dotenv files child shells must not inherit: the launch
 * directory, whatever the project is switched to later. For a launch from the
 * home directory it is instead the project current at the first lookup.
 */
export function getDotenvProjectDir(): string {
	// Canonical path comparison can load Windows' native addon. Only child
	// shells need it; loading dotenv alone (e.g. root help) does not.
	dotenvProjectDir ??=
		homeDir && normalizePathForComparison(launchProjectDir) === normalizePathForComparison(homeDir)
			? getProjectDir()
			: launchProjectDir;
	return dotenvProjectDir;
}
