import { clearCache as clearFsCache } from "../capability/fs";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { MCPDiscoverOptions, MCPLoadResult, MCPManager, MCPToolRefreshOptions } from "./manager";

/** The session surface an MCP reconnect rebinds. */
export interface MCPReloadHost {
	setMCPPromptCommands(commands: LoadedCustomCommand[]): void;
	refreshMCPTools(mcpTools: CustomTool[], options?: MCPToolRefreshOptions): Promise<void>;
}

/**
 * Publish the manager's current tool roster to its owning session while a
 * connection attempt may still be finishing, so the session keeps selections
 * for MCP servers that are still connecting.
 */
export async function refreshOwnerMcpTools(
	manager: Pick<MCPManager, "getAllServerNames" | "getConnectionStatus">,
	host: Pick<MCPReloadHost, "refreshMCPTools">,
	mcpTools: CustomTool[],
): Promise<void> {
	const connectingServers = manager
		.getAllServerNames()
		.filter(name => manager.getConnectionStatus(name) === "connecting");
	await host.refreshMCPTools(mcpTools, connectingServers.length > 0 ? { connectingServers } : undefined);
}

/**
 * Reconnect every configured server of `manager` and rebind `host`'s MCP tools, so
 * config edits (and a cwd the manager was re-pointed at) take effect without a restart.
 * Tools of `userServers`, the servers a command was about, reach the model at once, warm cache or not.
 */
export async function reconnectMCPServers(
	manager: MCPManager,
	host: MCPReloadHost,
	options: MCPDiscoverOptions,
	userServers: readonly string[] | "all" = [],
): Promise<MCPLoadResult> {
	await manager.disconnectAll();
	// Prompt enrichment is asynchronous. Clear commands before rediscovery so
	// removed/disabled servers cannot leave stale `/server:prompt` entries;
	// newly loaded prompts repopulate them through the manager callback.
	host.setMCPPromptCommands([]);
	// External edits to mcp.json (not via writeMCPConfigFile) otherwise
	// keep stale env/command after reload.
	clearFsCache();
	const result = await manager.discoverAndConnect(options);
	const selected =
		userServers === "all" ? manager.getAllServerNames() : userServers.filter(name => manager.getServerConfig(name));
	const connectingServers = manager
		.getAllServerNames()
		.filter(name => manager.getConnectionStatus(name) === "connecting");
	await host.refreshMCPTools(manager.getTools(), {
		userServers: manager.getConnectionAttempts(selected),
		connectingServers,
	});
	return result;
}
