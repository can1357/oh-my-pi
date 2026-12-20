import type { Tool } from "@oh-my-pi/pi-ai";

/** A tool name lookup: the unique match, or `ambiguous` when several tools claim the name. */
export interface ToolNameMatch<T> {
	tool?: T;
	ambiguous: boolean;
}

/**
 * Exact registry names shadow wire aliases; an alias must have exactly one claimant.
 * Availability is a caller concern: disabled entries still shadow names and count toward ambiguity.
 */
export function matchToolWireName<T extends Pick<Tool, "name" | "customWireName">>(
	tools: ReadonlyMap<string, T>,
	name: string,
): ToolNameMatch<T> {
	const exact = tools.get(name);
	if (exact) return { tool: exact, ambiguous: false };
	let resolved: T | undefined;
	for (const tool of tools.values()) {
		if (tool.customWireName !== name) continue;
		if (resolved) return { ambiguous: true };
		resolved = tool;
	}
	return { tool: resolved, ambiguous: false };
}

/** {@link matchToolWireName}, with an ambiguous alias resolving to nothing. */
export function resolveToolWireName<T extends Pick<Tool, "name" | "customWireName">>(
	tools: ReadonlyMap<string, T>,
	name: string,
): T | undefined {
	return matchToolWireName(tools, name).tool;
}
