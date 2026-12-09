/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

/** Background CPU sampling of every thread while a run is active; see `./sampler`. */
export const cfgDevPerfSampling = register({
	id: "dev.perfSampling",
	env: "PI_PERF_SAMPLING",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Developer",
		label: "Background CPU Sampling",
		description:
			"While an agent run is active, CPU-profile every thread for 5-20 s at random intervals; the daemon aggregates CPU hotspots and event-loop stalls into perf/perf.db under the agent dir",
	},
});
