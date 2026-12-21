import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type ToolCliResult, toolArgvReadsStdin } from "@oh-my-pi/pi-coding-agent/exec/tool-cli";
import {
	commandOnPath,
	MCPCliBridge,
	mcpBridgeKey,
	mcpShimFiles,
	mcpShimServers,
	mcpSocketPath,
	toPosixPath,
} from "@oh-my-pi/pi-coding-agent/mcp/cli-bridge";
import { MCP_CLI_WIRE_VERSION } from "@oh-my-pi/pi-coding-agent/mcp/cli-client";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const saved = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, TMPDIR: process.env.TMPDIR };
let temp: TempDir;
const bridges: MCPCliBridge[] = [];

beforeEach(() => {
	temp = TempDir.createSync("omp-mcp-cli-");
	process.env.XDG_RUNTIME_DIR = temp.path();
});

afterEach(() => {
	for (const bridge of bridges.splice(0)) bridge.dispose();
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	temp.removeSync();
});

type Execute = (args: Record<string, unknown>, signal: AbortSignal | undefined) => Promise<AgentToolResult>;

function mcpTool(server: string, name: string, execute: Execute): AgentTool {
	return {
		name: `mcp__${server}_${name}`,
		label: `${server}/${name}`,
		description: `${name} tool`,
		parameters: type({ "text?": "string" }),
		mcpServerName: server,
		mcpToolName: name,
		execute: (_id: string, args: Record<string, unknown>, signal?: AbortSignal) => execute(args, signal),
	} as unknown as AgentTool;
}

const reply = (text: string, structuredContent?: unknown): Promise<AgentToolResult> =>
	Promise.resolve({ content: [{ type: "text", text }], details: { structuredContent } });

function bridgeFor(tools: AgentTool[], sessionId: () => string = () => "session-1"): MCPCliBridge {
	const session = {
		cwd: temp.path(),
		hasUI: false,
		settings: Settings.isolated({}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		getSessionId: sessionId,
		getToolByName: (name: string) => tools.find(tool => tool.name === name),
	} as unknown as ToolSession;
	const bridge = new MCPCliBridge(
		sessionId,
		session,
		() => tools,
		() => true,
	);
	bridges.push(bridge);
	return bridge;
}

/** One raw exchange; `undefined` when the bridge closes without a reply. */
function exchange(
	sock: string,
	line: string,
	onConnect?: (socket: net.Socket) => void,
): Promise<ToolCliResult | undefined> {
	const { promise, resolve } = Promise.withResolvers<ToolCliResult | undefined>();
	let text = "";
	const socket = net.connect(sock, () => {
		socket.write(line);
		onConnect?.(socket);
	});
	socket.setEncoding("utf8");
	socket.on("data", chunk => {
		text += chunk;
	});
	socket.on("error", () => undefined);
	socket.on("close", () => resolve(text ? JSON.parse(text) : undefined));
	return promise;
}

const call = (sock: string, argv: string[], stdin = "") =>
	exchange(sock, `${JSON.stringify({ v: MCP_CLI_WIRE_VERSION, argv, cwd: temp.path(), stdin })}\n`);

describe("Windows shims and PATH", () => {
	it("spells drive and UNC paths the way Git Bash and the embedded shell read them", () => {
		expect(toPosixPath("C:\\Users\\me\\AppData\\Local\\omp\\omp.exe")).toBe("/c/Users/me/AppData/Local/omp/omp.exe");
		expect(toPosixPath("D:/tools/bun.exe")).toBe("/d/tools/bun.exe");
		expect(toPosixPath("C:\\")).toBe("/c/");
		expect(toPosixPath("\\\\host\\share\\omp.exe")).toBe("//host/share/omp.exe");
		expect(toPosixPath("/usr/local/bin/omp")).toBe("/usr/local/bin/omp");
	});

	it("emits a POSIX shim and a .cmd shim on Windows, one POSIX shim elsewhere", () => {
		const omp = ["C:\\Program Files\\100%\\bun.exe", "C:\\src\\cli.ts"];
		expect(mcpShimFiles("demo", omp, "win32")).toEqual([
			{
				name: "demo",
				body: `#!/bin/sh\nexec '/c/Program Files/100%/bun.exe' 'C:\\src\\cli.ts' 'mcp' 'call' 'demo' "$@"\n`,
				mode: 0o755,
			},
			{
				name: "demo.cmd",
				body: `@"C:\\Program Files\\100%%\\bun.exe" "C:\\src\\cli.ts" "mcp" "call" "demo" %*\r\n`,
				mode: 0o644,
			},
		]);
		expect(mcpShimFiles("demo", ["/opt/omp/bin/omp"], "linux")).toEqual([
			{ name: "demo", body: `#!/bin/sh\nexec '/opt/omp/bin/omp' 'mcp' 'call' 'demo' "$@"\n`, mode: 0o755 },
		]);
	});

	it("finds collisions on a ;-separated PATH through PATHEXT on Windows, and executables on a :-separated one", () => {
		const first = path.join(temp.path(), "first");
		const second = path.join(temp.path(), "second");
		fs.mkdirSync(first);
		fs.mkdirSync(second);
		fs.writeFileSync(path.join(second, "gh.CMD"), "");
		fs.writeFileSync(path.join(second, "jq"), "", { mode: 0o755 });
		fs.writeFileSync(path.join(second, "notes"), "", { mode: 0o644 });
		const windows = { Path: `${first};${second}`, PATHEXT: ".EXE;.CMD" };
		expect(commandOnPath("gh", windows, "win32")).toBe(true);
		expect(commandOnPath("github", windows, "win32")).toBe(false);
		expect(commandOnPath("gh", { PATH: `${first};${second}` }, "linux")).toBe(false);
		expect(commandOnPath("jq", { PATH: `${first}:${second}` }, "linux")).toBe(true);
		expect(commandOnPath("notes", { PATH: `${first}:${second}` }, "linux")).toBe(false);
	});

	it("shims no builtin, keyword, command on PATH or case-insensitive repeat", () => {
		const onPath = (name: string) => name === "git";
		expect([...mcpShimServers(["Demo", "demo", "time", "echo", "git", "bad name", "github"], onPath)]).toEqual([
			"Demo",
			"github",
		]);
	});
});

describe("socket path", () => {
	it("stays under base/omp while short, else falls back to /tmp below macOS's 104-byte sun_path", () => {
		const key = mcpBridgeKey("0199c0de-session", 4242);
		expect(key).toMatch(/^[0-9a-f]{12}$/);
		expect(mcpSocketPath("/run/user/501", key, "linux")).toBe(`/run/user/501/omp/m-${key}.sock`);
		const tmpdir = "/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/".padEnd(70, "x");
		expect(tmpdir.length).toBe(70);
		expect(mcpSocketPath(tmpdir, key, "darwin")).toBe(`/tmp/omp-m-${key}.sock`);
		expect(mcpSocketPath(tmpdir, key, "win32")).toBe(`\\\\.\\pipe\\omp-mcp-${key}`);
	});

	it("serves a 0600 socket outside a 70-character TMPDIR and unlinks it on dispose", async () => {
		delete process.env.XDG_RUNTIME_DIR;
		const tmpdir = path.join(temp.path(), "T".padEnd(70 - temp.path().length - 1, "x"));
		fs.mkdirSync(tmpdir);
		process.env.TMPDIR = tmpdir;
		expect(tmpdir.length).toBe(70);
		const bridge = bridgeFor([mcpTool("demo", "echo", args => reply(String(args.text)))]);
		await bridge.sync();
		const sock = bridge.sock;
		expect(sock.length).toBeLessThan(90);
		expect(sock).toStartWith("/tmp/omp-m-");
		expect(fs.statSync(sock).isSocket()).toBe(true);
		expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
		expect((await call(sock, ["call", "demo", "echo", "--text", "hi"]))?.stdout).toBe("hi\n");
		bridge.dispose();
		expect(fs.existsSync(sock)).toBe(false);
		expect(fs.existsSync(path.join(tmpdir, "omp"))).toBe(false);
	});
});

describe("MCPCliBridge", () => {
	it("keeps the shim dir first on the session PATH and on a per-command PATH, adding none to an env without one", async () => {
		const bridge = bridgeFor([mcpTool("demo", "echo", args => reply(String(args.text)))]);
		await bridge.sync();
		const env = bridge.shellLayer.env({ PATH: "/usr/bin" });
		const bin = env.PATH!.split(path.delimiter)[0]!;
		expect(env.OMP_MCP_SOCK).toBe(bridge.sock);
		expect(fs.readFileSync(path.join(bin, "demo"), "utf8")).toStartWith("#!/bin/sh\nexec ");
		expect(bridge.shellLayer.commandEnv({ PATH: "/envrc/bin:/usr/bin" }).PATH).toBe(
			`${bin}${path.delimiter}/envrc/bin:/usr/bin`,
		);
		expect(bridge.shellLayer.commandEnv({ CI: "1" })).toEqual({ CI: "1" });
	});

	it("runs a tool named list instead of listing the server", async () => {
		const bridge = bridgeFor([
			mcpTool("demo", "list", () => reply("listed by the tool")),
			mcpTool("demo", "echo", args => reply(String(args.text))),
		]);
		await bridge.sync();
		expect(await call(bridge.sock, ["call", "demo", "list"])).toEqual({
			stdout: "listed by the tool\n",
			stderr: "",
			exitCode: 0,
		});
		expect((await call(bridge.sock, ["call", "demo", "--help"]))?.stdout).toContain("demo echo");
	});

	it("prints structured content bare, its text twin as that JSON, and a structured-only payload intact", async () => {
		const payload = { structured: { a: 1 }, other: 2 };
		const bridge = bridgeFor([
			mcpTool("demo", "bare", () => Promise.resolve({ content: [], details: { structuredContent: payload } })),
			mcpTool("demo", "twin", () => reply('{"n":1}', { n: 1 })),
		]);
		await bridge.sync();
		expect(JSON.parse((await call(bridge.sock, ["call", "demo", "bare"]))!.stdout)).toEqual(payload);
		expect(JSON.parse((await call(bridge.sock, ["call", "demo", "twin"]))!.stdout)).toEqual({ n: 1 });
	});

	it("answers a malformed envelope with a protocol error", async () => {
		const bridge = bridgeFor([mcpTool("demo", "echo", args => reply(String(args.text)))]);
		await bridge.sync();
		const noStdin = `${JSON.stringify({ v: MCP_CLI_WIRE_VERSION, argv: ["call", "demo", "echo"], cwd: "/" })}\n`;
		expect(await exchange(bridge.sock, noStdin)).toEqual({
			stdout: "",
			stderr: "omp mcp: malformed request\n",
			exitCode: 2,
		});
		expect((await exchange(bridge.sock, '{"v":999}\n'))?.stderr).toContain("wire version");
		expect((await exchange(bridge.sock, "not json\n"))?.exitCode).toBe(2);
	});

	it("drops a request frame past its size limit before it ends", async () => {
		const bridge = bridgeFor([mcpTool("demo", "echo", args => reply(String(args.text)))]);
		await bridge.sync();
		expect(await exchange(bridge.sock, "x".repeat(33 * 1024 * 1024))).toBeUndefined();
	});

	it("aborts a call when its client disconnects and when the bridge closes", async () => {
		const started: Array<() => void> = [];
		const aborted: Promise<void>[] = [];
		const slow = mcpTool("demo", "slow", async (_args, signal) => {
			const gone = Promise.withResolvers<void>();
			aborted.push(gone.promise);
			signal?.addEventListener("abort", () => gone.resolve(), { once: true });
			started.shift()?.();
			await untilAborted(signal, () => new Promise<never>(() => {}));
			throw new Error("unreachable");
		});
		const bridge = bridgeFor([slow]);
		await bridge.sync();
		const line = `${JSON.stringify({ v: MCP_CLI_WIRE_VERSION, argv: ["call", "demo", "slow"], cwd: "/", stdin: "" })}\n`;

		const first = Promise.withResolvers<void>();
		started.push(first.resolve);
		let client: net.Socket | undefined;
		const pending = exchange(bridge.sock, line, socket => {
			client = socket;
		});
		await first.promise;
		client!.destroy();
		await aborted[0];
		await pending;

		const second = Promise.withResolvers<void>();
		started.push(second.resolve);
		const torn = exchange(bridge.sock, line);
		await second.promise;
		bridge.dispose();
		await aborted[1];
		expect(await torn).toBeUndefined();
	});

	it("retires the previous session id's endpoint when the session changes", async () => {
		let id = "before";
		const bridge = bridgeFor([mcpTool("demo", "echo", args => reply(String(args.text)))], () => id);
		await bridge.sync();
		const before = bridge.sock;
		const beforeBin = bridge.shellLayer.env({ PATH: "" }).PATH!.split(path.delimiter)[0]!;
		id = "after";
		await bridge.sync();
		expect(bridge.sock).not.toBe(before);
		expect(fs.existsSync(before)).toBe(false);
		expect(fs.existsSync(beforeBin)).toBe(false);
		expect((await call(bridge.sock, ["call", "demo", "echo", "--text", "new"]))?.stdout).toBe("new\n");
	});
});

describe("toolArgvReadsStdin", () => {
	it("matches every stdin form the parser reads", () => {
		expect(toolArgvReadsStdin(["-"])).toBe(true);
		expect(toolArgvReadsStdin(["--json=-"])).toBe(true);
		expect(toolArgvReadsStdin(["-j", "-"])).toBe(true);
		expect(toolArgvReadsStdin(["--text=-"])).toBe(true);
		expect(toolArgvReadsStdin(["--text", "-"])).toBe(true);
		expect(toolArgvReadsStdin(["--", "-"])).toBe(false);
		expect(toolArgvReadsStdin(["--text", "x"])).toBe(false);
	});
});
