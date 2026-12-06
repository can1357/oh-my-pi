import { afterEach, describe, expect, it } from "bun:test";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPHttpServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type FlakyHttpMcpServer, startFlakyHttpMcpServer } from "./fixtures/flaky-http-mcp";

const GUARD_MS = 5_000;
const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];

describe("MCP lost remote server", () => {
	let dir: TempDir | undefined;
	let manager: MCPManager | undefined;
	let flaky: FlakyHttpMcpServer | undefined;

	afterEach(async () => {
		await manager?.disconnectAll();
		flaky?.stop();
		manager = undefined;
		flaky = undefined;
		await disposeLocalMcpHost();
		await dir?.remove();
	});

	async function connected() {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		flaky = startFlakyHttpMcpServer();
		manager = new MCPManager(dir.path());
		const statuses: McpConnectionStatusEvent["type"][] = [];
		manager.addConnectionStatusListener(event => statuses.push(event.type));
		const config: MCPHttpServerConfig = { type: "http", url: flaky.url, timeout: GUARD_MS };
		await manager.connectServers({ flaky: config }, {});
		// connectServers returns after a short non-blocking window; a loaded machine can leave the
		// server connected with `tools/list` still in flight. Settle startup before reading tools.
		expect((await manager.waitForStartup(0)).connected).toEqual(["flaky"]);
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered");
		return { manager, flaky, statuses, ping };
	}

	it("fails a tool call on a lost server promptly, then reaches the returned server on the next call", async () => {
		const { flaky, ping } = await connected();
		const before = await ping.execute("call-1", {}, noop, noCtx);
		expect(before.content[0]).toEqual({ type: "text", text: flaky.pong });
		const initializesBefore = flaky.initializes;

		flaky.setDown(true);
		const started = Date.now();
		const lost = await ping.execute("call-2", {}, noop, noCtx);

		expect(lost.isError).toBe(true);
		expect(lost.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("HTTP 503") });
		expect(Date.now() - started).toBeLessThan(GUARD_MS / 2);

		flaky.setDown(false);
		const back = await ping.execute("call-3", {}, noop, noCtx);

		expect(back.isError).toBeFalsy();
		// The redeployed server is a new generation, reached through a new session.
		expect(back.content[0]).toEqual({ type: "text", text: flaky.pong });
		expect(back.content[0]).not.toEqual(before.content[0]);
		expect(flaky.initializes).toBeGreaterThan(initializesBefore);
	});

	it("makes one reconnect attempt when initialize answers 429 with a non-zero Retry-After", async () => {
		dir = TempDir.createSync("@omp-mcp-429-transient-");
		flaky = startFlakyHttpMcpServer({ downStatus: 429, downRetryAfterSeconds: 1 });
		flaky.setDown(true);
		manager = new MCPManager(dir.path());
		const statuses: McpConnectionStatusEvent["type"][] = [];
		manager.addConnectionStatusListener(event => statuses.push(event.type));
		const config: MCPHttpServerConfig = { type: "http", url: flaky.url, timeout: GUARD_MS };
		await manager.connectServers({ flaky: config }, {});
		// Settle startup including the background reconnect attempt.
		await manager.waitForStartup(0);

		// The 429 carried a non-zero Retry-After, so the initial failure is
		// transient: the manager fires one reconnect attempt against the
		// still-down server instead of staying failed silently.
		expect(statuses).toContain("reconnecting");
		expect(flaky.refusals).toBe(2);
		expect(manager.getConnectionStatus("flaky")).toBe("disconnected");
		expect(manager.getTools().find(tool => tool.mcpServerName === "flaky")).toBeUndefined();

		// No endless schedule follows: the failed server recovers on the next
		// reconnect, once the server is back.
		flaky.setDown(false);
		const connection = await manager.reconnectServer("flaky");
		expect(connection).not.toBeNull();
		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered");
		const back = await ping.execute("call-1", {}, noop, noCtx);
		expect(back.isError).toBeFalsy();
		expect(back.content[0]).toEqual({ type: "text", text: flaky.pong });
		// Initial initialize plus the single reconnect attempt against the still-down server.
		expect(flaky.initializes).toBe(2);
	});

	it("a declined auth challenge on a working server leaves it connected and usable", async () => {
		const { manager, flaky, statuses, ping } = await connected();
		const initializesBefore = flaky.initializes;
		manager.setAuthHandler(async () => undefined);

		expect(await manager.reconnectServer("flaky", { authChallenge: { wwwAuthenticate: ["Bearer"] } })).toBeNull();

		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(statuses.filter(status => status === "connected")).toHaveLength(1);
		const result = await ping.execute("call-1", {}, noop, noCtx);
		expect(result.content[0]).toEqual({ type: "text", text: flaky.pong });
		// The server session was not torn down and opened again.
		expect(flaky.initializes).toBe(initializesBefore);
	});
});
