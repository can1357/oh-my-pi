/**
 * Per-agent MCP server scoping (agent frontmatter `mcp:`). A scoped session sees
 * only the servers it was granted: their tools, instructions, resources and
 * notifications. Every other server is absent, not merely uncallable.
 */
import type { TSchema } from "@oh-my-pi/pi-ai";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { MCPToolDetails } from "../tools/details/mcp";
import type {
	MCPManagerApi,
	MCPMountOptions,
	MCPServerDetail,
	MCPServerSummary,
	MCPToolGrant,
	MCPToolScope,
} from "./manager";
import type {
	MCPInputRequestOptions,
	MCPResource,
	MCPResourceReadResult,
	MCPResourceTemplate,
	MCPServerConfig,
} from "./types";

/**
 * Servers a child may use: its own declaration narrowed by its spawner's.
 * `undefined` = every server; `[]` = none. A child never sees a server its spawner could not.
 */
export function intersectMCPServers(
	inherited: readonly string[] | undefined,
	declared: readonly string[] | undefined,
): readonly string[] | undefined {
	if (inherited === undefined) return declared;
	if (declared === undefined) return inherited;
	const allowed = new Set(inherited);
	return declared.filter(name => allowed.has(name));
}

/** View of `manager` limited to `servers`; `undefined` scope returns `manager` itself. */
export function scopeMCPManager(manager: MCPManagerApi, servers: readonly string[] | undefined): MCPManagerApi {
	if (servers === undefined) return manager;
	if (manager instanceof ServerScopedMCPManager) {
		return new ServerScopedMCPManager(manager.base, intersectMCPServers(manager.servers, servers) ?? []);
	}
	return new ServerScopedMCPManager(manager, servers);
}

/**
 * Split a possibly scoped manager into the process manager and its server scope.
 * A scoped view is local to its thread; spawns carry the plain manager plus the scope as data.
 */
export function unscopeMCPManager(manager: MCPManagerApi): {
	manager: MCPManagerApi;
	servers: readonly string[] | undefined;
} {
	return manager instanceof ServerScopedMCPManager
		? { manager: manager.base, servers: manager.servers }
		: { manager, servers: undefined };
}

function outOfScope(name: string): Error {
	return new Error(`MCP server "${name}" is not available to this agent`);
}

class ServerScopedMCPManager implements MCPManagerApi {
	readonly #allowed: ReadonlySet<string>;

	constructor(
		readonly base: MCPManagerApi,
		readonly servers: readonly string[],
	) {
		this.#allowed = new Set(servers);
	}

	#has(name: string | undefined): boolean {
		return name !== undefined && this.#allowed.has(name);
	}

	getTools(scope?: MCPToolScope): CustomTool<TSchema, MCPToolDetails>[] {
		return this.base.getTools(scope).filter(tool => this.#has(tool.mcpServerName));
	}

	openToolScope(scope: MCPToolScope, seed?: MCPToolScope | null): boolean {
		return this.base.openToolScope(scope, seed);
	}

	closeToolScope(scope: MCPToolScope): MCPToolGrant[] {
		return this.base.closeToolScope(scope);
	}

	grantToolScope(scope: MCPToolScope, tools: readonly MCPToolGrant[]): void {
		this.base.grantToolScope(scope, tools);
	}

	trackToolCall(scope: MCPToolScope, toolCallId: string): () => void {
		return this.base.trackToolCall(scope, toolCallId);
	}

	addToolsChangedListener(listener: () => void): () => void {
		return this.base.addToolsChangedListener(listener);
	}

	addNotificationListener(listener: (serverName: string, method: string, params: unknown) => void): () => void {
		return this.base.addNotificationListener((serverName, method, params) => {
			if (this.#has(serverName)) listener(serverName, method, params);
		});
	}

	getConnectedServers(): string[] {
		return this.base.getConnectedServers().filter(name => this.#has(name));
	}

	getServerResources(name: string): { resources: MCPResource[]; templates: MCPResourceTemplate[] } | undefined {
		return this.#has(name) ? this.base.getServerResources(name) : undefined;
	}

	async ensureServerResources(name: string): Promise<void> {
		if (this.#has(name)) await this.base.ensureServerResources(name);
	}

	waitForPendingConnections(): Promise<void> {
		return this.base.waitForPendingConnections();
	}

	async readServerResource(
		name: string,
		uri: string,
		options?: MCPInputRequestOptions,
	): Promise<MCPResourceReadResult | undefined> {
		return this.#has(name) ? this.base.readServerResource(name, uri, options) : undefined;
	}

	getServerInstructions(): Map<string, string> {
		const scoped = new Map<string, string>();
		for (const [name, text] of this.base.getServerInstructions()) {
			if (this.#has(name)) scoped.set(name, text);
		}
		return scoped;
	}

	reconcileBrowserFilter(enabled: boolean): Promise<void> {
		return this.base.reconcileBrowserFilter(enabled);
	}

	async mountServer(
		name: string,
		config: MCPServerConfig | undefined,
		options?: MCPMountOptions,
	): Promise<MCPServerSummary> {
		if (!this.#has(name)) throw outOfScope(name);
		return this.base.mountServer(name, config, options);
	}

	async unmountServer(name: string): Promise<void> {
		if (!this.#has(name)) throw outOfScope(name);
		await this.base.unmountServer(name);
	}

	async restartServer(name: string): Promise<MCPServerSummary> {
		if (!this.#has(name)) throw outOfScope(name);
		return this.base.restartServer(name);
	}

	isDiscovering(): boolean {
		return this.base.isDiscovering();
	}

	listServers(): MCPServerSummary[] {
		return this.base.listServers().filter(server => this.#has(server.name));
	}

	describeServer(name: string): MCPServerDetail | undefined {
		return this.#has(name) ? this.base.describeServer(name) : undefined;
	}
}
