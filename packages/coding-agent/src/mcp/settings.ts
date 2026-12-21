/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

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

const NO_ALLOWED_SERVERS: readonly string[] = [];

/**
 * Session scope for MCP discovery: when non-empty, only the configured servers with these
 * names load; every other discovered server is skipped. `--only-mcp` sets it for one run.
 */
export const cfgMcpAllowedServers = register({
	id: "mcp.allowedServers",
	type: "array",
	default: NO_ALLOWED_SERVERS,
});

/**
 * ACP sessions skip on-disk MCP discovery: the host owns MCP through `session/new.mcpServers`.
 * Servers named here are still loaded from the on-disk configs into every ACP session, merged
 * with the host's list (a host server of the same name wins). Empty: ACP loads only host servers.
 */
export const cfgMcpAcpServers = register({
	id: "mcp.acpServers",
	type: "array",
	default: NO_ALLOWED_SERVERS,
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
			"Expose each MCP server as an eval global (github.create_issue(...)) instead of top-level tools or tool commands; servers over the namespace threshold get a namespace regardless",
	},
});

export const cfgMcpCliShims = register({
	id: "mcp.cliShims",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP CLI Shims",
		description:
			"Expose each MCP server as a shell command on bash's PATH (<server> <tool> --flag val, omp mcp list|describe|call) instead of top-level tools or tool commands",
	},
});

export const cfgMcpNamespaceThreshold = register({
	id: "mcp.namespaceThreshold",
	type: "number",
	default: 12,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "MCP Namespace Threshold",
		description:
			"Present an MCP server with more than this many tools as one namespace — an eval global and an mcp-<server> bash command — grouping its tools by shared name prefixes (auth_*, cloud_*); 0 disables",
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
