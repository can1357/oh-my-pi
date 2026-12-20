/** Real stdio peers and manager links across rolling upgrades of a private daemon. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { MUTEX_KIND } from "@oh-my-pi/pi-coding-agent/daemon/modules/mutex";
import { daemonTokenPath, daemonTouchEndpoint } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { type DaemonClient, GLOBAL_SCOPE, type UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { holdSharedMcp } from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import {
	MCP_DRAIN_METHOD,
	MCP_MODULE_KIND,
	MCP_RESTART_METHOD,
	MCP_RESUME_METHOD,
} from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TouchOwner } from "@oh-my-pi/pi-natives";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { type LegacyServerState, STATE_TOOL } from "./reexec-legacy-server";
import { currentGeneration, leasedUnits, upgradeDaemon } from "./reexec-support";
import { linkOver } from "./scripted";

const MODERN_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "modern-mcp.ts");
const LEGACY_FIXTURE = path.join(import.meta.dir, "reexec-legacy-server.ts");
const MODERN = "modern";
const LEGACY = "legacy";
const UPGRADE_TEST_TIMEOUT_MS = 90_000;
const WAIT_MS = 20_000;
const SHORT_IDLE_MS = 1_000;

const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];

const CONFIGS: Record<string, MCPStdioServerConfig> = {
	[MODERN]: { type: "stdio", command: process.execPath, args: [MODERN_FIXTURE] },
	[LEGACY]: { type: "stdio", command: process.execPath, args: [LEGACY_FIXTURE] },
};

/** What the modern fixture's `whoami` reports. */
interface ModernServerState {
	pid: number;
	calls: number;
}

describe.skipIf(process.platform === "win32")("MCP across rolling daemon upgrades", () => {
	let harness: IsolatedDaemon;
	let shared: { release(): void };
	let manager: MCPManager | undefined;
	let callSeq = 0;

	beforeEach(async () => {
		harness = await IsolatedDaemon.create();
		shared = holdSharedMcp(true);
	});

	// Allow the harness's lock wait to finish before another test swaps OMP_DAEMON_DIR.
	afterEach(async () => {
		await manager?.disconnectAll();
		manager = undefined;
		shared.release();
		await disposeLocalMcpHost();
		await harness.dispose();
	}, 30_000);

	function openManager(idleMs?: number): MCPManager {
		manager = new MCPManager(harness.dir, undefined, idleMs);
		return manager;
	}

	async function call<T>(server: string, toolName: string): Promise<T> {
		const tool = manager?.getTools().find(tool => tool.mcpServerName === server && tool.mcpToolName === toolName);
		if (!tool) throw new Error(`${server} has no tool ${toolName}`);
		const result = await tool.execute(`call-${++callSeq}`, {}, noop, noCtx);
		const first = result.content[0];
		if (first?.type !== "text") throw new Error(`${toolName} returned no text`);
		if (result.details?.isError) throw new Error(`${toolName} failed: ${first.text}`);
		return JSON.parse(first.text) as T;
	}

	async function mcpUnits(client: DaemonClient): Promise<UnitSnapshot[]> {
		const { units } = await client.request({ op: "list", kind: MCP_MODULE_KIND });
		for (const unit of units) harness.track(...unit.pids);
		return units;
	}

	it(
		"keeps both server processes and their sessions, and the manager's links re-attach by themselves",
		async () => {
			const manager = openManager();
			const daemon = await daemonClient();
			const first = await currentGeneration(harness);
			await manager.connectServers(CONFIGS, {});
			expect((await manager.waitForStartup(0)).connected.sort()).toEqual([LEGACY, MODERN]);

			const modernBefore = await call<ModernServerState>(MODERN, "whoami");
			harness.track(modernBefore.pid);
			const legacyBefore = await call<LegacyServerState>(LEGACY, STATE_TOOL);
			harness.track(legacyBefore.pid);
			expect(legacyBefore).toEqual({ pid: legacyBefore.pid, initializes: 1, calls: 1 });
			await waitFor(() => manager.getServerRuntime(LEGACY)?.pid === legacyBefore.pid, "the legacy pid", WAIT_MS);
			expect(manager.getServerRuntime(MODERN)).toMatchObject({ state: "running", pid: modernBefore.pid });
			const unitsBefore = await mcpUnits(daemon);
			expect(unitsBefore.map(unit => unit.pids).sort()).toEqual([[modernBefore.pid], [legacyBefore.pid]].sort());

			const second = await upgradeDaemon(harness, first);
			await waitFor(() => !isAlive(first.generationPid), "the first generation to retire");
			await upgradeDaemon(harness, second);
			await waitFor(() => !isAlive(second.generationPid), "the second generation to retire");
			expect(isAlive(modernBefore.pid)).toBe(true);
			expect(isAlive(legacyBefore.pid)).toBe(true);

			const unitsAfter = await leasedUnits(daemon, 2);
			const identities = (units: UnitSnapshot[]) =>
				units.map(({ id, pids }) => ({ id, pids })).sort((a, b) => a.id.localeCompare(b.id));
			expect(identities(unitsAfter)).toEqual(identities(unitsBefore));

			// Same processes, counters continued; the handshake-era session was not initialized again.
			expect(await call<ModernServerState>(MODERN, "whoami")).toMatchObject({
				pid: modernBefore.pid,
				calls: modernBefore.calls + 1,
			});
			expect(await call<LegacyServerState>(LEGACY, STATE_TOOL)).toEqual({
				pid: legacyBefore.pid,
				initializes: 1,
				calls: 2,
			});
			await waitFor(
				() =>
					manager.getServerRuntime(MODERN)?.pid === modernBefore.pid &&
					manager.getServerRuntime(LEGACY)?.pid === legacyBefore.pid,
				"both runtimes reported again after the re-attach",
				WAIT_MS,
			);
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);

	it(
		"runs new work and retires an intermediate generation while an older tool is still running",
		async () => {
			const manager = openManager();
			const daemon = await daemonClient();
			const first = await currentGeneration(harness);
			const started = Promise.withResolvers<() => void>();
			const socket = path.join(harness.dir, "hold.sock");
			const barrier = Bun.listen({
				unix: socket,
				socket: { open: peer => started.resolve(() => peer.end()), data() {} },
			});
			try {
				await manager.connectServers({ [LEGACY]: { ...CONFIGS[LEGACY], args: [LEGACY_FIXTURE, socket] } }, {});
				expect((await manager.waitForStartup(0)).connected).toEqual([LEGACY]);
				const running = call<LegacyServerState>(LEGACY, STATE_TOOL);
				const release = await started.promise;
				const [unit] = await mcpUnits(daemon);
				const observer = linkOver(await daemon.attach(unit.id));
				try {
					const second = await upgradeDaemon(harness, first);
					await observer.next(message => message.method === MCP_DRAIN_METHOD, "legacy drain request");
					// Neither a new endpoint nor a control mutation waits for the held call or the observer.
					await manager.connectServers({ [MODERN]: CONFIGS[MODERN] }, {});
					expect((await manager.waitForStartup(0)).connected).toContain(MODERN);
					const modern = await call<ModernServerState>(MODERN, "whoami");
					harness.track(modern.pid);
					const opened = await daemon.open({ kind: MUTEX_KIND, scope: GLOBAL_SCOPE, key: "during-drain" });
					expect(opened.unit.leases).toBe(1);

					await upgradeDaemon(harness, second);
					await waitFor(() => !isAlive(second.generationPid), "the modern unit to leave the middle generation");
					expect(isAlive(first.generationPid)).toBe(true);
					expect(observer.closed).toBe(false);
					expect(await call<ModernServerState>(MODERN, "whoami")).toMatchObject({
						pid: modern.pid,
						calls: modern.calls + 1,
					});
					// The original control connection still owns its lease, even after the second upgrade.
					const { unit: mutex } = await daemon.request({ op: "describe", unit: opened.unit.id });
					expect(mutex.leases).toBe(1);
					await daemon.release(opened.lease!);
				} finally {
					observer.disconnect();
					release();
				}
				const state = await running;
				expect(state).toEqual({ pid: unit.pids[0], initializes: 1, calls: 1 });
				await waitFor(() => !isAlive(first.generationPid), "the held generation to retire");
				expect(await call<LegacyServerState>(LEGACY, STATE_TOOL)).toEqual({ ...state, calls: 2 });
			} finally {
				barrier.stop(true);
			}
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);

	it(
		"keeps serving a legacy client until it disconnects, then retires the old generation",
		async () => {
			const manager = openManager();
			const daemon = await daemonClient();
			const first = await currentGeneration(harness);
			await manager.connectServers({ [LEGACY]: CONFIGS[LEGACY] }, {});
			await manager.waitForStartup(0);
			const before = await call<LegacyServerState>(LEGACY, STATE_TOOL);
			const [unit] = await mcpUnits(daemon);
			const old = linkOver(await daemon.attach(unit.id));
			try {
				await upgradeDaemon(harness, first);
				const drain = await old.next(message => message.method === MCP_DRAIN_METHOD, "legacy drain");
				old.raw({ jsonrpc: "2.0", id: drain.id, error: { code: -32601, message: "Method not found" } });
				await old.next(message => message.method === MCP_RESUME_METHOD, "resume after refusal");
				const reply = await old.call("still-open", "tools/call", { name: STATE_TOOL, arguments: {} });
				expect(reply.result).toMatchObject({
					content: [{ type: "text", text: JSON.stringify({ ...before, calls: 2 }) }],
				});
				expect(isAlive(first.generationPid)).toBe(true);
			} finally {
				old.disconnect();
			}
			await waitFor(() => !isAlive(first.generationPid), "legacy client's generation to retire");
			expect(await call<LegacyServerState>(LEGACY, STATE_TOOL)).toEqual({ ...before, calls: 3 });
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);

	it(
		"serves queued work on the same session when a touch route opens during drain",
		async () => {
			const manager = openManager();
			const daemon = await daemonClient();
			const first = await currentGeneration(harness);
			await manager.connectServers({ [LEGACY]: CONFIGS[LEGACY] }, {});
			await manager.waitForStartup(0);
			const before = await call<LegacyServerState>(LEGACY, STATE_TOOL);
			harness.track(before.pid);
			const [unit] = await mcpUnits(daemon);
			const observer = linkOver(await daemon.attach(unit.id));
			const owner = await TouchOwner.connect(
				daemonTouchEndpoint(),
				(await Bun.file(daemonTokenPath()).text()).trim(),
			);
			try {
				await upgradeDaemon(harness, first);
				const drain = await observer.next(message => message.method === MCP_DRAIN_METHOD, "drain request");
				const route = await owner.open("late writer");
				// Neither the call nor a fire-and-forget restart should reach the new owner.
				// A later cancellation cannot undo a restart, even if it races the call.
				const abandoned = await daemon.attach(unit.id);
				const link = linkOver(abandoned);
				link.request("abandoned", "tools/call", { name: STATE_TOOL, arguments: {} });
				link.notify(MCP_RESTART_METHOD);
				await abandoned.drained();
				abandoned.close();
				await waitFor(() => link.closed, "abandoned attachment to close");
				const queued = call<LegacyServerState>(LEGACY, STATE_TOOL);
				expect(isAlive(first.generationPid)).toBe(true);
				observer.raw({ jsonrpc: "2.0", id: drain.id, result: true });
				expect(await queued).toEqual({ ...before, calls: 2 });
				await waitFor(() => !isAlive(first.generationPid), "the acknowledged generation to retire");
				owner.revoke(route);
			} finally {
				observer.disconnect();
				owner.close();
			}
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);

	it(
		"retires a generation whose last lease is released during drain and still idles the migrated server",
		async () => {
			const manager = openManager(SHORT_IDLE_MS);
			const daemon = await daemonClient();
			const first = await currentGeneration(harness);
			await manager.connectServers(CONFIGS, {});
			expect((await manager.waitForStartup(0)).connected.sort()).toEqual([LEGACY, MODERN]);
			harness.track((await call<ModernServerState>(MODERN, "whoami")).pid);
			// A call that is not cacheable: from here the handshake-era process holds a session.
			const legacyBefore = await call<LegacyServerState>(LEGACY, STATE_TOOL);
			harness.track(legacyBefore.pid);

			const legacy = (await mcpUnits(daemon)).find(unit => unit.pids.includes(legacyBefore.pid))!;
			const observer = linkOver(await daemon.attach(legacy.id));
			try {
				await upgradeDaemon(harness, first);
				await observer.next(message => message.method === MCP_DRAIN_METHOD, "legacy drain request");
				await manager.disconnectServer(LEGACY);
			} finally {
				observer.disconnect();
			}
			await waitFor(() => !isAlive(first.generationPid), "the old generation to retire");
			await waitFor(() => !isAlive(legacyBefore.pid), "the released handshake-era server to exit");

			// The modern server's idle window counts from its last request, not from the disconnect.
			const lastModernCallAt = Date.now();
			const modernAfter = await call<ModernServerState>(MODERN, "whoami");
			harness.track(modernAfter.pid);

			await manager.disconnectAll();

			await waitFor(() => !isAlive(modernAfter.pid), "modern server exit after the idle window", WAIT_MS);
			expect(Date.now() - lastModernCallAt).toBeGreaterThanOrEqual(SHORT_IDLE_MS - 100);
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);
});
