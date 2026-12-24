/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

/** Retention of the shared judgment cache; the daemon reads it from global configs only (`daemon/modules/judgment.ts`). */
export const cfgJudgmentPruneCache = register({
	id: "judgment.pruneCache",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Prune Judgment Cache",
		description:
			"Keep only the newest 10,000 cached judge answers per question and delete older ones, with the billing rows of inputs left without answers. Off: the cache grows without a limit; turning this on later deletes the older entries. Only the global config counts",
	},
});
