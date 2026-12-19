/**
 * Lowercase `value`, collapse each run of characters outside `[a-z0-9_]` (`[a-z_]` without
 * `keepDigits`) and of `_` into one `_`, and trim `_`; `fallback` when nothing survives.
 */
export function sanitizeMCPToolNamePart(value: string, fallback: string, keepDigits: boolean): string {
	const sanitized = value
		.toLowerCase()
		.replace(keepDigits ? /[^a-z0-9_]+/g : /[^a-z_]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");

	return sanitized.length > 0 ? sanitized : fallback;
}

/** Sanitized server and tool halves with the redundant server prefix stripped from the tool half. */
export function nameParts(serverName: string, toolName: string, keepDigits: boolean): { server: string; tool: string } {
	const server = sanitizeMCPToolNamePart(serverName, "server", keepDigits);
	const tool = sanitizeMCPToolNamePart(toolName, "tool", keepDigits);
	// Strip redundant server name prefix from tool name if present
	const prefix = `${server}_`;
	return { server, tool: tool.startsWith(prefix) ? tool.slice(prefix.length) : tool };
}

/**
 * Sanitized server and tool halves of `createMCPToolName`, before the
 * length cap: `mcp__<server>_<tool>`. Eval namespaces (`mcp/eval-namespaces.ts`)
 * present them as `<server>.<tool>(…)`.
 */
export function mcpToolNameParts(serverName: string, toolName: string): { server: string; tool: string } {
	return nameParts(serverName, toolName, true);
}
