import { clearCache as clearFsCache } from "../capability/fs";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { MCPDiscoverOptions, MCPLoadResult, MCPManager } from "./manager";

/** The session surface an MCP reconnect rebinds. */
export interface MCPReloadHost {
	setMCPPromptCommands(commands: LoadedCustomCommand[]): void;
	refreshMCPTools(mcpTools: CustomTool[], options?: { userServers?: readonly string[] }): Promise<void>;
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
	await host.refreshMCPTools(manager.getTools(), { userServers: selected });
	return result;
}
