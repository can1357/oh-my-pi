/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import * as path from "node:path";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils";
import { register } from "../config/registry";

/**
 * Directory whose `config.yml` alone decides {@link cfgJudgmentPruneCache}. Independent of the active
 * profile and agent directory, like the daemon that reads it: whichever client starts the daemon, it is the same file.
 */
export function judgmentConfigDir(): string {
	return path.join(getBaseConfigRoot(), "agent");
}

/** Retention of the judgment caches, read by the daemon (`daemon/modules/judgment.ts`), never through a settings scope. */
export const cfgJudgmentPruneCache = register({
	id: "judgment.pruneCache",
	type: "boolean",
	default: true,
	note: () =>
		`Only the value in ${path.join(judgmentConfigDir(), "config.yml")} counts; project settings, --config files, session overrides, and other profiles or agent directories have no effect.`,
});
