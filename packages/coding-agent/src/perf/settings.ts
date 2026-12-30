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

/** Where the daemon sends a digest of `perf.db`; nothing is sent unless {@link cfgDevPerfPushToken} is set too. See `./digest`. */
export const cfgDevPerfPushEndpoint = register({
	id: "dev.perfPush.endpoint",
	env: "PI_PERF_PUSH_URL",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Developer",
		label: "CPU Sampling Digest Endpoint",
		description:
			"Full URL that receives a summary of the CPU samples every 12 hours while Background CPU Sampling is on; needs the digest token too. It names omp's own functions, threads and times, never your projects, prompts or commands",
	},
});

/** Bearer token for {@link cfgDevPerfPushEndpoint}. */
export const cfgDevPerfPushToken = register({
	id: "dev.perfPush.token",
	env: "PI_PERF_PUSH_TOKEN",
	type: "string",
	default: undefined,
	credential: true,
	ui: {
		tab: "tools",
		group: "Developer",
		label: "CPU Sampling Digest Token",
		description: "Bearer token sent to the CPU sampling digest endpoint",
	},
});
