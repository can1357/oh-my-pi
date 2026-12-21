/** `o2ctl mcp`: mount, inspect, reconnect, and unmount MCP servers from the embedded shell. */
import * as path from "node:path";
import type { ShellCommandRequest, ShellCommandResult } from "@oh-my-pi/pi-natives";
import { getMCPConfigPath, logger } from "@oh-my-pi/pi-utils";
import type { McpUpstreamStatus } from "../mcp/host/contract";
import { MCPManager, type MCPManagerApi, type MCPServerDetail, type MCPServerSummary } from "../mcp/manager";
import { hasMcpAuthorizationHeader } from "../mcp/oauth-credentials";
import { analyzeAuthError } from "../mcp/oauth-discovery";
import { type FoundMcpServer, findMcpServerForAuth, reauthorizeMcpServer } from "../mcp/oauth-reauth";
import { cfgMcpEnableProjectConfig } from "../mcp/settings";
import type { MCPServerConfig } from "../mcp/types";
import type { ToolSession } from "../tools";
import { openTernPage, type TernPage } from "../tools/browser/tern/user-page";
import { copyToClipboard } from "../utils/clipboard";
import { openPath } from "../utils/open";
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
	const found = await findMcpServerForAuth(name, session.cwd, manager instanceof MCPManager ? manager : undefined, {
		enableProjectConfig: cfgMcpEnableProjectConfig.get(session.settings),
	});
	// Mounting by name connects a server the config turns off, so that must not refuse its login.
	return found && { ...found, disabled: false };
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

function statusText(detail: MCPServerDetail): string {
	const lines = [
		`name: ${detail.name}`,
		`origin: ${detail.origin}`,
		`transport: ${detail.transport}`,
		`status: ${detail.status}`,
	];
	if (detail.runtime) lines.push(`runtime: ${describeRuntime(detail.runtime)}`);
	lines.push(
		`tools: ${detail.tools.length === 0 ? "none" : detail.tools.join(", ")}`,
		`resources: ${detail.resources}`,
		`resource templates: ${detail.resourceTemplates}`,
		`prompts: ${detail.prompts}`,
		`instructions: ${detail.instructions ? "yes" : "no"}`,
	);
	if (detail.error) lines.push(`error: ${detail.error}`);
	return `${lines.join("\n")}\n`;
}

function listRow(summary: MCPServerSummary): string {
	const row = `${summary.name}  ${summary.origin}  ${summary.transport}  ${summary.status}  ${countTools(summary.tools.length)}`;
	return summary.error ? `${row}  error: ${summary.error}` : row;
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
		case "unmount":
		case "status":
		case "reconnect": {
			const [name] = rest;
			if (!name || rest.length !== 1) return usage(`mcp ${action} takes a server name`);
			if (action === "status") {
				const detail = manager.describeServer(name);
				if (!detail) throw new Error(`unknown MCP server "${name}"`);
				return ok(statusText(detail));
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
		case "help":
			return usageHelp(MCP_USAGE);
		case undefined:
			return usage("mcp: missing subcommand");
		default:
			return usage(`mcp: unknown subcommand \`${action}\``);
	}
}
