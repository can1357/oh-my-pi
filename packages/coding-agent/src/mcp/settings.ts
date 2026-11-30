/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { logger, MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";
import { combine, effect, register } from "../config/registry";
import { isValidTimeoutMs, MCP_TIMEOUT_PHASES, type MCPTimeoutPhases, setMCPGlobalTimeouts } from "./timeout";

// MCP
export const cfgMcpEnableProjectConfig = register({
	id: "mcp.enableProjectConfig",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Project Config",
		description: "Load .mcp.json/mcp.json from project root",
	},
});

export const cfgMcpStartupTimeoutMs = register({
	id: "mcp.startupTimeoutMs",
	type: "number",
	default: 250,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Startup Window",
		description: "Wait this many milliseconds for initial MCP tool discovery; 0 waits until connections settle",
	},
});

export const cfgMcpTimeoutConnectMs = register({
	id: "mcp.timeout.connectMs",
	type: "number",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Connect Timeout",
		description:
			"Milliseconds allowed for an MCP server to connect and finish its handshake (default 30000); 0 disables. A server's mcp.json timeout (number or { connect }) overrides it",
	},
});

export const cfgMcpTimeoutCatalogMs = register({
	id: "mcp.timeout.catalogMs",
	type: "number",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Catalog Timeout",
		description:
			"Milliseconds allowed for listing an MCP server's tools, prompts and resources (default 30000); 0 disables. A server's mcp.json timeout (number or { catalog }) overrides it",
	},
});

export const cfgMcpTimeoutExecutionMs = register({
	id: "mcp.timeout.executionMs",
	type: "number",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Call Timeout",
		description:
			"Milliseconds allowed for MCP prompt retrieval, resource reads and tool calls; 0 disables. Unset keeps 30000 and, for tool calls, 600000 extended by progress. A server's mcp.json timeout (number or { execution }) overrides it",
	},
});
effect(
	combine({ connect: cfgMcpTimeoutConnectMs, catalog: cfgMcpTimeoutCatalogMs, execution: cfgMcpTimeoutExecutionMs }),
	timeouts => {
		const valid: MCPTimeoutPhases = {};
		for (const phase of MCP_TIMEOUT_PHASES) {
			const value = timeouts[phase];
			if (value === undefined) continue;
			if (isValidTimeoutMs(value)) valid[phase] = value;
			else
				logger.warn(
					`Ignoring invalid mcp.timeout.${phase}Ms setting; expected a non-negative integer of at most ${MAX_TIMER_DELAY_MS} ms`,
					{ value },
				);
		}
		setMCPGlobalTimeouts(valid);
	},
);

export const cfgMcpShared = register({
	id: "mcp.shared",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "Shared MCP Servers",
		description:
			"Run MCP servers through the daemon so every omp instance shares one process per server and a cached tool catalog. Servers that hold a session keep one process per instance (falls back to private servers when unavailable)",
	},
});

export const cfgMcpIdleStopMinutes = register({
	id: "mcp.idleStopMinutes",
	type: "number",
	default: 5,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Idle Stop",
		description: "Stop a shared MCP server after this many minutes without use; it restarts on the next request",
	},
});

export const cfgMcpEvalNamespaces = register({
	id: "mcp.evalNamespaces",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Eval Namespaces",
		description:
			"Expose each MCP server as an eval global (github.create_issue(...)) instead of top-level tools or tool commands",
	},
});

export const cfgMcpBuiltinTransforms = register({
	id: "mcp.builtinTransforms",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Built-in Transforms",
		description:
			"Skip recognized MCP servers that omp's own tools replace (Codex's node_repl while eval runs JavaScript)",
	},
});

export const cfgMcpRenderMarkdownResults = register({
	id: "mcp.renderMarkdownResults",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Markdown Results",
		description: "Render non-JSON MCP text results as Markdown in the transcript",
	},
});

export const cfgMcpNotifications = register({
	id: "mcp.notifications",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Update Injection",
		description: "Inject MCP resource updates into the agent conversation",
	},
});

export const cfgMcpNotificationDebounceMs = register({
	id: "mcp.notificationDebounceMs",
	type: "number",
	default: 500,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Notification Debounce",
		description:
			"Debounce window in milliseconds for MCP resource updates before injecting them into the conversation",
	},
});
