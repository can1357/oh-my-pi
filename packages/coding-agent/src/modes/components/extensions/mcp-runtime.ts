import type { SourceMeta } from "../../../capability/types";
import type { CustomTool } from "../../../extensibility/custom-tools/types";
import { applyExaApiKeyEnv, type LoadMCPConfigsOptions, loadAllMCPConfigs } from "../../../mcp/config";
import type { MCPLoadResult, MCPManager, MCPToolRefreshOptions } from "../../../mcp/manager";
import type { McpConnectionStatusEvent } from "../../../mcp/startup-events";
import type { MCPServerConfig } from "../../../mcp/types";

/** Manager methods `/extensions` needs to match `/mcp enable` / `/mcp disable`. */
export interface MCPToggleManager extends Pick<MCPManager, "getConnectionAttempts"> {
	getConnectionStatus(name: string): "connected" | "connecting" | "disconnected";
	getTools(): CustomTool[];
	disconnectServer(name: string): Promise<void>;
	connectServers(
		configs: Record<string, MCPServerConfig>,
		sources: Record<string, SourceMeta>,
		onStatus?: (event: McpConnectionStatusEvent) => void,
	): Promise<Pick<MCPLoadResult, "errors"> | MCPLoadResult>;
}

export interface MCPToggleSession {
	refreshMCPTools(tools: CustomTool[], options?: MCPToolRefreshOptions): Promise<void> | void;
}

export interface ApplyMcpToggleRuntimeOptions {
	name: string;
	enabled: boolean;
	cwd: string;
	manager?: MCPToggleManager;
	session?: MCPToggleSession;
	/** Same discovery filters as session startup (`sdk.ts` / `/mcp reload`). */
	discovery?: LoadMCPConfigsOptions;
	loadConfigs?: typeof loadAllMCPConfigs;
	onStatus?: (event: McpConnectionStatusEvent) => void;
}

/**
 * After `/extensions` persists an MCP enable/disable, apply the same live
 * connect/disconnect + session tool refresh that `/mcp enable` / `/mcp disable`
 * already do. Config persistence stays in `setMcpServerEnabled`.
 */
export async function applyMcpToggleRuntime(options: ApplyMcpToggleRuntimeOptions): Promise<void> {
	const { name, enabled, cwd, manager, session, discovery, loadConfigs = loadAllMCPConfigs, onStatus } = options;
	if (!manager) return;

	if (!enabled) {
		await manager.disconnectServer(name);
		await session?.refreshMCPTools(manager.getTools());
		return;
	}

	if (manager.getConnectionStatus(name) !== "disconnected") {
		await session?.refreshMCPTools(manager.getTools(), { userServers: manager.getConnectionAttempts([name]) });
		return;
	}

	const { configs, sources, exaApiKeys } = await loadConfigs(cwd, discovery);
	applyExaApiKeyEnv(exaApiKeys);
	const config = configs[name];
	if (!config) {
		await session?.refreshMCPTools(manager.getTools());
		return;
	}
	const source = sources[name];
	const connecting = manager.connectServers({ [name]: config }, source ? { [name]: source } : {}, onStatus);
	const userServers = manager.getConnectionAttempts([name]);
	await connecting;
	await session?.refreshMCPTools(manager.getTools(), { userServers });
}
