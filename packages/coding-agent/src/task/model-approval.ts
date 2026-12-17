/**
 * Approval for the model a per-call child (task item `model`, eval `agent()` / `workpool()`
 * `model`) dispatches to. The model must be spawnable now: an available chat model the session's
 * `enabledModels` scope and both `task.perCallModelAllow` lists admit (see
 * {@link spawnableModelProblem}). Every dispatch is re-checked, so a credential removed or a
 * setting changed mid-run fails the next request instead of falling back to another model.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { Settings } from "../config/settings";
import { PerCallModelError, type SpawnModelRegistry, spawnableModelProblem } from "./spawnable-models";

/**
 * What a per-call child stays held to; nothing here is persisted. `settings` is read live, so
 * configuration changes apply to the next request.
 */
export interface PerCallModelGrants {
	settings: Settings;
	agentName: string;
}

/** Throw {@link PerCallModelError} unless `model` is a chat model a subagent can run on now. */
export function assertPerCallModelApproved(
	model: Model<Api>,
	grants: PerCallModelGrants,
	registry: SpawnModelRegistry,
): void {
	const problem = spawnableModelProblem(model, grants.settings, registry);
	if (problem === undefined) return;
	throw new PerCallModelError(`Agent "${grants.agentName}" cannot run on its per-call model: ${problem}`);
}
