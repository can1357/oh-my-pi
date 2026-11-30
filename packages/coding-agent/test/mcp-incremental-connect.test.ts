/**
 * Incremental `connectServers` (as `/mcp enable` and `/extensions` call it) must keep tools for
 * already-live connections; the startup race used to keep only this call's servers' tools.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import {
	applyMcpToggleRuntime,
	type MCPToggleSession,
} from "@oh-my-pi/pi-coding-agent/modes/components/extensions/mcp-runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { MANY_TOOL_COUNT, manyToolName } from "./fixtures/many-tools-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "many-tools-mcp.ts");

const SERVER_A = "alpha";
const SERVER_B = "bravo";

function fixtureConfig(delay = 0): MCPStdioServerConfig {
	return { type: "stdio", command: process.execPath, args: [FIXTURE_PATH, "--delay", String(delay)] };
}

type ToolSnapshot = Array<{ name: string; mcpServerName: string }>;

function expectedToolSnapshot(servers: string[]): ToolSnapshot {
	return servers
		.flatMap(server =>
			Array.from({ length: MANY_TOOL_COUNT }, (_, index) => ({
				name: `mcp__${server}_${manyToolName(index)}`,
				mcpServerName: server,
			})),
		)
		.sort((left, right) => left.name.localeCompare(right.name));
}

function snapshotTools(tools: Array<{ name: string; mcpServerName?: string }>): ToolSnapshot {
	return tools
		.map(tool => ({ name: tool.name, mcpServerName: tool.mcpServerName ?? "" }))
		.sort((left, right) => left.name.localeCompare(right.name));
}

// These subprocess fixtures use a separate real clock for delayed initialization.
async function waitFor(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
}

async function waitForTools(manager: MCPManager, servers: string[]): Promise<void> {
	await waitFor(() => servers.every(server => manager.getTools().some(tool => tool.mcpServerName === server)));
}

describe("MCP incremental connectServers", () => {
	const ENV = ["OMP_MCP_STARTUP_TIMEOUT_MS", "OMP_MCP_TIMEOUT_MS"] as const;
	const originalEnv = Object.fromEntries(ENV.map(key => [key, Bun.env[key]]));
	let tmp: TempDir;
	let workDir: string;
	let manager: MCPManager;
	const statuses = () => [SERVER_A, SERVER_B].map(server => manager.getConnectionStatus(server));

	beforeEach(() => {
		for (const key of ENV) delete Bun.env[key];
		tmp = TempDir.createSync("@omp-mcp-incremental-");
		workDir = tmp.path();
		manager = new MCPManager(workDir);
	});

	afterEach(async () => {
		try {
			await manager.disconnectAll();
			tmp.removeSync();
		} finally {
			for (const key of ENV) {
				if (originalEnv[key] === undefined) delete Bun.env[key];
				else Bun.env[key] = originalEnv[key];
			}
		}
	});

	it("keeps server A tools after incrementally connecting server B", async () => {
		await manager.connectServers({ [SERVER_A]: fixtureConfig() }, {});
		await waitForTools(manager, [SERVER_A]);
		expect(manager.getConnectionStatus(SERVER_A)).toBe("connected");
		expect(snapshotTools(manager.getTools())).toEqual(expectedToolSnapshot([SERVER_A]));

		await manager.connectServers({ [SERVER_B]: fixtureConfig(400) }, {});
		await waitForTools(manager, [SERVER_A, SERVER_B]);
		expect(statuses()).toEqual(["connected", "connected"]);
		expect(snapshotTools(manager.getTools())).toEqual(expectedToolSnapshot([SERVER_A, SERVER_B]));
	}, 20_000);

	it("returns the full union and only newly connected servers for an in-window incremental connect", async () => {
		await manager.connectServers({ [SERVER_A]: fixtureConfig() }, {}, undefined, 0);
		const result = await manager.connectServers({ [SERVER_B]: fixtureConfig() }, {}, undefined, 0);

		expect(snapshotTools(result.tools)).toEqual(expectedToolSnapshot([SERVER_A, SERVER_B]));
		expect(result.connectedServers).toEqual([SERVER_B]);
	}, 20_000);

	it("applyMcpToggleRuntime enable of B refreshes the A+B union", async () => {
		await manager.connectServers({ [SERVER_A]: fixtureConfig() }, {}, undefined, 0);
		await waitForTools(manager, [SERVER_A]);
		const expectedA = expectedToolSnapshot([SERVER_A]);
		const expectedAB = expectedToolSnapshot([SERVER_A, SERVER_B]);
		expect(snapshotTools(manager.getTools())).toEqual(expectedA);

		const refreshed: ToolSnapshot[] = [];
		const session: MCPToggleSession = { refreshMCPTools: next => void refreshed.push(snapshotTools(next)) };
		manager.setOnToolsChanged(async tools => session.refreshMCPTools(tools));
		await applyMcpToggleRuntime({
			name: SERVER_B,
			enabled: true,
			cwd: workDir,
			manager,
			session,
			loadConfigs: async () => ({ configs: { [SERVER_B]: fixtureConfig(400) }, sources: {}, exaApiKeys: [] }),
		});

		// The toggle's direct refresh must not lose A while delayed B is still starting.
		expect(refreshed).toEqual([expectedA]);
		await waitFor(() => manager.getTools().some(tool => tool.mcpServerName === SERVER_B));

		expect(statuses()).toEqual(["connected", "connected"]);
		expect(snapshotTools(manager.getTools())).toEqual(expectedAB);
		expect(refreshed.slice(1).map(snapshot => snapshot.filter(tool => tool.mcpServerName === SERVER_A))).toEqual(
			refreshed.slice(1).map(() => expectedA.filter(tool => tool.mcpServerName === SERVER_A)),
		);
		expect(refreshed.at(-1)).toEqual(expectedAB);
	}, 20_000);

	it("notifies connection-status listeners on connect and transport loss", async () => {
		const events: string[] = [];
		const stop = manager.addConnectionStatusListener(event => {
			events.push(`${event.type}:${event.type === "connecting" ? event.serverNames[0] : event.serverName}`);
		});
		await manager.connectServers({ [SERVER_A]: fixtureConfig() }, {});
		await waitFor(() => events.includes(`connected:${SERVER_A}`));
		expect(events).toEqual(expect.arrayContaining([`connecting:${SERVER_A}`, `connected:${SERVER_A}`]));

		manager.getConnection(SERVER_A)!.transport.onClose?.();
		await waitFor(() => events.includes(`reconnecting:${SERVER_A}`));
		expect(events).toContain(`reconnecting:${SERVER_A}`);
		stop();
	}, 20_000);
});
