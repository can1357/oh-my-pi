/**
 * The `mcp.json` file format: source of the config types in `./types` and of the
 * published `src/config/mcp-schema.json` (`bun run gen:mcp-schema`).
 *
 * Runtime code imports only types from here, so startup never builds these schemas.
 */
import { fromJsonSchema, type } from "@oh-my-pi/omptype";
import { MCP_CONFIG_SCHEMA_URL, MCP_PLATFORMS, MCP_SERVER_NAME_MAX_LENGTH, MCP_SERVER_NAME_PATTERN } from "./types";

const stringMap = type({ "[string]": "string" });

const uniqueNames = fromJsonSchema({
	type: "array",
	items: { type: "string", minLength: 1 },
	uniqueItems: true,
}).as<string[]>();

const authConfig = type({
	"+": "reject",
	type: type("'oauth' | 'apikey'").describe("Auth strategy understood by OMP."),
	"credentialId?": type("string").describe("Stored OAuth credential id from agent auth storage."),
	"tokenUrl?": type("string").describe("Token endpoint persisted for refresh."),
	"clientId?": type("string").describe("OAuth client id persisted for refresh."),
	"clientSecret?": type("string").describe("OAuth client secret persisted for refresh."),
	"resource?": type("string").describe("MCP resource URI persisted for OAuth resource indicators."),
});

const oauthConfig = type({
	"+": "reject",
	"clientId?": "string",
	"clientSecret?": "string",
	"scope?": "string",
	"redirectUri?": "string",
	"callbackPort?": "1 <= number.integer <= 65535",
	"callbackPath?": "string",
	"prompt?": type("string").describe(
		'OAuth `prompt` parameter sent during authorization (default: omit unless the requested scope contains `offline_access`, which sends "consent"; set to "" to always omit).',
	),
}).describe("Explicit OAuth client settings for servers that need them during /mcp reauth or initial connect.");

const serverBase = type({
	"enabled?": type("boolean").describe("Whether OMP should try to connect this server (default: true)."),
	"timeout?": type("number >= 0").describe(
		"MCP request timeout in milliseconds (default: 30000, or 600000 for tool calls). Set to 0 to disable client-side MCP timeouts.",
	),
	"requestIdFormat?": type("'string' | 'number'").describe(
		'Encoding for outgoing JSON-RPC request ids (default: "number"). Use "string" for servers that need collision-resistant snowflake string ids instead of per-transport integers. OMP-specific: set it in an OMP-owned config (`.omp/mcp.json`, `~/.omp/agent/mcp.json`, a project `mcp.json`/`.mcp.json`, or an OMP plugin). Servers imported from another tool\'s config (Claude, Cursor, VS Code, Gemini, OpenCode, Windsurf) ignore it, since that key is not part of those formats.',
	),
	// Annotates the default for editors; a `type()` default would make the parsed field required.
	"instructions?": fromJsonSchema({ type: "boolean", default: true })
		.as<boolean>()
		.describe(
			"Include server-provided instructions in the system prompt. Set false to omit them without disabling the server or its tools. OMP-specific: supported by native config, standalone mcp.json/.mcp.json, and OMP extension packages; imported tool configs ignore it.",
		),
	"platforms?": fromJsonSchema({
		type: "array",
		items: { type: "string", enum: Object.keys(MCP_PLATFORMS) },
		uniqueItems: true,
	})
		.as<NodeJS.Platform[]>()
		.describe(
			"Operating systems (`process.platform` values) the server runs on. On any other platform discovery skips the server without starting it; `/mcp list` shows it under Other platforms. Omit to run everywhere. An explicit `/mcp enable <name>` (the user `enabledServers` list) overrides the skip. OMP-specific, like `instructions`.",
		),
	"auth?": authConfig,
	"oauth?": oauthConfig,
});

const stdioServer = type({
	"+": "reject",
	"...": serverBase,
	"type?": type("'stdio'").describe("Default transport when omitted."),
	command: type("string >= 1").describe("Executable to spawn."),
	"args?": type("string[]").describe("Arguments passed to the stdio server process."),
	"env?": stringMap.describe("Environment variables passed to the stdio process."),
	"cwd?": type("string").describe("Working directory used when spawning the stdio process."),
});

const httpServer = type({
	"+": "reject",
	"...": serverBase,
	type: type("'http'").describe("Streamable HTTP transport."),
	url: type("string >= 1").describe("MCP endpoint URL."),
	"headers?": stringMap.describe("HTTP headers sent with MCP requests."),
});

const sseServer = type({
	"+": "reject",
	"...": serverBase,
	type: type("'sse'").describe("Legacy SSE transport kept for compatibility. Prefer http for new configs."),
	url: type("string >= 1").describe("Legacy SSE endpoint URL."),
	"headers?": stringMap.describe("HTTP headers sent with the SSE transport."),
});

const serverNames = fromJsonSchema({
	type: "object",
	propertyNames: { maxLength: MCP_SERVER_NAME_MAX_LENGTH, pattern: MCP_SERVER_NAME_PATTERN.source },
}).as<Record<string, unknown>>();

const configFile = type({
	"+": "reject",
	"$schema?": type("string").describe("Optional schema reference for editor autocomplete and validation."),
	"mcpServers?": type({ "[string]": stdioServer.or(httpServer).or(sseServer) })
		.describe("Map of MCP server name to server configuration.")
		.and(serverNames),
	"disabledServers?": uniqueNames.describe(
		"User-level denylist for disabling discovered servers by name. Highest precedence: a server here is hidden regardless of any other source.",
	),
	"enabledServers?": uniqueNames.describe(
		"User-level allowlist that overrides a discovered server's `enabled: false` flag (e.g. when the source config is owned by another tool such as opencode.json) and keeps a server a built-in transform would drop. The denylist still wins.",
	),
});

export type MCPConfigFileEntry = typeof configFile.infer;
export type MCPAuthEntry = typeof authConfig.infer;
export type MCPOAuthEntry = typeof oauthConfig.infer;
export type MCPStdioServerEntry = typeof stdioServer.infer;
export type MCPHttpServerEntry = typeof httpServer.infer;
export type MCPSseServerEntry = typeof sseServer.infer;

/** JSON Schema published at {@link MCP_CONFIG_SCHEMA_URL} for editors. */
export function buildMcpConfigJsonSchema(): Record<string, unknown> {
	const { $schema, ...schema } = configFile.toJsonSchema({ target: "draft-2020-12", io: "input" });
	return {
		$schema,
		$id: MCP_CONFIG_SCHEMA_URL,
		title: "OMP MCP configuration",
		description:
			"Schema for mcp.json, .mcp.json, .omp/mcp.json, and ~/.omp/agent/mcp.json used by the OMP coding agent.",
		...schema,
	};
}
