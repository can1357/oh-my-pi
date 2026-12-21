/**
 * `omp mcp list|describe|call`: a thin client of the session's MCP CLI
 * bridge (`$OMP_MCP_SOCK`, see `cli-bridge.ts`). The argv goes to the session
 * unparsed, which resolves the tool and binds flags against its schema; this
 * process only forwards stdin and prints the reply.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import { TOOL_CLI_INPUT_LIMIT_BYTES, type ToolCliResult, toolArgvReadsStdin } from "../exec/tool-cli";

/** Wire version of a request line; a client of another build gets a clear error. */
export const MCP_CLI_WIRE_VERSION = 1;

/** One request line: the `omp mcp` argv, the caller's cwd, and stdin when it read it. */
export interface MCPCliRequest {
	v: number;
	argv: string[];
	cwd: string;
	stdin: string;
}

const USAGE = `Usage:
  omp mcp list [--json] [<server>]           Live MCP tools of this session
  omp mcp describe <server.tool>             Usage and JSON schema
  omp mcp call <server.tool> [ARGS]          Call a tool; ARGS: --flag value..., -j/--json '{...}', @FILE, or JSON on stdin
  <server> <tool> [ARGS]                     Same as call, through the session's PATH shims

Tools are named <server.tool>, <server>/<tool> or <server> <tool>.
Runs inside an omp session's bash tool with mcp.cliShims enabled ($OMP_MCP_SOCK).
`;

function pipedStdin(): boolean {
	try {
		const stat = fs.fstatSync(0);
		return stat.isFIFO() || stat.isFile();
	} catch {
		return false;
	}
}

function exchange(sock: string, request: MCPCliRequest): Promise<ToolCliResult> {
	const { promise, resolve, reject } = Promise.withResolvers<ToolCliResult>();
	let reply = "";
	const socket = net.connect(sock, () => socket.write(`${JSON.stringify(request)}\n`));
	socket.setEncoding("utf8");
	socket.on("data", chunk => {
		reply += chunk;
	});
	socket.on("error", reject);
	socket.on("close", () => {
		try {
			resolve(JSON.parse(reply));
		} catch {
			reject(new Error("the session closed the connection without a reply"));
		}
	});
	return promise;
}

async function exit(result: ToolCliResult): Promise<never> {
	if (result.stdout) await Bun.write(Bun.stdout, result.stdout);
	if (result.stderr) await Bun.write(Bun.stderr, result.stderr);
	process.exit(result.exitCode);
}

/** Run `omp mcp <argv>` and exit with the tool's status. */
export async function runMcpCli(argv: string[]): Promise<never> {
	const [op, ...rest] = argv;
	if (op === undefined || op === "help" || op === "--help" || op === "-h")
		return exit({ stdout: USAGE, stderr: "", exitCode: 0 });
	const sock = process.env.OMP_MCP_SOCK;
	if (!sock) {
		return exit({
			stdout: "",
			stderr:
				"omp mcp: OMP_MCP_SOCK is not set; `omp mcp` runs inside an active omp session's bash tool with mcp.cliShims enabled\n",
			exitCode: 2,
		});
	}
	// The session parses the args; stdin goes along for the same forms its parser reads, and as the whole
	// arguments of a call with none (`<server> <tool>` or `<server.tool>` alone, JSON piped in).
	const implicit = op === "call" && rest.length <= 2 && rest.every(arg => !arg.startsWith("-")) && pipedStdin();
	const stdin = toolArgvReadsStdin(rest) || implicit ? await Bun.stdin.text() : "";
	if (Buffer.byteLength(stdin) > TOOL_CLI_INPUT_LIMIT_BYTES) {
		return exit({ stdout: "", stderr: `omp mcp: stdin exceeds ${TOOL_CLI_INPUT_LIMIT_BYTES} bytes\n`, exitCode: 2 });
	}
	try {
		return exit(await exchange(sock, { v: MCP_CLI_WIRE_VERSION, argv, cwd: process.cwd(), stdin }));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return exit({ stdout: "", stderr: `omp mcp: no MCP bridge at ${sock} (${reason})\n`, exitCode: 1 });
	}
}
