/** Compose a subagent's activation policy with its persisted tool-name ceiling. */
export function createToolActivationFilter(
	ceiling: readonly string[] | undefined,
	filter?: (toolNames: string[]) => string[],
): (toolNames: string[]) => string[] {
	const allowed = ceiling && new Set(ceiling);
	return toolNames => {
		const filtered = filter ? filter(toolNames) : toolNames;
		return allowed ? filtered.filter(name => allowed.has(name)) : filtered;
	};
}
