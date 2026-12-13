/** Values of `providers.cacheRetention` and of each `task.agentCacheRetentionOverrides` entry. */
export const CACHE_RETENTION_SETTING_VALUES = ["auto", "short", "long", "none"] as const;

export type CacheRetentionSettingValue = (typeof CACHE_RETENTION_SETTING_VALUES)[number];

/** Whether a runtime value is a valid prompt-cache retention setting. */
export function isCacheRetentionSettingValue(value: unknown): value is CacheRetentionSettingValue {
	return typeof value === "string" && CACHE_RETENTION_SETTING_VALUES.some(retention => retention === value);
}

/**
 * Validate the sparse exact-agent-name prompt-cache retention map used by task
 * dispatch. An absent or empty (`null`) mapping means no overrides; any other
 * non-mapping container is a config typo that would otherwise silently disable
 * every override.
 */
export function validateAgentCacheRetentionOverrides(value: unknown): Record<string, CacheRetentionSettingValue> {
	const overrides: Record<string, CacheRetentionSettingValue> = {};
	if (value === undefined || value === null) return overrides;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(
			`Invalid task.agentCacheRetentionOverrides: expected a map of agent name to cache retention, got ${Array.isArray(value) ? "an array" : `a ${typeof value}`}.`,
		);
	}
	for (const [agentName, setting] of Object.entries(value)) {
		// `null` clears an entry a lower-priority config set, as in the compaction threshold map.
		if (setting === null) continue;
		if (!isCacheRetentionSettingValue(setting)) {
			throw new Error(
				`Invalid cache retention for task.agentCacheRetentionOverrides.${agentName}: ${String(setting)}. Expected one of: ${CACHE_RETENTION_SETTING_VALUES.join(", ")}.`,
			);
		}
		overrides[agentName] = setting;
	}
	return overrides;
}
