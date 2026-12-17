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

const FIELDS: Record<string, { valid: (value: unknown) => boolean; expected: string }> = {
	enabled: { valid: value => typeof value === "boolean", expected: "a boolean" },
	minContextPercent: {
		valid: value => typeof value === "number" && value >= 0 && value <= 100,
		expected: "a number from 0 to 100",
	},
	cooldownTurns: { valid: value => typeof value === "number" && value >= 0, expected: "a number of 0 or more" },
};

/** Throws unless `value` is valid for the policy field `key`; `path` names the setting in the error. */
export function checkShakeToolField(path: string, key: string, value: unknown): void {
	const field = Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
	if (!field) throw new Error(`Invalid ${path}: expected enabled, minContextPercent or cooldownTurns.`);
	if (!field.valid(value)) throw new Error(`Invalid ${path}: expected ${field.expected}.`);
}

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
			checkShakeToolField(`task.agentShakeToolOverrides.${agentName}.${key}`, key, field);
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
