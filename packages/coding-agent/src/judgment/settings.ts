/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME } from "@oh-my-pi/pi-utils";
import { register } from "../config/registry";

/**
 * Directory whose `config.yml` alone decides {@link cfgJudgmentPruneCache}: always `~/.omp/agent`. The
 * daemon that reads it inherits the environment of whichever client started it, but serves clients with
 * another profile, `PI_CONFIG_DIR` or agent directory too, so none of those may move it.
 */
export function judgmentConfigDir(): string {
	return path.join(os.homedir(), CONFIG_DIR_NAME, "agent");
}

/** Retention of the judgment caches, read by the daemon (`daemon/modules/judgment.ts`), never through a settings scope. */
export const cfgJudgmentPruneCache = register({
	id: "judgment.pruneCache",
	type: "boolean",
	default: true,
	note: () =>
		`Only the value in ${path.join(judgmentConfigDir(), "config.yml")} (or config.yaml when that is missing) counts; project settings, --config files, session overrides, and other profiles, config roots or agent directories have no effect.`,
});
