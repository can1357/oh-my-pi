/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 *
 * `beta.*` holds features that ship switched off while they are proven; each is one boolean.
 */
import { register } from "../config/registry";

/** Whether requests to a provider serving the WebSocket delta tunnel (omp pass) go through it. */
export const cfgBetaDeltaTunnel = register({
	id: "beta.deltaTunnel",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Beta",
		label: "Delta Tunnel",
		description:
			"Send omp pass requests over one WebSocket per session, uploading only what changed since the previous request instead of the whole conversation",
	},
});
