/**
 * The pre-plan selection plan mode journals on its `mode_change` entries, so a reopened session can return to the
 * model and effort it used before planning. Every mode host writes and reads it through these helpers.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { AgentSession } from "../session/agent-session";
import type { SessionEntry } from "../session/session-entries";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

export interface PrePlanSelection {
	/** The pre-plan model as `formatModelStringWithRouting` prints it. */
	identity: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** What later model switches start from. */
	requestedThinkingLevel?: ConfiguredThinkingLevel;
}

/** How plan mode tells the effort its own switches ask for from the one the user wants. */
export interface PlanEffort {
	/** What a plan role without a level starts from: asked for before planning, or chosen by the user since. */
	startFrom: ConfiguredThinkingLevel | undefined;
	/** The request plan mode's last switch left; another one is the user's choice. */
	applied: ConfiguredThinkingLevel | undefined;
}

/** The journal fields for `selection`; none without one. */
export function prePlanJournalData(selection: PrePlanSelection | undefined): Record<string, unknown> {
	if (!selection) return {};
	const { identity, thinkingLevel, requestedThinkingLevel } = selection;
	return {
		prePlanModelIdentity: identity,
		...(thinkingLevel !== undefined ? { prePlanThinkingLevel: thinkingLevel } : {}),
		// Only when it says more than the level: a shorter effort ladder or a retry fallback decided what ran.
		...(requestedThinkingLevel !== undefined && requestedThinkingLevel !== (thinkingLevel ?? ThinkingLevel.Inherit)
			? { prePlanRequestedThinkingLevel: requestedThinkingLevel }
			: {}),
	};
}

/** The level the user last settled since `branch` entered the plan mode it is in, if any. */
export function levelPickedWhilePlanning(branch: readonly SessionEntry[]): ConfiguredThinkingLevel | undefined {
	let picked: ConfiguredThinkingLevel | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "thinking_level_change" && entry.picked) {
			picked ??=
				parseConfiguredThinkingLevel(entry.requestedThinkingLevel ?? entry.configured ?? entry.thinkingLevel) ??
				ThinkingLevel.Inherit;
		} else if (entry.type === "mode_change") {
			// An exit that still carries the pre-plan selection has not restored it yet: the plan mode goes on.
			if (entry.mode !== "plan" && !readPrePlanJournalData(entry.data)) return undefined;
			// One plan mode can journal several entries, so without a pick yet an earlier one may still precede it.
			if (picked !== undefined) return picked;
		}
	}
	return undefined;
}

/**
 * What a switch to a plan role without a level starts from: the request before planning when an earlier switch
 * to a plan role left the current one (`applied`). Undefined keeps the current request, as does a level the user chose while planning, the
 * old role's own included.
 */
export function planModelRequest(
	session: Pick<AgentSession, "requestedThinkingLevel" | "sessionManager">,
	applied: ConfiguredThinkingLevel | undefined,
	prePlanRequest: ConfiguredThinkingLevel | undefined,
): ConfiguredThinkingLevel | undefined {
	if (applied === undefined || session.requestedThinkingLevel() !== applied) return undefined;
	return levelPickedWhilePlanning(session.sessionManager.getBranchView()) ?? prePlanRequest;
}

/** The pre-plan selection a `mode_change` entry's data carries, if any. */
export function readPrePlanJournalData(data: Record<string, unknown> | undefined): PrePlanSelection | undefined {
	const identity = data?.prePlanModelIdentity;
	if (typeof identity !== "string") return undefined;
	const thinkingLevel = readLevel(data?.prePlanThinkingLevel);
	return {
		identity,
		thinkingLevel,
		// Left out when it says no more than the level; an unset one must not pick up the plan role's.
		requestedThinkingLevel: readLevel(data?.prePlanRequestedThinkingLevel) ?? thinkingLevel ?? ThinkingLevel.Inherit,
	};
}

/** The journal fields for `effort`. */
export function planEffortJournalData(effort: PlanEffort): Record<string, unknown> {
	return { planStartThinkingLevel: effort.startFrom, planAppliedThinkingLevel: effort.applied };
}

/** The plan effort a `mode_change` entry's data carries; ACP and older entries have none. */
export function readPlanEffortJournalData(data: Record<string, unknown> | undefined): PlanEffort | undefined {
	const startFrom = readLevel(data?.planStartThinkingLevel);
	const applied = readLevel(data?.planAppliedThinkingLevel);
	return startFrom !== undefined && applied !== undefined ? { startFrom, applied } : undefined;
}

function readLevel(value: unknown): ConfiguredThinkingLevel | undefined {
	return typeof value === "string" ? parseConfiguredThinkingLevel(value) : undefined;
}
