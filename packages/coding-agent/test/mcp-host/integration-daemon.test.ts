/**
 * End to end through the daemon `mcp` module: `MCPManager` → `HostLink` →
 * a real daemon in a private runtime dir → real fixture server processes. The
 * servers are units on the daemon board, one modern server serves sessions of
 * separate OS processes, and nothing outlives the sessions that used it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { holdSharedMcp } from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import { buildServerSpec, MCP_DEFAULT_IDLE_MS } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { MCP_MODULE_KIND, MCP_RESOLVE_METHOD } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { TOOL_NAME as LEGACY_TOOL, TOOL_RESULT as LEGACY_RESULT } from "../fixtures/instructions-mcp";

const MODERN_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "modern-mcp.ts");
const LEGACY_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "instructions-mcp.ts");
const SRC = path.join(import.meta.dir, "..", "..", "src");
const MODERN = "modern";
const LEGACY = "legacy";
const DAEMON_TEST_TIMEOUT_MS = 60_000;
const WAIT_MS = 15_000;
/**
 * Linger of the unleased modern unit in the test that waits it out. The modern server also stops after this
 * long without a request, leases or not, so every other test keeps the default: a loaded machine can take
 * longer than this between two calls (a peer session's process start alone can).
 */
const IDLE_MS = 1_500;

const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];

const CONFIGS: Record<string, MCPStdioServerConfig> = {
	[MODERN]: { type: "stdio", command: process.execPath, args: [MODERN_FIXTURE] },
	[LEGACY]: { type: "stdio", command: process.execPath, args: [LEGACY_FIXTURE] },
};

/**
 * A session in an OS process of its own: attaches to the modern server through
 * the daemon, prints the pid `whoami` reported, and stays attached until its
 * stdin closes.
 */
const PEER_SCRIPT = `
import { holdSharedMcp } from ${JSON.stringify(path.join(SRC, "mcp", "host", "access.ts"))};
import { MCPManager } from ${JSON.stringify(path.join(SRC, "mcp", "manager.ts"))};

const [cwd, idleMs, configs] = JSON.parse(process.argv[2]);
const shared = holdSharedMcp(true);
const manager = new MCPManager(cwd, undefined, idleMs);
await manager.connectServers(configs, {});
// connectServers returns after the startup window even while a slow connect is still in flight.
await manager.waitForStartup(0);
const tool = manager.getTools().find(tool => tool.mcpToolName === "whoami");
if (!tool) throw new Error("whoami is not registered");
const result = await tool.execute("peer-call", {}, () => {}, {});
const { pid } = JSON.parse(result.content[0].text);
console.log(JSON.stringify({ pid, links: manager.getServerRuntime(${JSON.stringify(MODERN)})?.links }));
for await (const _ of Bun.stdin.stream()) {
	// Attached until the test closes stdin.
}
await manager.disconnectAll();
shared.release();
process.exit(0);
`;

/** Another OS process calling the handshake-era fixture's tool, then staying attached until stdin closes. */
const LEGACY_PEER_SCRIPT = `
import { holdSharedMcp } from ${JSON.stringify(path.join(SRC, "mcp", "host", "access.ts"))};
import { MCPManager } from ${JSON.stringify(path.join(SRC, "mcp", "manager.ts"))};

const [cwd, configs] = JSON.parse(process.argv[2]);
const shared = holdSharedMcp(true);
const manager = new MCPManager(cwd);
await manager.connectServers(configs, {});
await manager.waitForStartup(0);
const tool = manager.getTools().find(tool => tool.mcpToolName === ${JSON.stringify(LEGACY_TOOL)});
if (!tool) throw new Error("handshake-era tool is not registered");
const result = await tool.execute("peer-call", {}, () => {}, {});
console.log(JSON.stringify({ result: result.content[0]?.text }));
for await (const _ of Bun.stdin.stream()) {
	// Attached until the test closes stdin.
}
await manager.disconnectAll();
shared.release();
process.exit(0);
`;

describe.skipIf(process.platform === "win32")("MCP through the daemon", () => {
	let harness: IsolatedDaemon;
	let shared: { release(): void };
	let manager: MCPManager;
	let callSeq = 0;
	const children: Bun.Subprocess[] = [];

	beforeEach(async () => {
		harness = await IsolatedDaemon.create();
		shared = holdSharedMcp(true);
		manager = new MCPManager(harness.dir);
	});

	afterEach(async () => {
		for (const child of children.splice(0)) child.kill("SIGKILL");
		await manager.disconnectAll();
		shared.release();
		await disposeLocalMcpHost();
		await harness.dispose();
	});

	async function connect(): Promise<void> {
		harness.track((await daemonClient()).welcome.daemon.pid);
		await manager.connectServers(CONFIGS, {});
		expect((await manager.waitForStartup(0)).connected.sort()).toEqual([LEGACY, MODERN]);
	}

	async function call(server: string, toolName: string): Promise<string> {
		const tool = manager.getTools().find(tool => tool.mcpServerName === server && tool.mcpToolName === toolName);
		if (!tool) throw new Error(`${server} has no tool ${toolName}`);
		const result = await tool.execute(`call-${++callSeq}`, {}, noop, noCtx);
		const first = result.content[0];
		if (first?.type !== "text") throw new Error(`${toolName} returned no text`);
		expect(result.details?.isError).toBeFalsy();
		return first.text;
	}

	async function whoami(): Promise<number> {
		const { pid } = JSON.parse(await call(MODERN, "whoami")) as { pid: number };
		harness.track(pid);
		return pid;
	}

	/** Runs the handshake-era tool; returns the pid of the process the daemon started for this session. */
	async function legacyPid(): Promise<number> {
		expect(await call(LEGACY, LEGACY_TOOL)).toBe(LEGACY_RESULT);
		const pid = await waitFor(
			() => {
				const runtime = manager.getServerRuntime(LEGACY);
				return runtime?.state === "running" ? runtime.pid : undefined;
			},
			"handshake-era server running",
			WAIT_MS,
		);
		harness.track(pid);
		return pid;
	}

	async function mcpUnits(): Promise<UnitSnapshot[]> {
		const client = await daemonClient();
		const { units } = await client.request({ op: "list", kind: MCP_MODULE_KIND });
		for (const unit of units) harness.track(...unit.pids);
		return units;
	}

	it(
		"rejects malformed stdio identityEnv values at the daemon boundary",
		async () => {
			const client = await daemonClient();
			harness.track(client.welcome.daemon.pid);
			const spec = buildServerSpec(CONFIGS[LEGACY], harness.dir);
			for (const identityEnv of ["MCP_FILTER", [1], ["MCP_FILTER=value"]]) {
				await expect(client.call(MCP_MODULE_KIND, MCP_RESOLVE_METHOD, { ...spec, identityEnv })).rejects.toThrow(
					/invalid mcp server spec:.*identityEnv/s,
				);
			}
			await expect(
				client.call(MCP_MODULE_KIND, MCP_RESOLVE_METHOD, { ...spec, identityEnv: ["MCP_FILTER"] }),
			).resolves.toEqual({ era: "legacy" });
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"lists a manager's servers as leased mcp units carrying the server pids",
		async () => {
			await connect();
			const modernPid = await whoami();
			const oldPid = await legacyPid();

			const units = await waitFor(
				async () => {
					const listed = await mcpUnits();
					return listed.some(unit => unit.pids.includes(oldPid)) ? listed : undefined;
				},
				"both server pids on the board",
				WAIT_MS,
			);
			expect(units).toHaveLength(2);
			const modernUnit = units.find(unit => unit.label === `mcp ${MODERN}`);
			const legacyUnit = units.find(unit => unit.label === `mcp ${LEGACY}`);
			expect(modernUnit).toMatchObject({ kind: MCP_MODULE_KIND, state: "ready", leases: 1, pids: [modernPid] });
			expect(legacyUnit).toMatchObject({ kind: MCP_MODULE_KIND, state: "ready", leases: 1, pids: [oldPid] });
			expect(manager.getServerRuntime(MODERN)).toMatchObject({ state: "running", pid: modernPid, links: 1 });
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"a session in another OS process is served by the same modern server process",
		async () => {
			await connect();
			const modernPid = await whoami();
			const script = path.join(harness.dir, "peer-session.ts");
			await Bun.write(script, PEER_SCRIPT);

			const child = Bun.spawn(
				[
					process.execPath,
					script,
					JSON.stringify([harness.dir, MCP_DEFAULT_IDLE_MS, { [MODERN]: CONFIGS[MODERN] }]),
				],
				// Explicit: the harness repointed the daemon dir after this process started.
				{ cwd: path.join(SRC, ".."), env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
			);
			children.push(child);
			const reader = child.stdout.getReader();
			const decoder = new TextDecoder();
			let printed = "";
			while (!printed.includes("\n")) {
				const { done, value } = await reader.read();
				if (done) break;
				printed += decoder.decode(value, { stream: true });
			}
			reader.releaseLock();
			const peer = JSON.parse(printed) as { pid: number; links: number };
			harness.track(peer.pid);

			expect(peer.pid).toBe(modernPid);
			// Both sessions are attached right now, and the server did not restart for the second.
			await waitFor(() => manager.getServerRuntime(MODERN)?.links === 2, "two links on the modern unit", WAIT_MS);
			expect(await whoami()).toBe(modernPid);

			child.stdin.end();
			expect(await child.exited).toBe(0);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"a session in another OS process is served by the same handshake-era stdio server process",
		async () => {
			await connect();
			const oldPid = await legacyPid();
			const script = path.join(harness.dir, "legacy-peer-session.ts");
			await Bun.write(script, LEGACY_PEER_SCRIPT);

			const child = Bun.spawn(
				[process.execPath, script, JSON.stringify([harness.dir, { [LEGACY]: CONFIGS[LEGACY] }])],
				// Explicit: the harness repointed the daemon dir after this process started.
				{ cwd: path.join(SRC, ".."), env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
			);
			children.push(child);
			const reader = child.stdout.getReader();
			const decoder = new TextDecoder();
			let printed = "";
			while (!printed.includes("\n")) {
				const { done, value } = await reader.read();
				if (done) break;
				printed += decoder.decode(value, { stream: true });
			}
			reader.releaseLock();
			const peer = JSON.parse(printed) as { result: string };

			expect(peer.result).toBe(LEGACY_RESULT);
			await waitFor(() => manager.getServerRuntime(LEGACY)?.links === 2, "two links on the legacy unit", WAIT_MS);
			expect(await legacyPid()).toBe(oldPid);

			child.stdin.end();
			expect(await child.exited).toBe(0);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"after the manager disconnects the handshake-era process dies at once and the modern one after the idle window",
		async () => {
			manager = new MCPManager(harness.dir, undefined, IDLE_MS);
			await connect();
			// The modern server's idle window counts from its last request, not from the disconnect.
			const lastModernCallAt = Date.now();
			const modernPid = await whoami();
			const oldPid = await legacyPid();
			expect(isAlive(modernPid)).toBe(true);
			expect(isAlive(oldPid)).toBe(true);

			await manager.disconnectAll();

			await waitFor(() => !isAlive(oldPid), "handshake-era server exit", IDLE_MS / 2);
			expect(isAlive(modernPid)).toBe(true);
			await waitFor(() => !isAlive(modernPid), "modern server exit after the idle window", WAIT_MS);
			expect(Date.now() - lastModernCallAt).toBeGreaterThanOrEqual(IDLE_MS - 100);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);
});
