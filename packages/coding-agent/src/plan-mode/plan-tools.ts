/**
 * The tool half of plan mode, shared by the hosts that swap tools for it (TUI, RPC, plan-yolo): publish the
 * plan state, swap in the plan tool set, and later restore the selection plan mode replaced.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { isMCPToolName } from "../tools/builtin-names";
import type { PlanModeState, PlanModeStateOptions } from "./state";

/** The session surface the plan tool swap drives. */
export interface PlanToolHost {
	getEnabledToolNames(): string[];
	getMountedToolCommandNames(): string[];
	getAllToolNames(): string[];
	hasBuiltInTool(name: string): boolean;
	setActiveToolsByName(names: string[]): Promise<void>;
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
		options?: { leavingPlanMode?: boolean },
	): Promise<void>;
	getPlanModeState(): PlanModeState | undefined;
	setPlanModeState(state: PlanModeState | undefined, options?: PlanModeStateOptions): void;
	proposeHeadRefresh(): Promise<void>;
}

/** The non-MCP tool selection plan mode replaced; MCP tools keep their live selection across plan mode. */
export interface PlanToolSnapshot {
	enabled: string[];
	mounted: string[];
	registered: string[];
}

/** Captures the non-MCP tool selection as it is now. */
export function snapshotPlanTools(host: PlanToolHost): PlanToolSnapshot {
	return {
		enabled: host.getEnabledToolNames().filter(name => !isMCPToolName(name)),
		mounted: host.getMountedToolCommandNames().filter(name => !isMCPToolName(name)),
		registered: host.getAllToolNames(),
	};
}

/**
 * Publishes `state` and switches to the plan tool set: the current tools plus the built-in `write`, which
 * plan mode confines to the plan file. A shadowing extension `write` would escape that guard, so it is left
 * out. State lands first because it decides how `propose` is presented; a failed switch restores the
 * previous state.
 *
 * @param snapshot the selection to restore later; a caller that must record it before the switch passes its own
 * @param options passed with `state` to {@link PlanToolHost.setPlanModeState}
 * @returns the selection to hand back to {@link leavePlanTools}
 */
export async function enterPlanTools(
	host: PlanToolHost,
	state: PlanModeState,
	snapshot: PlanToolSnapshot = snapshotPlanTools(host),
	options?: PlanModeStateOptions,
): Promise<PlanToolSnapshot> {
	const enabled = host.getEnabledToolNames().filter(name => name !== "write");
	if (host.hasBuiltInTool("write")) enabled.push("write");
	const previousState = host.getPlanModeState();
	host.setPlanModeState(state, options);
	try {
		await host.setActiveToolsByName([...new Set(enabled)]);
	} catch (error) {
		host.setPlanModeState(previousState);
		throw error;
	}
	return snapshot;
}

/**
 * Restores `snapshot` and clears plan state. Plan state, and with it the guard on the plan-granted `write`,
 * stays until the plan tools are gone; a failed restore leaves both in place so leaving can be retried.
 * Tool descriptions that read plan state were rendered as planning during the restore, so the head is
 * refreshed once the state is gone even when the roster itself did not change. Plan mode is already left by
 * then, so a failed refresh is logged rather than reported as a failed exit.
 */
export async function leavePlanTools(host: PlanToolHost, snapshot: PlanToolSnapshot): Promise<void> {
	await host.restoreNonMCPToolPresentation(snapshot.enabled, snapshot.mounted, snapshot.registered, {
		leavingPlanMode: true,
	});
	host.setPlanModeState(undefined);
	await host.proposeHeadRefresh().catch(error => {
		logger.warn("Failed to refresh the head after leaving plan mode", { error: String(error) });
	});
}
