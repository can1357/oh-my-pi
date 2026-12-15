import { isRecord } from "@oh-my-pi/pi-utils";

/** Effective `compaction.shakeTool.*` values: whether the `shake` tool exists and when it may run. */
export interface ShakeToolPolicy {
	enabled: boolean;
	/** The tool refuses while context usage is below this percent of the window. */
	minContextPercent: number;
	/** Model requests that must pass after an accepted `shake` call before the next one is accepted. */
	cooldownTurns: number;
}

/** One `task.agentShakeToolOverrides` entry; `null` clears an entry from a lower-priority layer. */
export type AgentShakeToolOverride = Partial<ShakeToolPolicy> | null;

const FIELD_TYPES: Record<string, "boolean" | "number"> = {
	enabled: "boolean",
	minContextPercent: "number",
	cooldownTurns: "number",
};

/** Validate the exact-agent-name map of `shake` tool overrides. */
export function validateAgentShakeToolOverrides(value: unknown): Record<string, Partial<ShakeToolPolicy>> {
	const overrides: Record<string, Partial<ShakeToolPolicy>> = {};
	if (value === undefined || value === null) return overrides;
	if (!isRecord(value))
		throw new Error("Invalid task.agentShakeToolOverrides: expected a map of agent name to override.");
	for (const [agentName, entry] of Object.entries(value)) {
		if (entry === null) continue;
		if (!isRecord(entry)) throw new Error(`Invalid task.agentShakeToolOverrides.${agentName}: expected an object.`);
		for (const [key, field] of Object.entries(entry)) {
			if (!Object.hasOwn(FIELD_TYPES, key) || typeof field !== FIELD_TYPES[key]) {
				throw new Error(
					`Invalid task.agentShakeToolOverrides.${agentName}.${key}: expected enabled (boolean), minContextPercent or cooldownTurns (number).`,
				);
			}
		}
		overrides[agentName] = entry as Partial<ShakeToolPolicy>;
	}
	return overrides;
}

/** Settings overrides applying one agent's resolved `shake` tool policy to its child session. */
export function shakeToolSettings(policy: ShakeToolPolicy | undefined): Readonly<Record<string, unknown>> | undefined {
	return policy === undefined
		? undefined
		: {
				"compaction.shakeTool.enabled": policy.enabled,
				"compaction.shakeTool.minContextPercent": policy.minContextPercent,
				"compaction.shakeTool.cooldownTurns": policy.cooldownTurns,
			};
}
