import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as configValue from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPServerCapabilities, MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { TOOL_NAME as DELAYED_TOOL_NAME } from "./fixtures/delayed-tool-mcp";
import { FakeHost } from "./mcp-host/link-fake-host";

const CONFIG: MCPStdioServerConfig = { type: "stdio", command: "fake-mcp-server" };

/** The real connect, taken before any test replaces it. */
const connectToServer = mcpClient.connectToServer;
const TEMPLATES_LIST = "resources/templates/list";

/**
 * One server played by a scripted MCP host. Connections to it are real down
 * to the link; the test decides how the server's catalog requests answer.
 */
class ScriptedServer {
	readonly host = new FakeHost();
	/** Make `resources/templates/list` fail with this message, an error other than "method not found". */
	templatesError?: string;
	/** Hold `resources/templates/list` until this settles. */
	templatesGate?: Promise<void>;
	/** Fires on each `resources/templates/list` request. */
	onTemplatesRequest?: () => void;

	constructor(capabilities: MCPServerCapabilities = { tools: {} }) {
		this.host.answer = (request, tunnel) => {
			const reply = (result: Record<string, unknown>) => {
				queueMicrotask(() => tunnel.push({ id: request.id, result }));
			};
			switch (request.method) {
				case "server/discover":
					reply({ resultType: "complete", supportedVersions: ["2026-07-28"], capabilities });
					break;
				case "subscriptions/listen":
					queueMicrotask(() => tunnel.acknowledge(request));
					break;
				case "resources/list":
					reply({ resources: [{ uri: "test://doc", name: "doc" }] });
					break;
				case TEMPLATES_LIST: {
					this.onTemplatesRequest?.();
					const message = this.templatesError;
					if (message) {
						queueMicrotask(() => tunnel.push({ id: request.id, error: { code: -32603, message } }));
						break;
					}
					void (this.templatesGate ?? Promise.resolve()).then(() =>
						reply({ resourceTemplates: [{ uriTemplate: "test://{id}", name: "by-id" }] }),
					);
					break;
				}
			}
		};
	}

	/** A live connection to the server on a tunnel of its own: `host.tunnels` lists them in connect order. */
	connect(): Promise<mcpClient.HostedMCPConnection> {
		return connectToServer("server", CONFIG, { access: this.host });
	}

	/** How many `method` requests reached the server, over every connection. */
	requests(method: string): number {
		return this.host.tunnels.flatMap(tunnel => tunnel.sent).filter(request => request.method === method).length;
	}
}

const managers: MCPManager[] = [];
const HANG_FIXTURE = path.join(import.meta.dir, "fixtures", "hang-during-init-mcp.ts");
const HANG: MCPStdioServerConfig = { type: "stdio", command: process.execPath, args: [HANG_FIXTURE] };

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const manager of managers.splice(0)) await manager.disconnectAll();
	await disposeLocalMcpHost();
});

function newManager(cwd = process.cwd()): MCPManager {
	const manager = new MCPManager(cwd);
	managers.push(manager);
	return manager;
}

/** Every connect hands out a live connection to `server`; tools list empty. */
async function connectsTo(server: ScriptedServer): Promise<void> {
	vi.spyOn(mcpClient, "connectToServer").mockResolvedValue(await server.connect());
	vi.spyOn(mcpClient, "listTools").mockResolvedValue([]);
}

/** A connect that reports its start and settles when the test resolves it. */
function heldConnect() {
	const started = Promise.withResolvers<void>();
	const result = Promise.withResolvers<mcpClient.HostedMCPConnection>();
	const impl = () => {
		started.resolve();
		return result.promise;
	};
	return { started: started.promise, resolve: result.resolve, impl };
}

/** A manager connected to a resource-capable scripted server. */
async function resourceServer(setup?: (server: ScriptedServer) => void) {
	const manager = newManager();
	const server = new ScriptedServer({ tools: {}, resources: {} });
	setup?.(server);
	await connectsTo(server);
	return { manager, server };
}

const resourcesOf = (manager: MCPManager) => manager.getServerResources("server")?.resources.map(r => r.uri);

describe("MCPManager initial connection ownership", () => {
	it("closes a stale connection that resolves after disconnectAll, but not the newer one", async () => {
		const manager = newManager();
		const server = new ScriptedServer();
		const stale = await server.connect();
		const current = await server.connect();
		const [staleTunnel, currentTunnel] = server.host.tunnels;
		const first = heldConnect();
		const second = heldConnect();
		vi.spyOn(mcpClient, "connectToServer").mockImplementationOnce(first.impl).mockImplementationOnce(second.impl);
		vi.spyOn(mcpClient, "listTools").mockResolvedValue([]);

		const firstLoad = manager.connectServers({ server: CONFIG }, {});
		await first.started;
		await manager.disconnectAll();
		first.resolve(stale);
		await firstLoad;
		expect(staleTunnel?.released).toBe(true);
		expect(manager.getConnectedServers()).toEqual([]);

		const secondLoad = manager.connectServers({ server: CONFIG }, {});
		await second.started;
		second.resolve(current);
		await secondLoad;
		expect(currentTunnel?.released).toBe(false);
		expect(manager.getConnectedServers()).toEqual(["server"]);
	});

	it("recovers tools after an initial handshake timeout", async () => {
		const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-initial-recovery-"));
		const manager = newManager(workDir);
		const toolName = `mcp__server_${DELAYED_TOOL_NAME}`;
		const rebound = Promise.withResolvers<void>();
		const connected = Promise.withResolvers<void>();
		const statusTypes: string[] = [];
		manager.setOnToolsChanged(tools => {
			if (tools.some(tool => tool.name === toolName)) rebound.resolve();
		});
		const config: MCPStdioServerConfig = {
			type: "stdio",
			command: process.execPath,
			args: [path.join(import.meta.dir, "fixtures", "delayed-tool-mcp.ts"), path.join(workDir, "first-start")],
			timeout: 1_000,
		};

		try {
			const result = await manager.connectServers(
				{ server: config },
				{},
				event => {
					statusTypes.push(event.type);
					if (event.type === "connected") connected.resolve();
				},
				0,
			);
			expect(result.errors.get("server")).toBe(
				'Connection to MCP server "server" timed out after 1000ms (connect timeout)',
			);
			await Promise.all([rebound.promise, connected.promise]);
			expect(manager.getConnectionStatus("server")).toBe("connected");
			expect(manager.getTools().map(tool => tool.name)).toEqual([toolName]);
			expect(statusTypes).toEqual(["connecting", "failed", "reconnecting", "connected"]);
		} finally {
			await manager.disconnectAll();
			await removeWithRetries(workDir);
		}
	}, 10_000);

	it("stops a startup-timeout retry when that server is disconnected", async () => {
		vi.useFakeTimers();
		const manager = newManager();
		const retry = heldConnect();
		const retryGate = Promise.withResolvers<mcpClient.HostedMCPConnection>();
		const connect = vi
			.spyOn(mcpClient, "connectToServer")
			.mockRejectedValueOnce(new mcpClient.MCPConnectionTimeoutError("server", 100))
			.mockImplementationOnce(() => {
				retry.impl();
				return retryGate.promise;
			})
			.mockRejectedValue(new Error("unexpected reconnect"));

		await manager.connectServers({ server: CONFIG }, {});
		await retry.started;
		await manager.disconnectServer("server");
		retryGate.reject(new Error("retry failed after disconnect"));
		for (let flush = 0; flush < 5; flush++) await Promise.resolve();
		vi.advanceTimersByTime(10_000);
		for (let flush = 0; flush < 5; flush++) await Promise.resolve();

		expect(connect).toHaveBeenCalledTimes(2);
		expect(manager.getConnectionStatus("server")).toBe("disconnected");
	});

	it("reports a tools/list failure and re-enables connects even when close hangs", async () => {
		const manager = newManager();
		const failed = await new ScriptedServer().connect();
		const stuckClose = Promise.withResolvers<void>();
		const close = vi.spyOn(failed.transport, "close").mockReturnValue(stuckClose.promise);
		const connect = vi
			.spyOn(mcpClient, "connectToServer")
			.mockResolvedValueOnce(failed)
			.mockRejectedValue(new Error("second connect refused"));
		vi.spyOn(mcpClient, "listTools").mockRejectedValueOnce(new Error("initial tools/list failed"));

		const result = await manager.connectServers({ server: CONFIG }, {});
		expect(result.errors.get("server")).toBe("initial tools/list failed");
		expect(close).toHaveBeenCalledTimes(1);
		expect(manager.getConnectedServers()).toEqual([]);
		// Not skipped on stale pending state.
		await manager.connectServers({ server: CONFIG }, {});
		expect(connect).toHaveBeenCalledTimes(2);
		stuckClose.resolve();
	});

	it("aborts a handshake still in flight on disconnectAll instead of leaving it to its timeout", async () => {
		const manager = newManager();
		const handshakes: Promise<unknown>[] = [];
		vi.spyOn(mcpClient, "connectToServer").mockImplementation((...args) => {
			const handshake = connectToServer(...args);
			handshakes.push(handshake.catch(error => error));
			return handshake;
		});

		// The server never answers `initialize`; the startup window leaves it in flight.
		await manager.connectServers({ hang: HANG }, {}, undefined, 200);
		expect(handshakes).toHaveLength(1);
		await manager.disconnectAll();
		// Only the abort can settle it before the default connect timeout.
		const outcome = await withTimeout(handshakes[0], 2_000, "handshake outlived disconnectAll");
		expect(outcome).toMatchObject({ name: "AbortError" });
	}, 10_000);

	it("reports only handshakes that failed before disconnectAll, not the ones it aborted", async () => {
		const manager = newManager();
		const deadFailed = Promise.withResolvers<void>();
		const loading = manager.connectServers(
			{ hang: HANG, dead: { type: "stdio", command: process.execPath, args: ["-e", "process.exit(1)"] } },
			{},
			event => {
				if (event.type === "failed" && event.serverName === "dead") deadFailed.resolve();
			},
			5_000,
		);
		await deadFailed.promise;
		await manager.disconnectAll();
		const result = await withTimeout(loading, 2_000, "startup window outlived disconnectAll");
		expect([...result.errors.keys()]).toEqual(["dead"]);
		expect(result.connectedServers).toEqual([]);
	}, 10_000);

	it("stops a reconnect still resolving its credentials on disconnectAll without starting its handshake", async () => {
		const manager = newManager();
		const connectStarted = Promise.withResolvers<void>();
		const connect = vi.spyOn(mcpClient, "connectToServer").mockImplementation((...args) => {
			connectStarted.resolve();
			return connectToServer(...args);
		});

		await manager.connectServers({ hang: { ...HANG, env: { PROBE: "!echo probe" } } }, {}, undefined, 200);
		// The `!command` credential can outlast the startup window on a loaded host.
		await connectStarted.promise;
		const credential = Promise.withResolvers<string | undefined>();
		vi.spyOn(configValue, "resolveConfigValue").mockImplementation(() => credential.promise);
		const reconnect = manager.reconnectServer("hang", { manual: true });
		await manager.disconnectAll();
		expect(await withTimeout(reconnect, 2_000, "reconnect outlived disconnectAll")).toBeNull();
		expect(connect).toHaveBeenCalledTimes(1);
	}, 10_000);

	it("settles an initial connect still resolving its credentials on disconnectAll", async () => {
		const manager = newManager();
		const connect = vi.spyOn(mcpClient, "connectToServer");
		const resolving = Promise.withResolvers<void>();
		vi.spyOn(configValue, "resolveConfigValue").mockImplementation(() => {
			resolving.resolve();
			return Promise.withResolvers<string | undefined>().promise;
		});

		// A zero startup window waits for every initial load; only the teardown can end this one.
		const loading = manager.connectServers(
			{ server: { ...CONFIG, env: { PROBE: "!echo probe" } } },
			{},
			undefined,
			0,
		);
		await resolving.promise;
		await manager.disconnectAll();
		const result = await withTimeout(loading, 2_000, "connectServers outlived disconnectAll");
		expect(result.errors.size).toBe(0);
		expect(connect).not.toHaveBeenCalled();
	});

	it("joins a catalog refresh whose resources landed while its templates are still listing", async () => {
		const templates = Promise.withResolvers<void>();
		const templatesRequested = Promise.withResolvers<void>();
		const { manager, server } = await resourceServer(server => {
			server.templatesGate = templates.promise;
			server.onTemplatesRequest = templatesRequested.resolve;
		});
		const listResources = mcpClient.listResources;
		const resourcesListed = Promise.withResolvers<void>();
		vi.spyOn(mcpClient, "listResources").mockImplementation(async (...args) => {
			const resources = await listResources(...args);
			resourcesListed.resolve();
			return resources;
		});

		await manager.connectServers({ server: CONFIG }, {});
		await manager.waitForStartup(0);
		await Promise.all([resourcesListed.promise, templatesRequested.promise]);
		let settled = false;
		const ensured = manager.ensureServerResources("server").then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);

		templates.resolve();
		await ensured;
		expect(manager.getServerResources("server")?.templates.map(t => t.uriTemplate)).toEqual(["test://{id}"]);
		expect(server.requests(TEMPLATES_LIST)).toBe(1);
		expect(server.requests("resources/list")).toBe(1);
	});

	it("retries only the templates of a catalog whose template listing failed transiently", async () => {
		const { manager, server } = await resourceServer(server => {
			server.templatesError = "templates unavailable";
		});

		await manager.connectServers({ server: CONFIG }, {});
		await manager.waitForStartup(0);
		await manager.ensureServerResources("server");
		expect(manager.getServerResources("server")?.templates).toEqual([]);
		const failedListings = server.requests(TEMPLATES_LIST);

		await manager.ensureServerResources("server");
		expect(server.requests(TEMPLATES_LIST)).toBe(failedListings + 1);

		server.templatesError = undefined;
		// Concurrent misses share one template retry.
		await Promise.all([manager.ensureServerResources("server"), manager.ensureServerResources("server")]);
		expect(server.requests(TEMPLATES_LIST)).toBe(failedListings + 2);
		expect(manager.getServerResources("server")).toEqual({
			resources: [{ uri: "test://doc", name: "doc" }],
			templates: [{ uriTemplate: "test://{id}", name: "by-id" }],
		});
		expect(server.requests("resources/list")).toBe(1);
	});

	it.each([false, true])(
		"keeps a catalog a read loaded before the post-handshake load (templates fail: %p)",
		async templatesFail => {
			const { manager, server } = await resourceServer(server => {
				if (templatesFail) server.templatesError = "templates unavailable";
			});
			// The startup continuation awaits the tools-changed handler before loading the catalog.
			const toolsHandled = Promise.withResolvers<void>();
			manager.setOnToolsChanged(() => toolsHandled.promise);

			await manager.connectServers({ server: CONFIG }, {});
			await manager.ensureServerResources("server");
			expect(resourcesOf(manager)).toEqual(["test://doc"]);
			await manager.ensureServerResources("server");
			toolsHandled.resolve();
			await manager.waitForStartup(0);
			expect(server.requests("resources/list")).toBe(1);
			expect(resourcesOf(manager)).toEqual(["test://doc"]);
		},
	);
});
