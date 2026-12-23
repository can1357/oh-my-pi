import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callTool } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { resolveMCPStartupTimeoutMs } from "@oh-my-pi/pi-coding-agent/mcp/timeout";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "fixtures", "readiness-mcp.ts");
// Every launch of slowstart lags this long, and an unknown server is launched
// twice: once to be probed, once to serve. Its tools arrive after about twice this.
const SLOW_START_MS = 600;
const expectedTools = ["mcp__instant_marker", "mcp__slowcall_marker", "mcp__slowstart_marker"];
const managers: MCPManager[] = [];
const envKeys = ["OMP_MCP_TIMEOUT_MS", "OMP_MCP_STARTUP_TIMEOUT_MS", "OMP_MCP_REQUIRE_READY"] as const;
const originalEnv = envKeys.map(key => Bun.env[key]);

beforeEach(disposeLocalMcpHost);

afterEach(async () => {
	await Promise.all(managers.splice(0).map(manager => manager.disconnectAll()));
	await disposeLocalMcpHost();
	for (const [index, key] of envKeys.entries()) {
		const value = originalEnv[index];
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
});

function makeManager(cwd = import.meta.dir) {
	const manager = new MCPManager(cwd);
	managers.push(manager);
	return manager;
}

function server(name: string, startupMs = 0, callMs = 0): MCPStdioServerConfig {
	return {
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE],
		env: { SRV_NAME: name, DELAY_STARTUP: String(startupMs), DELAY_CALL: String(callMs) },
	};
}

async function startServers(): Promise<{ manager: MCPManager; elapsedMs: number }> {
	const manager = makeManager();
	const start = Date.now();
	await manager.connectServers(
		{
			instant: server("instant"),
			slowcall: server("slowcall", 0, 320),
			slowstart: server("slowstart", SLOW_START_MS),
		},
		{},
	);
	const elapsedMs = Date.now() - start;
	// The startup window (250 ms) can close before a CPU-starved runner finishes
	// even the instant handshakes; every scenario assumes only slowstart lags.
	await waitForTools(manager, expectedTools.slice(0, 2));
	return { manager, elapsedMs };
}

/** Resolve once every named tool is registered, however late its server's handshake lands. */
async function waitForTools(manager: MCPManager, names: string[]): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const check = () => {
		if (names.every(name => manager.getTools().some(tool => tool.name === name))) resolve();
	};
	const unsubscribe = manager.addToolsChangedListener(check);
	check();
	try {
		await promise;
	} finally {
		unsubscribe();
	}
}

function printSession(manager: MCPManager, refreshGate?: Promise<void>, onRefreshStarted?: () => void) {
	let offered: string[] = [];
	let prompted: string[] | undefined;
	let disposed = false;
	const session = {
		extensionRunner: undefined,
		subscribe: () => {},
		settings: Settings.isolated(),
		sessionManager: {
			buildSessionContext: () => ({ messages: [] }),
			getHeader: () => undefined,
			getCwd: () => import.meta.dir,
			getEntries: () => [],
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
		},
		modelRegistry: { getApiKey: async () => "test-key" },
		refreshMCPTools: async (tools: Array<{ name: string }>) => {
			onRefreshStarted?.();
			await refreshGate;
			offered = tools.map(tool => tool.name);
		},
		prompt: async () => {
			prompted = [...offered];
		},
		getLastAssistantMessage: () => undefined,
		disableStopTimeTodoReminders: () => {},
		restorePrePlanServiceTiers: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		dispose: async () => {
			disposed = true;
			await manager.disconnectAll();
		},
	} as unknown as AgentSession;
	return { session, prompted: () => prompted, disposed: () => disposed };
}

async function capturePrint(manager: MCPManager, options: Partial<Parameters<typeof runPrintMode>[1]> = {}) {
	const capture = printSession(manager);
	const stderr: string[] = [];
	const write = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	try {
		const code = await runPrintMode(capture.session, {
			mode: "text",
			initialMessage: "use tools",
			...options,
			mcpManager: manager,
		});
		return { code, prompted: capture.prompted(), disposed: capture.disposed(), stderr: stderr.join("") };
	} finally {
		write.mockRestore();
	}
}

describe("headless MCP readiness", () => {
	it("offers all three tools to the first print prompt, independent of a slow tools/call", async () => {
		const { manager } = await startServers();
		const slowConnection = manager.getConnection("slowcall");
		if (!slowConnection) throw new Error("slowcall did not complete its handshake");
		const slowCall = callTool(slowConnection, "slowcall_marker");
		const refreshStarted = Promise.withResolvers<void>();
		const refreshGate = Promise.withResolvers<void>();
		const capture = printSession(manager, refreshGate.promise, refreshStarted.resolve);
		Bun.env.OMP_MCP_TIMEOUT_MS = "2500";
		delete Bun.env.OMP_MCP_REQUIRE_READY;
		const run = runPrintMode(capture.session, { mode: "text", initialMessage: "use tools", mcpManager: manager });
		await refreshStarted.promise;
		expect(capture.prompted()).toBeUndefined();
		refreshGate.resolve();
		const code = await run;
		expect(code).toBe(0);
		expect(capture.prompted()).toEqual(expectedTools);
		expect(await slowCall).toMatchObject({ content: [{ text: "MARKER_OK::slowcall" }] });
		expect(capture.disposed()).toBe(true);
	}, 4_000);

	it.each([false, true])(
		"reports pending servers and skips the prompt only in strict mode (%s)",
		async strict => {
			const { manager } = await startServers();
			Bun.env.OMP_MCP_TIMEOUT_MS = "100";
			if (strict) Bun.env.OMP_MCP_REQUIRE_READY = "1";
			else delete Bun.env.OMP_MCP_REQUIRE_READY;
			const run = await capturePrint(manager, { mode: strict ? "json" : "text" });
			expect(run.code).toBe(strict ? 1 : 0);
			expect(run.prompted).toEqual(strict ? undefined : expectedTools.slice(0, 2));
			expect(run.disposed).toBe(true);
			expect(run.stderr).toContain('Warning: MCP server "slowstart" not ready after 100ms');
			if (strict) expect(run.stderr).toContain("Error: MCP servers not ready: slowstart");
		},
		4_000,
	);

	it("reports a failed configured server under strict print startup", async () => {
		const manager = makeManager();
		await manager.connectServers({ broken: { type: "stdio", command: "" } }, {});
		Bun.env.OMP_MCP_REQUIRE_READY = "1";
		const run = await capturePrint(manager);
		expect(run.code).toBe(1);
		expect(run.prompted).toBeUndefined();
		expect(run.stderr).toContain('Warning: MCP server "broken" failed to connect:');
		expect(run.stderr).toContain("Error: MCP servers not ready: broken");
	}, 2_000);

	it("returns from interactive discovery around the startup window with slowstart pending", async () => {
		const { manager, elapsedMs } = await startServers();
		expect(elapsedMs).toBeLessThan(900);
		const status = await manager.waitForStartup(40);
		expect(status.pending).toContain("slowstart");
		expect(manager.getTools().map(tool => tool.name)).not.toContain("mcp__slowstart_marker");
	}, 3_000);

	it("waits through a timed-out handshake's reconnect before reporting readiness", async () => {
		using tempDir = TempDir.createSync("omp-mcp-reconnect-readiness-");
		const manager = makeManager(tempDir.path());
		// The first launch never answers; the reconnect's handshake, process start included, must fit this
		// timeout even on a CPU-starved runner.
		Bun.env.OMP_MCP_TIMEOUT_MS = "1000";
		await manager.connectServers(
			{
				recover: {
					type: "stdio",
					command: process.execPath,
					args: [path.join(import.meta.dir, "fixtures", "delayed-tool-mcp.ts"), tempDir.join("first-launch")],
				},
			},
			{},
		);
		try {
			const status = await manager.waitForStartup(6_000);
			expect(status).toEqual({ connected: ["recover"], pending: [], failed: [] });
			expect(manager.getTools().map(tool => tool.name)).toContain("mcp__recover_late_tool");
		} finally {
			await manager.disconnectAll();
		}
	}, 8_000);

	it("lets the environment startup window override a shorter setting during discovery", async () => {
		// Far above the 50 ms setting, and above slowstart's 600 ms plus a loaded runner's process start.
		Bun.env.OMP_MCP_STARTUP_TIMEOUT_MS = "4000";
		const manager = makeManager();
		const result = await manager.connectServers({ slowstart: server("slowstart", 600) }, {}, undefined, 50);
		expect(result.connectedServers).toEqual(["slowstart"]);
		expect(result.tools.map(tool => tool.name)).toEqual(["mcp__slowstart_marker"]);
	}, 6_000);

	it("honors environment precedence over the startup setting, including disabled timeout", () => {
		Bun.env.OMP_MCP_STARTUP_TIMEOUT_MS = "0";
		expect(resolveMCPStartupTimeoutMs(600)).toBe(0);
		Bun.env.OMP_MCP_STARTUP_TIMEOUT_MS = "bad";
		expect(resolveMCPStartupTimeoutMs(600)).toBe(600);
	}, 1_000);

	it("dispatches a recovery builtin before the strict gate so reauth can attempt the failed server", async () => {
		// Regression: the strict readiness gate used to skip every
		// `promptTextFor` call, so `omp -p '/mcp reauth <name>'` exited before
		// dispatching — the one command that could repair the failed server
		// never ran. The initial input now dispatches first, and a strict
		// failure re-evaluates readiness after a local builtin ran.
		const manager = makeManager();
		// A command that validates but cannot spawn: the config registers in
		// the manager (so `/mcp reauth` can resolve it) while readiness fails.
		// A source is required — the manager tail fallback in
		// `findMcpServerForAuth` reports a server only with both.
		await manager.connectServers(
			{ broken: { type: "stdio", command: "/nonexistent-omp-readiness-fixture" } },
			{
				broken: { provider: "mcp-json", providerName: "MCP JSON", path: import.meta.path, level: "project" },
			},
		);
		Bun.env.OMP_MCP_TIMEOUT_MS = "100";
		Bun.env.OMP_MCP_REQUIRE_READY = "1";
		const run = await capturePrint(manager, { initialMessage: undefined, messages: ["/mcp reauth broken"] });
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("stdio servers manage their own credentials");
		expect(run.stderr).toContain("Error: MCP servers not ready: broken");
		expect(run.prompted).toBeUndefined();
	}, 4_000);
});
