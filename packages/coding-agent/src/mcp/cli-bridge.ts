/**
 * MCP servers as shell commands (`mcp.cliShims`).
 *
 * While a session has CLI-bound MCP tools, it serves a private NDJSON socket
 * (`$OMP_MCP_SOCK`) that `omp mcp list|describe|call` talks to, and keeps a
 * bin/ dir of one-line shims (`<server> <tool> --flag val` runs
 * `omp mcp call <server> <tool> --flag val`) first on the bash tool's PATH.
 * Calls run through the eval bridge's MCP op, so approvals, ACP gates,
 * extension hooks and `local://mcp/…` landing stay the tool's own. Both are
 * removed when no tool is left, when the session id changes, on dispose, and
 * at process exit.
 */
import { createHash } from "node:crypto";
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
import { renderToolHelp, runToolCli, TOOL_CLI_INPUT_LIMIT_BYTES, type ToolCliResult } from "../exec/tool-cli";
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
/** Unix socket paths at or past this many bytes move to `/tmp`: macOS `sun_path` holds 104, its `$TMPDIR` ~50. */
const SOCKET_PATH_MAX_BYTES = 80;
/** One request line: stdin up to the tool CLI's input limit, JSON-escaped, plus argv. */
const REQUEST_MAX_BYTES = 2 * TOOL_CLI_INPUT_LIMIT_BYTES;
/** A client sends its whole request at connect (stdin is read first); a stalled one is dropped. */
const REQUEST_TIMEOUT_MS = 10_000;
/** Builtins and reserved words the shell runs before searching PATH: a shim by one of these names never runs. */
const SHELL_WORDS = new Set(
	`alias bg bind break builtin caller case cd command compgen complete compopt continue coproc declare dirs disown do
	done echo elif else enable esac eval exec exit export false fc fg fi for function getopts hash help history if in
	jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return select set shift shopt
	source suspend test then time times trap true type typeset ulimit umask unalias unset until wait while`.split(/\s+/),
);

/** `C:\Users\x` as Git Bash and the embedded shell also spell it, `/c/Users/x`; `\\host\share` as `//host/share`. */
export function toPosixPath(file: string): string {
	const slashed = file.replaceAll("\\", "/");
	const drive = /^([A-Za-z]):(?:\/|$)(.*)$/.exec(slashed);
	return drive ? `/${drive[1]!.toLowerCase()}/${drive[2]}` : slashed;
}

function envValue(
	env: Record<string, string | undefined>,
	name: string,
	platform: NodeJS.Platform,
): string | undefined {
	if (platform !== "win32") return env[name];
	const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
	return key === undefined ? undefined : env[key];
}

/** Whether `name` is a command on `env`'s PATH as a shell looks it up: `;` and the `PATHEXT` spellings on Windows. */
export function commandOnPath(
	name: string,
	env: Record<string, string | undefined> = Bun.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const windows = platform === "win32";
	const exts = windows
		? ["", ...(envValue(env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
		: [""];
	return (envValue(env, "PATH", platform) ?? "").split(windows ? ";" : ":").some(
		dir =>
			dir !== "" &&
			exts.some(ext => {
				const file = path.join(dir, name + ext);
				try {
					if (!fs.statSync(file).isFile()) return false;
					if (!windows) fs.accessSync(file, fs.constants.X_OK);
					return true;
				} catch {
					return false;
				}
			}),
	);
}

/**
 * Servers that get a shim: a safe name that is no shell builtin or keyword, no command already on PATH, and not
 * a case-insensitive repeat of an earlier one (one file on Windows and macOS).
 */
export function mcpShimServers(
	servers: Iterable<string>,
	onPath: (name: string) => boolean = name => commandOnPath(name),
): Set<string> {
	const shimmed = new Set<string>();
	const taken = new Set<string>();
	for (const server of servers) {
		const folded = server.toLowerCase();
		if (!SHIM_NAME_RE.test(server) || SHELL_WORDS.has(server) || taken.has(folded) || onPath(server)) continue;
		taken.add(folded);
		shimmed.add(server);
	}
	return shimmed;
}

/** One shim file under the session's bin/ dir. */
export interface MCPShimFile {
	name: string;
	body: string;
	mode: number;
}

/**
 * Shim files for `server`, running `omp` (`resolveCliEntryCmd()`): a `#!/bin/sh` script for the embedded shell
 * and Git Bash, its program spelled `/c/…` on Windows, and there a `.cmd` beside it for cmd.exe, PowerShell and
 * CreateProcess.
 */
export function mcpShimFiles(
	server: string,
	omp: readonly string[],
	platform: NodeJS.Platform = process.platform,
): MCPShimFile[] {
	const argv = [...omp, "mcp", "call", server];
	const windows = platform === "win32";
	const program = windows ? toPosixPath(argv[0]!) : argv[0]!;
	const line = [program, ...argv.slice(1)].map(quotePosixArgument).join(" ");
	const files = [{ name: server, body: `#!/bin/sh\nexec ${line} "$@"\n`, mode: 0o755 }];
	if (windows) {
		const cmd = argv.map(arg => `"${arg.replaceAll("%", "%%")}"`).join(" ");
		files.push({ name: `${server}.cmd`, body: `@${cmd} %*\r\n`, mode: 0o644 });
	}
	return files;
}

/** Endpoint name of a session in this process: 12 hex digits of SHA-256 over the pid and session id. */
export function mcpBridgeKey(sessionId: string, pid: number = process.pid): string {
	return createHash("sha256").update(`${pid}\0${sessionId}`).digest("hex").slice(0, 12);
}

/** `$OMP_MCP_SOCK`: a named pipe on Windows; else `<base>/omp/m-<key>.sock`, or `/tmp/omp-m-<key>.sock` when that is too long. */
export function mcpSocketPath(base: string, key: string, platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") return `\\\\.\\pipe\\omp-mcp-${key}`;
	const sock = path.posix.join(base, "omp", `m-${key}.sock`);
	return Buffer.byteLength(sock) < SOCKET_PATH_MAX_BYTES ? sock : `/tmp/omp-m-${key}.sock`;
}

/** System prompt section naming each CLI-bound server's command and tools; empty without tools. */
export function renderMCPCliHint(tools: readonly AgentTool[]): string {
	const servers = new Map<string, string[]>();
	for (const tool of tools) {
		const { server, tool: name } = route(tool);
		servers.set(server, [...(servers.get(server) ?? []), name]);
	}
	if (servers.size === 0) return "";
	const names = [...servers.keys()].sort();
	const shimmed = mcpShimServers(names);
	const rows = names.map(server => ({
		command: shimmed.has(server) ? server : `omp mcp call ${server}`,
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

function isRequest(value: Record<string, unknown>): value is Record<string, unknown> & MCPCliRequest {
	return (
		Array.isArray(value.argv) &&
		value.argv.every(arg => typeof arg === "string") &&
		typeof value.cwd === "string" &&
		typeof value.stdin === "string"
	);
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
	if (second === undefined || second === "--help" || second === "-h") return listing(tools, [first]);
	const tool = tools.find(candidate => route(candidate).server === first && route(candidate).tool === second);
	if (!tool) return done("", `omp mcp: unknown tool ${first} ${second}; run \`${first} --help\`\n`, 1);
	return { tool, rest: more };
}

/** A session's socket, shims and shell snapshot; nothing exists on disk until `mcp.cliShims` engages. */
export class MCPCliBridge {
	#sessionId: string | undefined;
	#sock = "";
	#dir = "";
	#bin = "";
	#server: Promise<net.Server> | undefined;
	#shims: string | undefined;
	#unregister: (() => void) | undefined;
	/** Open connections, each with the signal of the call it carries. */
	readonly #connections = new Map<net.Socket, AbortController>();

	constructor(
		readonly sessionId: () => string,
		readonly session: ToolSession,
		readonly tools: () => readonly AgentTool[],
		readonly enabled: () => boolean,
	) {
		this.#bind();
	}

	/** `$OMP_MCP_SOCK` of the current session id. */
	get sock(): string {
		this.#bind();
		return this.#sock;
	}

	/**
	 * The bash tool's shell layer while enabled: `$OMP_MCP_SOCK` and the shim dir first on PATH, set again
	 * after the shared snapshot's own `export PATH` by a per-session snapshot that sources it, and kept first
	 * on a per-command PATH (direnv). Native paths and `path.delimiter` throughout: the embedded shell splits
	 * PATH on `;` on Windows, and processes it starts read it natively.
	 */
	readonly shellLayer: ShellLayer = {
		env: env => (this.enabled() ? this.#withBin({ ...env, OMP_MCP_SOCK: this.sock }, true) : env),
		commandEnv: env => (this.enabled() ? this.#withBin(env, false) : env),
		snapshot: shared => {
			if (shared === null || !this.enabled()) return shared;
			this.#bind();
			this.#open();
			const file = path.join(this.#dir, `env-${Bun.hash(shared).toString(36)}.sh`);
			if (!fs.existsSync(file)) {
				const bin = `export PATH=${quotePosixArgument(this.#bin)}${path.delimiter}"$PATH"`;
				fs.writeFileSync(file, `source ${quotePosixArgument(shared)}\n${bin}\n`, { mode: 0o600 });
			}
			return file;
		},
	};

	/** Serve and shim the current CLI-bound tools; close the socket and drop the shims when none are left. */
	async sync(): Promise<void> {
		this.#bind();
		const tools = this.enabled() ? this.tools() : [];
		if (tools.length === 0) return this.#close();
		try {
			this.#open();
			this.#server ??= this.#listen();
			await this.#server;
			this.#writeShims([...new Set(tools.map(tool => route(tool).server))].sort());
		} catch (error) {
			logger.warn("MCP CLI bridge unavailable", { sock: this.#sock, error: String(error) });
			this.#close();
		}
	}

	/** Abort open calls, close and unlink the socket and delete the session dir; idempotent and synchronous for exit paths. */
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

	/** Retire the previous session id's endpoint and name this one's. */
	#bind(): void {
		const sessionId = this.sessionId();
		if (sessionId === this.#sessionId) return;
		this.dispose();
		this.#sessionId = sessionId;
		const key = mcpBridgeKey(sessionId);
		const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
		this.#sock = mcpSocketPath(base, key);
		this.#dir = path.join(base, "omp", `m-${key}`);
		this.#bin = path.join(this.#dir, "bin");
	}

	#withBin(env: Record<string, string>, always: boolean): Record<string, string> {
		this.#bind();
		const key = Object.keys(env).find(name => (isWindows ? name.toUpperCase() : name) === "PATH");
		if (key === undefined && !always) return env;
		const name = key ?? "PATH";
		return { ...env, [name]: `${this.#bin}${path.delimiter}${env[name] ?? ""}` };
	}

	#open(): void {
		if (this.#unregister) return;
		fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
		this.#unregister = postmortem.register("mcp-cli-bridge", () => this.dispose());
	}

	#close(): void {
		for (const [socket, call] of this.#connections) {
			call.abort();
			socket.destroy();
		}
		this.#connections.clear();
		const server = this.#server;
		if (!server) return;
		this.#server = undefined;
		this.#shims = undefined;
		void server.then(listening => listening.close()).catch(() => undefined);
		if (!isWindows) fs.rmSync(this.#sock, { force: true });
		fs.rmSync(this.#bin, { recursive: true, force: true });
	}

	async #listen(): Promise<net.Server> {
		const sock = this.#sock;
		if (!isWindows) fs.rmSync(sock, { force: true });
		const server = net.createServer(socket => this.#accept(socket));
		const { promise, resolve, reject } = Promise.withResolvers<net.Server>();
		server.once("error", reject);
		// The socket binds inside `listen`: create it private rather than chmod it after.
		const umask = isWindows ? undefined : process.umask(0o077);
		try {
			server.listen(sock, () => resolve(server));
		} finally {
			if (umask !== undefined) process.umask(umask);
		}
		await promise;
		if (!isWindows) fs.chmodSync(sock, 0o600);
		return server;
	}

	#writeShims(servers: string[]): void {
		const shimmed = [...mcpShimServers(servers)];
		const key = shimmed.join("\n");
		if (key === this.#shims) return;
		fs.rmSync(this.#bin, { recursive: true, force: true });
		fs.mkdirSync(this.#bin, { recursive: true, mode: 0o700 });
		const omp = resolveCliEntryCmd();
		for (const server of shimmed) {
			for (const shim of mcpShimFiles(server, omp)) {
				fs.writeFileSync(path.join(this.#bin, shim.name), shim.body, { mode: shim.mode });
			}
		}
		this.#shims = key;
	}

	/** Read one bounded request line, run it under a signal that aborts when the client leaves, reply, close. */
	#accept(socket: net.Socket): void {
		const call = new AbortController();
		this.#connections.set(socket, call);
		let buffer = "";
		let bytes = 0;
		const reply = (result: ToolCliResult) => {
			if (!socket.destroyed) socket.end(`${JSON.stringify(result)}\n`);
		};
		socket.setEncoding("utf8");
		socket.setTimeout(REQUEST_TIMEOUT_MS, () => socket.destroy());
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			this.#connections.delete(socket);
			call.abort();
		});
		socket.on("data", (chunk: string) => {
			bytes += Buffer.byteLength(chunk);
			if (bytes > REQUEST_MAX_BYTES) return socket.destroy();
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			socket.removeAllListeners("data");
			socket.setTimeout(0);
			this.#handle(buffer.slice(0, end), call.signal).then(reply, (error: unknown) =>
				reply(done("", `omp mcp: ${error instanceof Error ? error.message : String(error)}\n`, 1)),
			);
		});
	}

	async #handle(line: string, signal: AbortSignal): Promise<ToolCliResult> {
		let request: unknown;
		try {
			request = JSON.parse(line);
		} catch {
			return done("", "omp mcp: malformed request\n", 2);
		}
		if (!isRecord(request) || request.v !== MCP_CLI_WIRE_VERSION) {
			return done("", `omp mcp: this session speaks wire version ${MCP_CLI_WIRE_VERSION}; use its omp binary\n`, 2);
		}
		if (!isRequest(request)) return done("", "omp mcp: malformed request\n", 2);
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
					// `structured`: text the server also sent as structured content prints as that JSON, for `jq`.
					const value: unknown = await callSessionTool(
						EVAL_MCP_BRIDGE_NAME,
						{ tool: tool.name, label: `${server}.${name}`, args, structured: true },
						{ session: this.session, signal },
					);
					const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
					return done(text.endsWith("\n") ? text : `${text}\n`);
				},
			},
			signal,
		);
	}
}
