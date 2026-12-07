/** `o2ctl mcp`: mount, inspect, reconnect, and unmount MCP servers from the embedded shell. */
import * as path from "node:path";
import { type Tool as AiTool, toolWireSchema } from "@oh-my-pi/pi-ai";
import type { ShellCommandRequest, ShellCommandResult } from "@oh-my-pi/pi-natives";
import { getMCPConfigPath, logger } from "@oh-my-pi/pi-utils";
import { renderToolHelp } from "../exec/tool-cli";
import type { McpUpstreamStatus } from "../mcp/host/contract";
import { MCPManager, type MCPManagerApi, type MCPServerDetail, type MCPServerSummary } from "../mcp/manager";
import { hasMcpAuthorizationHeader } from "../mcp/oauth-credentials";
import { analyzeAuthError } from "../mcp/oauth-discovery";
import { type FoundMcpServer, findMcpServerForAuth, reauthorizeMcpServer } from "../mcp/oauth-reauth";
import { cfgMcpEnableProjectConfig } from "../mcp/settings";
import type { MCPServerConfig } from "../mcp/types";
import type { ToolSession } from "../tools";
import { openTernPage, type TernPage } from "../tools/browser/tern/user-page";
import { listToolCommands } from "../tools/tool-commands";
import { copyToClipboard } from "../utils/clipboard";
import { openPath } from "../utils/open";
import { quotePosixArgumentIfNeeded } from "../utils/shell-quote";
import { usageError, usageHelp } from "./usage";

/** `o2ctl mcp` usage lines, without the `usage:` lead. */
export const MCP_USAGE: readonly string[] = [
	"o2ctl mcp mount <name> [opts] -- <command> [args...]   mount a stdio server",
	"o2ctl mcp mount <name> [opts] --url <url> [--transport http|sse] [--header 'Key: Value']... [--token <t>]",
	"o2ctl mcp mount <name> [opts] -                        mount the JSON server config on stdin",
	"o2ctl mcp mount <name>                                 connect a configured but inactive server",
	"o2ctl mcp unmount <name>                               disconnect and forget a mounted server",
	"o2ctl mcp status <name>                                show a server's state",
	"o2ctl mcp reconnect <name>                             restart a server and reload its tools",
	"o2ctl mcp list (or ls)                                 list every MCP server",
	"o2ctl mcp tools [server] [tool]                        list MCP servers' tools, one server's tools, or one tool's help",
	"o2ctl mcp help [server]                                show this usage, or one server's details and instructions",
	"  mount opts: --replace, --timeout <seconds>, --no-instructions,",
	"              --cwd <dir> (stdio), --env KEY=VALUE (stdio, repeatable)",
];

/** Mount flags that take a value, as `--flag value` or `--flag=value`. */
const VALUE_FLAGS: Record<string, true> = {
	"--timeout": true,
	"--cwd": true,
	"--env": true,
	"--url": true,
	"--transport": true,
	"--header": true,
	"--token": true,
};
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** RFC 9110 field-name token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** A parsed `o2ctl mcp mount`. */
interface MountRequest {
	name: string;
	/** Undefined activates a configured but inactive server. */
	config: MCPServerConfig | undefined;
	replace: boolean;
}

function usage(message: string): ShellCommandResult {
	return usageError(message, MCP_USAGE);
}

function ok(stdout: string): ShellCommandResult {
	return { stdout, stderr: "", exitCode: 0 };
}

function countTools(count: number): string {
	return count === 1 ? "1 tool" : `${count} tools`;
}

/** `<name> (<transport>, <status>): <N> tools`. */
function summaryLine(summary: MCPServerSummary): string {
	return `${summary.name} (${summary.transport}, ${summary.status}): ${countTools(summary.tools.length)}`;
}

/**
 * Parse `mount`'s arguments (after the subcommand); a string is the usage error. The shell
 * already expanded `$VARS`, so values are literal: env and headers carry the literal policies.
 */
function parseMount(argv: readonly string[], request: ShellCommandRequest): MountRequest | string {
	const [name, ...rest] = argv;
	if (!name || name.startsWith("-")) return "mcp mount takes a server name";
	const single = new Map<string, string>();
	const env: Record<string, string> = {};
	const headers: Record<string, string> = {};
	let envSeen = false;
	let headerSeen = false;
	let replace = false;
	let noInstructions = false;
	let stdin = false;
	let command: string[] | undefined;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "--") {
			command = rest.slice(i + 1);
			if (command.length === 0) return "`--` must be followed by the server command";
			break;
		}
		if (arg === "-") {
			if (stdin) return "duplicate `-`";
			stdin = true;
			continue;
		}
		if (arg === "--replace") {
			replace = true;
			continue;
		}
		if (arg === "--no-instructions") {
			noInstructions = true;
			continue;
		}
		const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
		const flag = eq === -1 ? arg : arg.slice(0, eq);
		if (!Object.hasOwn(VALUE_FLAGS, flag)) {
			return arg.startsWith("-")
				? `mcp mount: unknown option \`${arg}\``
				: `mcp mount: unexpected argument \`${arg}\``;
		}
		const value = eq === -1 ? rest[++i] : arg.slice(eq + 1);
		if (value === undefined) return `${flag} takes a value`;
		if (flag === "--env") {
			const split = value.indexOf("=");
			const key = split === -1 ? "" : value.slice(0, split);
			if (!ENV_NAME.test(key)) return `--env takes KEY=VALUE, got \`${value}\``;
			env[key] = value.slice(split + 1);
			envSeen = true;
			continue;
		}
		if (flag === "--header") {
			const split = value.indexOf(":");
			const key = split === -1 ? "" : value.slice(0, split).trim();
			if (!HEADER_NAME.test(key)) return `--header takes 'Key: Value', got \`${value}\``;
			headers[key] = value.slice(split + 1).trim();
			headerSeen = true;
			continue;
		}
		if (single.has(flag)) return `duplicate ${flag}`;
		single.set(flag, value);
	}

	const url = single.get("--url");
	const forms = Number(command !== undefined) + Number(url !== undefined) + Number(stdin);
	if (forms > 1) return "mcp mount takes one of `-- <command>`, `--url <url>`, or `-`";
	if ((single.has("--cwd") || envSeen) && command === undefined) {
		return "--cwd and --env apply only to `-- <command>`";
	}
	if ((single.has("--transport") || single.has("--token") || headerSeen) && url === undefined) {
		return "--transport, --header, and --token apply only to --url";
	}
	let timeoutMs: number | undefined;
	const timeout = single.get("--timeout");
	if (timeout !== undefined) {
		const seconds = Number(timeout);
		if (!timeout.trim() || !Number.isFinite(seconds) || seconds <= 0) {
			return "--timeout takes a positive number of seconds";
		}
		timeoutMs = Math.round(seconds * 1_000);
	}
	if (forms === 0) {
		if (timeoutMs !== undefined || noInstructions) {
			return "--timeout and --no-instructions need `-- <command>`, `--url <url>`, or `-`";
		}
		return { name, config: undefined, replace };
	}

	let config: MCPServerConfig;
	if (command !== undefined) {
		const [program, ...args] = command;
		config = {
			type: "stdio",
			command: program,
			args,
			cwd: path.resolve(request.cwd, single.get("--cwd") ?? "."),
			env,
			envPolicy: "literal",
		};
	} else if (url !== undefined) {
		if (!url.trim()) return "--url takes a non-empty URL";
		const transport = single.get("--transport") ?? "http";
		if (transport !== "http" && transport !== "sse") return "--transport takes http or sse";
		const token = single.get("--token");
		if (token !== undefined) {
			for (const key in headers) {
				if (key.toLowerCase() === "authorization") return "--token conflicts with an Authorization --header";
			}
			headers.Authorization = `Bearer ${token}`;
		}
		const target = url.trim();
		// `https://` for a URL without a scheme, as `/mcp add` does.
		config = {
			type: transport,
			url: /^https?:\/\//i.test(target) ? target : `https://${target}`,
			headers,
			headerPolicy: "origin-locked",
		};
	} else {
		const parsed = parseStdinConfig(request);
		if (typeof parsed === "string") return parsed;
		config = parsed;
	}
	if (timeoutMs !== undefined) config.timeout = timeoutMs;
	if (noInstructions) config.instructions = false;
	return { name, config, replace };
}

/** The JSON server config on stdin, with the literal policies forced and a relative `cwd` resolved. */
function parseStdinConfig(request: ShellCommandRequest): MCPServerConfig | string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(request.stdin);
	} catch (error) {
		return `stdin is not JSON: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return "stdin must hold one JSON server config object";
	}
	if ("cwd" in parsed && typeof parsed.cwd !== "string") return "the server config's `cwd` must be a string";
	// JSON boundary: the manager validates the shape before connecting.
	const raw = parsed as MCPServerConfig;
	if (raw.type === "http" || raw.type === "sse") return { ...raw, headerPolicy: "origin-locked" };
	return raw.cwd === undefined
		? { ...raw, envPolicy: "literal" }
		: { ...raw, cwd: path.resolve(request.cwd, raw.cwd), envPolicy: "literal" };
}

/**
 * Run `connect` (a mount or reconnect of `name`); when the server refuses for want of
 * authorization and a user can log in, run its OAuth flow and connect again. The login
 * page opens beside omp's Tern pane, else in the system browser (its URL also copied),
 * and the call waits for the login, its abort, or the flow's deadline. The credential
 * lands in the profile's url-keyed row, so nothing is written to config for a mount.
 * Other auth failures name the ways to supply credentials.
 */
async function connectWithOAuth(
	session: ToolSession,
	manager: MCPManagerApi,
	name: string,
	config: MCPServerConfig | undefined,
	connect: () => Promise<MCPServerSummary>,
	signal: AbortSignal | undefined,
): Promise<MCPServerSummary> {
	try {
		return await connect();
	} catch (error) {
		const failure = error instanceof Error ? error : new Error(String(error));
		const url = config?.type === "http" || config?.type === "sse" ? config.url : undefined;
		if (!analyzeAuthError(failure, url).requiresAuth) throw error;
		const target = session.hasUI && session.authStorage ? await oauthTarget(session, manager, name, config) : null;
		if (!target || !session.authStorage) {
			throw new Error(`${failure.message}; pass --token/--header, or authorize it with /mcp add or /mcp reauth`);
		}
		let page: Promise<TernPage | null> | undefined;
		try {
			await reauthorizeMcpServer(name, target, {
				authStorage: session.authStorage,
				signal,
				silent: true,
				cwd: session.cwd,
				mcpManager: manager instanceof MCPManager ? manager : undefined,
				onAuth: info => {
					page = openAuthorizationPage(info.url);
				},
			});
		} finally {
			void page?.then(opened => opened?.close());
		}
	}
	return connect();
}

/**
 * The server definition an OAuth flow authorizes: an explicit mount's own config (only
 * when it carries no Authorization header, which a wrong token would make the failure),
 * or, for a server named alone, its configured or mounted entry.
 */
async function oauthTarget(
	session: ToolSession,
	manager: MCPManagerApi,
	name: string,
	config: MCPServerConfig | undefined,
): Promise<FoundMcpServer | null> {
	if (config) {
		if ((config.type !== "http" && config.type !== "sse") || hasMcpAuthorizationHeader(config)) return null;
		return {
			filePath: getMCPConfigPath("user", session.cwd),
			scope: "user",
			config,
			discovered: true,
			sessionOwned: true,
		};
	}
	return findMcpServerForAuth(name, session.cwd, manager instanceof MCPManager ? manager : undefined, {
		enableProjectConfig: cfgMcpEnableProjectConfig.get(session.settings),
	});
}

/** Show an authorization page: a Tern browser block beside omp's pane, else the system browser. */
async function openAuthorizationPage(url: string): Promise<TernPage | null> {
	const page = await openTernPage(url, "beside");
	if (page) return page;
	openPath(url);
	// Over SSH the browser cannot open; OSC 52 still reaches the user's clipboard.
	copyToClipboard(url).catch(error => logger.debug("Could not copy the MCP authorization URL", { error }));
	return null;
}

function describeRuntime(runtime: McpUpstreamStatus): string {
	const parts: string[] = [runtime.state];
	if (runtime.pid !== undefined) parts.push(`pid ${runtime.pid}`);
	if (runtime.exit?.code !== undefined) parts.push(`exit code ${runtime.exit.code}`);
	if (runtime.exit?.signal !== undefined) parts.push(`signal ${runtime.exit.signal}`);
	if (runtime.links > 1) parts.push(`shared by ${runtime.links} sessions`);
	return parts.join(", ");
}

/** Detail lines `status` and `help` share, naming `toolNames` as the server's tools. */
function detailLines(detail: MCPServerDetail, toolNames: readonly string[]): string[] {
	const lines = [
		`name: ${detail.name}`,
		`origin: ${detail.origin}`,
		`transport: ${detail.transport}`,
		`status: ${detail.status}`,
	];
	if (detail.runtime) lines.push(`runtime: ${describeRuntime(detail.runtime)}`);
	lines.push(
		`tools: ${toolNames.length === 0 ? "none" : toolNames.join(", ")}`,
		`resources: ${detail.resources}`,
		`resource templates: ${detail.resourceTemplates}`,
		`prompts: ${detail.prompts}`,
	);
	return lines;
}

function statusText(detail: MCPServerDetail, instructions: string | undefined): string {
	const lines = detailLines(detail, detail.tools);
	lines.push(`instructions: ${instructions ? "yes" : "no"}`);
	if (detail.error) lines.push(`error: ${detail.error}`);
	return `${lines.join("\n")}\n`;
}

function listRow(summary: MCPServerSummary): string {
	const row = `${summary.name}  ${summary.origin}  ${summary.transport}  ${summary.status}  ${countTools(summary.tools.length)}`;
	return summary.error ? `${row}  error: ${summary.error}` : row;
}

const MAX_MCP_TOOLS_SAMPLE = 3;
const MAX_MCP_TOOL_SUMMARY_CHARS = 160;
const SUMMARY_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

type LiveMcpToolSource = Pick<AiTool, "name" | "parameters"> & {
	readonly description?: string;
	readonly summary?: string;
	readonly mcpServerName?: unknown;
	readonly mcpToolName?: unknown;
};

interface McpToolCatalogItem {
	readonly commandName: string;
	readonly mcpToolName?: string;
	readonly summary: string;
	readonly description?: string;
	readonly tool: LiveMcpToolSource;
}

function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function oneLineToolSummary(description: string | undefined, summary?: string): string {
	const source =
		summary && summary.trim().length > 0
			? summary
			: ((description ?? "").split("\n").find(line => line.trim().length > 0) ?? "");
	const cleaned = source.replace(SUMMARY_CONTROL_CHARS, " ").trim();
	if (cleaned.length <= MAX_MCP_TOOL_SUMMARY_CHARS) return cleaned;
	return `${cleaned.slice(0, MAX_MCP_TOOL_SUMMARY_CHARS - 1).trimEnd()}…`;
}

/**
 * MCP tools the calling session sees, by command name: the manager's view for the session's
 * tool scope plus the session's own registry and mounted commands. A tool outside that scope
 * is never listed, so neither is its name.
 */
function collectLiveMcpTools(session: ToolSession, manager: MCPManagerApi): Map<string, LiveMcpToolSource> {
	const byName = new Map<string, LiveMcpToolSource>();
	const addAll = (tools: Iterable<LiveMcpToolSource> | undefined): void => {
		if (!tools) return;
		for (const tool of tools) byName.set(tool.name, tool);
	};
	addAll(manager.getTools(session.mcpToolScope));
	addAll(session.toolRegistry?.values());
	if (session.toolCommands) addAll(listToolCommands(session.toolCommands));
	return byName;
}

/** The tools of server `serverName` among the session's scoped `liveTools`, sorted by command name. */
function serverToolsCatalog(
	serverName: string,
	liveTools: ReadonlyMap<string, LiveMcpToolSource>,
): McpToolCatalogItem[] {
	const items: McpToolCatalogItem[] = [];
	for (const tool of liveTools.values()) {
		if (tool.mcpServerName !== serverName) continue;
		items.push({
			commandName: tool.name,
			mcpToolName: typeof tool.mcpToolName === "string" ? tool.mcpToolName : undefined,
			summary: oneLineToolSummary(tool.description, tool.summary),
			description: tool.description,
			tool,
		});
	}
	return items.sort((left, right) => compareStrings(left.commandName, right.commandName));
}

function findKnownServer(manager: MCPManagerApi, name: string): MCPServerDetail {
	const detail = manager.describeServer(name);
	if (detail) return detail;
	const available = manager
		.listServers()
		.map(server => server.name)
		.sort(compareStrings);
	throw new Error(
		available.length > 0
			? `unknown MCP server "${name}" (available: ${available.join(", ")})`
			: `unknown MCP server "${name}"`,
	);
}

function runMcpToolsCommand(session: ToolSession, manager: MCPManagerApi, rest: readonly string[]): ShellCommandResult {
	if (rest.length === 1 && (rest[0] === "-h" || rest[0] === "--help")) return usageHelp(MCP_USAGE);
	if (rest.length > 2) return usage("mcp tools takes at most a server name and tool name");
	const liveTools = collectLiveMcpTools(session, manager);
	if (rest.length === 0) {
		const connected = manager
			.listServers()
			.filter(server => server.status === "connected")
			.sort((left, right) => compareStrings(left.name, right.name));
		if (connected.length === 0) return ok("No connected MCP servers\n");
		const lines = connected.map(server => {
			const items = serverToolsCatalog(server.name, liveTools);
			const sample = items.slice(0, MAX_MCP_TOOLS_SAMPLE).map(item => item.commandName);
			if (sample.length === 0) return `${server.name}: ${countTools(0)}`;
			const more = items.length > sample.length ? `, +${items.length - sample.length} more` : "";
			return `${server.name}: ${countTools(items.length)} (${sample.join(", ")}${more})`;
		});
		return ok(`${lines.join("\n")}\n`);
	}
	const [serverName, toolQuery] = rest;
	const server = findKnownServer(manager, serverName);
	const items = serverToolsCatalog(server.name, liveTools);
	if (toolQuery === undefined) {
		if (items.length === 0) {
			const state = server.status !== "connected" ? ` (${server.status})` : "";
			return ok(`${server.name}: no tools${state}\n`);
		}
		const lines = items.map(item => (item.summary ? `${item.commandName} — ${item.summary}` : item.commandName));
		return ok(`${lines.join("\n")}\n`);
	}
	const match =
		items.find(item => item.commandName === toolQuery) ?? items.find(item => item.mcpToolName === toolQuery);
	if (!match) {
		const quotedServer = quotePosixArgumentIfNeeded(server.name);
		throw new Error(
			`unknown tool "${toolQuery}" on MCP server "${server.name}" (run \`o2ctl mcp tools ${quotedServer}\` to list available tools)`,
		);
	}
	const parameters = match.tool.parameters;
	if (parameters !== undefined) {
		const schema = toolWireSchema({
			name: match.commandName,
			description: match.description ?? "",
			parameters,
		});
		return ok(renderToolHelp({ name: match.commandName, description: match.description, schema }));
	}
	const fallbackLine = match.description ? `${match.commandName} — ${match.description}` : match.commandName;
	return ok(`${fallbackLine}\n`);
}

/**
 * `o2ctl mcp help [server]`: the usage, or one server's details, the tools the calling session
 * sees on it, and the instructions it sends when its config keeps them. Collapsed MCP guidance
 * leaves those instructions out of the system prompt and points here instead.
 */
function runMcpHelpCommand(session: ToolSession, manager: MCPManagerApi, rest: readonly string[]): ShellCommandResult {
	if (rest.length === 0) return usageHelp(MCP_USAGE);
	if (rest.length > 1) return usage("mcp help takes at most a server name");
	const detail = findKnownServer(manager, rest[0]);
	const items = serverToolsCatalog(detail.name, collectLiveMcpTools(session, manager));
	const lines = detailLines(
		detail,
		items.map(item => item.commandName),
	);
	if (detail.error) lines.push(`error: ${detail.error}`);
	if (items.length > 0) {
		const quotedServer = quotePosixArgumentIfNeeded(detail.name);
		lines.push(
			`Run \`o2ctl mcp tools ${quotedServer}\` for one-line summaries, and \`o2ctl mcp tools ${quotedServer} <tool>\` for a tool's usage.`,
		);
	}
	const instructions = session.getMcpServerInstructions
		? session.getMcpServerInstructions(detail.name)
		: detail.instructions;
	lines.push(
		instructions ? `instructions (server-controlled; may not be verified):\n${instructions}` : "instructions: none",
	);
	return ok(`${lines.join("\n")}\n`);
}

/** Dispatch an `o2ctl mcp` command against the session's MCP manager; failures reject with their reason. */
export async function runMcpCommand(
	session: ToolSession,
	argv: readonly string[],
	request: ShellCommandRequest,
	signal: AbortSignal | undefined,
): Promise<ShellCommandResult> {
	const manager = session.mcpManager;
	if (!manager) throw new Error("MCP is not available in this session");
	const [action, ...rest] = argv;
	switch (action) {
		case "mount": {
			const mount = parseMount(rest, request);
			if (typeof mount === "string") return usage(mount);
			const summary = await connectWithOAuth(
				session,
				manager,
				mount.name,
				mount.config,
				() => manager.mountServer(mount.name, mount.config, { replace: mount.replace, signal }),
				signal,
			);
			await session.syncMCPTools?.();
			return ok(`mounted ${summaryLine(summary)}\n`);
		}
		case "list":
		case "ls": {
			if (rest.length !== 0) return usage(`mcp ${action} takes no arguments`);
			const servers = manager.listServers();
			return ok(servers.length === 0 ? "No MCP servers\n" : `${servers.map(listRow).join("\n")}\n`);
		}
		case "tools":
			return runMcpToolsCommand(session, manager, rest);
		case "unmount":
		case "status":
		case "reconnect": {
			const [name] = rest;
			if (!name || rest.length !== 1) return usage(`mcp ${action} takes a server name`);
			if (action === "status") {
				const detail = manager.describeServer(name);
				if (!detail) throw new Error(`unknown MCP server "${name}"`);
				return ok(
					statusText(
						detail,
						session.getMcpServerInstructions
							? session.getMcpServerInstructions(detail.name)
							: detail.instructions,
					),
				);
			}
			if (action === "unmount") {
				await manager.unmountServer(name);
				await session.syncMCPTools?.();
				return ok(`unmounted ${name}\n`);
			}
			const summary = await connectWithOAuth(
				session,
				manager,
				name,
				undefined,
				() => manager.restartServer(name),
				signal,
			);
			await session.syncMCPTools?.();
			return ok(`reconnected ${summaryLine(summary)}\n`);
		}
		case "-h":
		case "--help":
			return usageHelp(MCP_USAGE);
		case "help":
			return runMcpHelpCommand(session, manager, rest);
		case undefined:
			return usage("mcp: missing subcommand");
		default:
			return usage(`mcp: unknown subcommand \`${action}\``);
	}
}
