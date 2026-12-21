/**
 * MCP servers as shell commands (`mcp.cliShims`).
 *
 * While a session has CLI-bound MCP tools, it serves a private NDJSON socket
 * (`$OMP_MCP_SOCK`) that `omp mcp list|describe|call` talks to, and keeps a
 * bin/ dir of one-line shims (`<server> <tool> --flag val` runs
 * `omp mcp call <server> <tool> --flag val`) first on the bash tool's PATH.
 * Calls run through the eval bridge's MCP op, so approvals, ACP gates,
 * extension hooks and `local://mcp/…` landing stay the tool's own. Both are
 * removed when no tool is left, on dispose, and at process exit.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { jsonSchemaToTypeScript, toolWireSchema } from "@oh-my-pi/pi-ai";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { callSessionTool } from "../eval/js/tool-bridge";
import type { ShellLayer } from "../exec/bash-executor";
import { renderToolHelp, runToolCli, type ToolCliResult } from "../exec/tool-cli";
import { previewSkillDescription } from "../extensibility/skill-descriptions";
import { resolveCliEntryCmd } from "../subprocess/worker-client";
import type { ToolSession } from "../tools";
import cliShimsHint from "../prompts/system/mcp-cli-shims.md" with { type: "text" };
import { quotePosixArgument } from "../utils/shell-quote";
import { MCP_CLI_WIRE_VERSION, type MCPCliRequest } from "./cli-client";
import { EVAL_MCP_BRIDGE_NAME } from "./eval-namespaces";
import { mcpToolRoute } from "./namespaces";

const SHIM_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const isWindows = process.platform === "win32";

/** Shim command for `server`, unless its name is unsafe or would shadow a command already on PATH. */
export function mcpShimName(server: string): string | undefined {
	return SHIM_NAME_RE.test(server) && !Bun.which(server) ? server : undefined;
}

/** System prompt section naming each CLI-bound server's command and tools; empty without tools. */
export function renderMCPCliHint(tools: readonly AgentTool[]): string {
	const servers = new Map<string, string[]>();
	for (const tool of tools) {
		const { server, tool: name } = route(tool);
		servers.set(server, [...(servers.get(server) ?? []), name]);
	}
	if (servers.size === 0) return "";
	const rows = [...servers.keys()].sort().map(server => ({
		command: mcpShimName(server) ?? `omp mcp call ${server}`,
		tools: servers.get(server)!.sort().join(", "),
	}));
	return prompt.render(cliShimsHint, { servers: rows }).trim();
}

function done(stdout: string, stderr = "", exitCode = 0): ToolCliResult {
	return { stdout, stderr, exitCode };
}

function route(tool: AgentTool): { server: string; tool: string } {
	return mcpToolRoute(tool)!;
}

function listing(tools: readonly AgentTool[], argv: string[]): ToolCliResult {
	const server = argv.find(arg => arg !== "--json");
	const rows = tools
		.filter(tool => server === undefined || route(tool).server === server)
		.map(tool => ({
			...route(tool),
			description: previewSkillDescription(tool.description ?? ""),
			params: jsonSchemaToTypeScript(toolWireSchema(tool))
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\s+/g, " "),
		}));
	if (server !== undefined && rows.length === 0) return done("", `omp mcp: unknown MCP server: ${server}\n`, 1);
	if (argv.includes("--json")) return done(`${JSON.stringify(rows, null, 2)}\n`);
	return done(rows.map(row => `${row.server} ${row.tool} ${row.params}  ${row.description}\n`).join(""));
}

/** The tool `argv` names (`server.tool`, `server/tool` or `server tool`) and the argv left for it. */
function resolve(tools: readonly AgentTool[], argv: string[]): { tool: AgentTool; rest: string[] } | ToolCliResult {
	const [first, second, ...more] = argv;
	if (first === undefined) return done("", "omp mcp: missing <server.tool>\n", 2);
	const exact = tools.find(tool => {
		const { server, tool: name } = route(tool);
		return first === `${server}.${name}` || first === `${server}/${name}`;
	});
	if (exact) return { tool: exact, rest: argv.slice(1) };
	if (!tools.some(tool => route(tool).server === first)) {
		return done("", `omp mcp: unknown MCP server or tool: ${first}; run \`omp mcp list\`\n`, 1);
	}
	if (second === undefined || second === "list" || second === "--help" || second === "-h")
		return listing(tools, [first]);
	const tool = tools.find(candidate => route(candidate).server === first && route(candidate).tool === second);
	if (!tool) return done("", `omp mcp: unknown tool ${first} ${second}; run \`${first} --help\`\n`, 1);
	return { tool, rest: more };
}

/** A session's socket, shims and shell snapshot; nothing exists on disk until `mcp.cliShims` engages. */
export class MCPCliBridge {
	readonly sock: string;
	readonly #dir: string;
	readonly #bin: string;
	#server: Promise<net.Server> | undefined;
	#shims: string | undefined;
	#unregister: (() => void) | undefined;

	constructor(
		sessionId: string,
		readonly session: ToolSession,
		readonly tools: () => readonly AgentTool[],
		readonly enabled: () => boolean,
	) {
		const base = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "omp");
		this.sock = isWindows ? `\\\\.\\pipe\\omp-mcp-${sessionId}` : path.join(base, `mcp-${sessionId}.sock`);
		this.#dir = path.join(base, `mcp-${sessionId}`);
		this.#bin = path.join(this.#dir, "bin");
	}

	/**
	 * The bash tool's shell layer while enabled: `$OMP_MCP_SOCK` and the shim dir first on PATH, set again
	 * after the shared snapshot's own `export PATH` by a per-session snapshot that sources it.
	 */
	readonly shellLayer: ShellLayer = {
		env: env => {
			if (!this.enabled()) return env;
			const key = Object.keys(env).find(name => name.toUpperCase() === "PATH") ?? "PATH";
			return { ...env, OMP_MCP_SOCK: this.sock, [key]: `${this.#bin}${path.delimiter}${env[key] ?? ""}` };
		},
		snapshot: shared => {
			if (shared === null || !this.enabled()) return shared;
			this.#open();
			const file = path.join(this.#dir, `env-${Bun.hash(shared).toString(36)}.sh`);
			if (!fs.existsSync(file)) {
				const body = `source ${quotePosixArgument(shared)}\nexport PATH=${quotePosixArgument(this.#bin)}:"$PATH"\n`;
				fs.writeFileSync(file, body, { mode: 0o600 });
			}
			return file;
		},
	};

	/** Serve and shim the current CLI-bound tools; close the socket and drop the shims when none are left. */
	async sync(): Promise<void> {
		const tools = this.enabled() ? this.tools() : [];
		if (tools.length === 0) return this.#close();
		try {
			this.#open();
			this.#server ??= this.#listen();
			await this.#server;
			this.#writeShims([...new Set(tools.map(tool => route(tool).server))].sort());
		} catch (error) {
			logger.warn("MCP CLI bridge unavailable", { sock: this.sock, error: String(error) });
			this.#close();
		}
	}

	/** Close and unlink the socket and delete the session dir; idempotent and synchronous for exit paths. */
	dispose(): void {
		this.#close();
		if (!this.#unregister) return;
		this.#unregister();
		this.#unregister = undefined;
		fs.rmSync(this.#dir, { recursive: true, force: true });
		try {
			fs.rmdirSync(path.dirname(this.#dir));
		} catch {}
	}

	#open(): void {
		if (this.#unregister) return;
		fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
		this.#unregister = postmortem.register("mcp-cli-bridge", () => this.dispose());
	}

	#close(): void {
		const server = this.#server;
		if (!server) return;
		this.#server = undefined;
		this.#shims = undefined;
		void server.then(listening => listening.close()).catch(() => undefined);
		if (!isWindows) fs.rmSync(this.sock, { force: true });
		fs.rmSync(this.#bin, { recursive: true, force: true });
	}

	async #listen(): Promise<net.Server> {
		if (!isWindows) fs.rmSync(this.sock, { force: true });
		const server = net.createServer(socket => {
			let buffer = "";
			socket.setEncoding("utf8");
			socket.on("error", () => socket.destroy());
			socket.on("data", chunk => {
				buffer += chunk;
				const end = buffer.indexOf("\n");
				if (end < 0) return;
				socket.removeAllListeners("data");
				void this.#handle(buffer.slice(0, end)).then(result => socket.end(`${JSON.stringify(result)}\n`));
			});
		});
		const { promise, resolve, reject } = Promise.withResolvers<net.Server>();
		server.once("error", reject);
		server.listen(this.sock, () => resolve(server));
		await promise;
		if (!isWindows) fs.chmodSync(this.sock, 0o600);
		return server;
	}

	#writeShims(servers: string[]): void {
		const key = servers.join("\n");
		if (key === this.#shims) return;
		fs.rmSync(this.#bin, { recursive: true, force: true });
		fs.mkdirSync(this.#bin, { recursive: true, mode: 0o700 });
		const omp = resolveCliEntryCmd();
		for (const server of servers) {
			const name = mcpShimName(server);
			if (!name) continue;
			if (isWindows) {
				const line = `@${[...omp, "mcp", "call", server].map(arg => `"${arg}"`).join(" ")} %*\r\n`;
				fs.writeFileSync(path.join(this.#bin, `${name}.cmd`), line);
			} else {
				const line = [...omp, "mcp", "call", server].map(quotePosixArgument).join(" ");
				fs.writeFileSync(path.join(this.#bin, name), `#!/bin/sh\nexec ${line} "$@"\n`, { mode: 0o755 });
			}
		}
		this.#shims = key;
	}

	async #handle(line: string): Promise<ToolCliResult> {
		let request: MCPCliRequest;
		try {
			request = JSON.parse(line);
		} catch {
			return done("", "omp mcp: malformed request\n", 2);
		}
		if (!isRecord(request) || request.v !== MCP_CLI_WIRE_VERSION || !Array.isArray(request.argv)) {
			return done("", `omp mcp: this session speaks wire version ${MCP_CLI_WIRE_VERSION}; use its omp binary\n`, 2);
		}
		const tools = this.enabled() ? this.tools() : [];
		const [op, ...argv] = request.argv;
		if (op === "list") return listing(tools, argv);
		if (op !== "call" && op !== "describe") return done("", `omp mcp: unknown command: ${op}\n`, 2);
		const resolved = resolve(tools, argv);
		if (!("tool" in resolved)) return resolved;
		const { tool, rest } = resolved;
		const { server, tool: name } = route(tool);
		const definition = { name: `${server} ${name}`, description: tool.description, schema: toolWireSchema(tool) };
		if (op === "describe") {
			return done(`${renderToolHelp(definition)}\nJSON schema:\n${JSON.stringify(definition.schema, null, 2)}\n`);
		}
		const argvForTool = rest.length === 0 && request.stdin.trim() ? ["-"] : rest;
		return runToolCli(
			{ name: definition.name, argv: argvForTool, cwd: request.cwd, stdin: request.stdin },
			{
				definition: async () => definition,
				call: async (_name, args) => {
					const value: unknown = await callSessionTool(
						EVAL_MCP_BRIDGE_NAME,
						{ tool: tool.name, label: `${server}.${name}`, args },
						{ session: this.session },
					);
					// Text the server also sent as structured content prints as that JSON, for `jq`.
					const plain =
						isRecord(value) && isRecord(value.structured) && Object.keys(value).length === 2
							? value.structured
							: value;
					const text = typeof plain === "string" ? plain : JSON.stringify(plain, null, 2);
					return done(text.endsWith("\n") ? text : `${text}\n`);
				},
			},
		);
	}
}
