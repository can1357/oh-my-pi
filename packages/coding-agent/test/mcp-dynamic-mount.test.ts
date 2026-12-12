/**
 * Servers mounted at runtime (`o2ctl mcp mount`): connected now, in memory only,
 * never shadowing a configured server, and kept across `/mcp reload`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/discovery";
import { type MCPConfigLoader, MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPHttpServerConfig, MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { useMcpConfigFixture } from "./helpers/Ucodingagen29";
import { FakeHost, type FakeTunnel, type Message, settled } from "./mcp-host/link-fake-host";

const TIMEOUT_ENV = "OMP_MCP_TIMEOUT_MS";
const TOOLS = { tools: [{ name: "ping", inputSchema: { type: "object" } }] };

type Reply = { result: unknown } | { error: unknown } | undefined;
type Answer = (message: Message, tunnel: FakeTunnel) => Reply;

function http(server: string, extra?: Partial<MCPHttpServerConfig>): MCPHttpServerConfig {
	return { type: "http", url: `https://${server}.example.test/mcp`, ...extra };
}

/** A loader whose discovery finds exactly `configs()` at user level. */
function loading(configs: () => Record<string, MCPServerConfig>): MCPConfigLoader {
	return async () => ({ configs: configs(), sources: {}, exaApiKeys: [] });
}

describe("MCPManager runtime mounts", () => {
	const dirs = useMcpConfigFixture();
	let host: FakeHost;
	let answers: Record<string, Answer>;
	let manager: MCPManager | undefined;
	let savedTimeout: string | undefined;

	beforeEach(() => {
		savedTimeout = Bun.env[TIMEOUT_ENV];
		delete Bun.env[TIMEOUT_ENV];
		answers = {
			"server/discover": () => ({
				result: { resultType: "complete", capabilities: { tools: {} } },
			}),
			"tools/list": () => ({ result: TOOLS }),
		};
		host = new FakeHost();
		host.answer = (message, tunnel) => {
			const method = message.method;
			if (typeof method !== "string" || message.id === undefined) return;
			if (method === "subscriptions/listen") {
				queueMicrotask(() => tunnel.acknowledge(message));
				return;
			}
			const reply = answers[method]?.(message, tunnel);
			if (reply) queueMicrotask(() => tunnel.push({ id: message.id, ...reply }));
		};
	});

	afterEach(async () => {
		await manager?.disconnectAll();
		manager = undefined;
		if (savedTimeout === undefined) delete Bun.env[TIMEOUT_ENV];
		else Bun.env[TIMEOUT_ENV] = savedTimeout;
	});

	function create(loader?: MCPConfigLoader): MCPManager {
		manager = new MCPManager(dirs.project, loader, undefined, host);
		return manager;
	}

	async function writeProjectConfig(servers: Record<string, unknown>): Promise<string> {
		const file = path.join(dirs.project, ".omp", "mcp.json");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({ mcpServers: servers }, null, 2));
		return file;
	}

	it("resolves only after its tools are published and the owner's tools-changed handler saw them", async () => {
		const mcp = create();
		const seen: string[][] = [];
		mcp.setOnToolsChanged(async tools => {
			await settled();
			seen.push(tools.map(tool => tool.name));
		});

		const summary = await mcp.mountServer("live", http("live"));

		expect(summary).toMatchObject({
			name: "live",
			origin: "mounted",
			transport: "http",
			status: "connected",
		});
		expect(summary.tools).toHaveLength(1);
		expect(summary.tools).toEqual(mcp.getTools().map(tool => tool.name));
		expect(seen.at(-1)).toEqual(summary.tools);
		expect(mcp.listServers()).toEqual([summary]);
	});

	it("refuses a name a configured server holds, without touching it", async () => {
		const mcp = create();
		await mcp.connectServers({ srv: http("srv") }, {});
		await mcp.waitForStartup(0);

		await expect(mcp.mountServer("srv", http("other"))).rejects.toThrow('"srv" is a configured MCP server');
		await expect(mcp.mountServer("srv", undefined)).rejects.toThrow('"srv" is already connected');
		await expect(mcp.unmountServer("srv")).rejects.toThrow("not a mount");
		await expect(mcp.unmountServer("ghost")).rejects.toThrow("not mounted");

		expect(mcp.listServers()).toEqual([
			expect.objectContaining({
				name: "srv",
				origin: "config",
				status: "connected",
			}),
		]);
		expect(host.tunnels).toHaveLength(1);
		expect(host.tunnel.released).toBe(false);
	});

	it("swaps a mount only when asked to replace it", async () => {
		const mcp = create();
		await mcp.mountServer("swap", http("first"));
		const first = host.tunnel;

		await expect(mcp.mountServer("swap", http("second"))).rejects.toThrow("already mounted");
		const summary = await mcp.mountServer("swap", http("second"), {
			replace: true,
		});

		expect(summary).toMatchObject({
			name: "swap",
			origin: "mounted",
			status: "connected",
		});
		expect(first.released).toBe(true);
		expect(mcp.getServerConfig("swap")).toEqual(http("second"));
		expect(mcp.listServers().map(server => server.name)).toEqual(["swap"]);

		await mcp.unmountServer("swap");
		expect(mcp.listServers()).toEqual([]);
		expect(mcp.getTools()).toEqual([]);
		expect(host.tunnel.released).toBe(true);
	});

	it("activates a configured server with `enabled: false` by name, without writing config", async () => {
		const file = await writeProjectConfig({
			off: { ...http("off"), enabled: false },
		});
		const before = await Bun.file(file).text();
		const mcp = create();

		const summary = await mcp.mountServer("off", undefined);

		expect(summary).toMatchObject({
			name: "off",
			origin: "mounted",
			transport: "http",
			status: "connected",
		});
		expect(summary.tools).toHaveLength(1);
		expect(await Bun.file(file).text()).toBe(before);
		await expect(mcp.mountServer("missing", undefined)).rejects.toThrow("not a configured MCP server");
	});

	it("keeps a mount through project-config toggles, and activates no project server while opted out", async () => {
		await writeProjectConfig({
			live: http("live"),
			shadow: http("project-shadow"),
			later: { ...http("later"), enabled: false },
		});
		const mcp = create();
		await mcp.discoverAndConnect({ enableProjectConfig: false });
		await mcp.waitForStartup(0);
		await expect(mcp.mountServer("later", undefined)).rejects.toThrow("not a configured MCP server");
		await mcp.mountServer("shadow", http("mounted-shadow"));

		await mcp.reconcileProjectConfig(true);
		await mcp.waitForStartup(0);
		expect(mcp.getConnectionStatus("live")).toBe("connected");
		expect(mcp.describeServer("shadow")).toMatchObject({
			origin: "mounted",
			status: "connected",
		});
		expect(mcp.getServerConfig("shadow")).toEqual(http("mounted-shadow"));

		await mcp.reconcileProjectConfig(false);
		expect(mcp.getConnectionStatus("live")).toBe("disconnected");
		expect(mcp.describeServer("shadow")).toMatchObject({
			origin: "mounted",
			status: "connected",
		});
	});

	it("connects mounts again after disconnectAll and rediscovery, until the config defines the name", async () => {
		let configs: Record<string, MCPServerConfig> = { cfg: http("cfg") };
		const mcp = create(loading(() => configs));
		await mcp.discoverAndConnect();
		await mcp.waitForStartup(0);
		await mcp.mountServer("extra", http("extra"));

		await mcp.disconnectAll();
		expect(mcp.describeServer("extra")).toMatchObject({
			origin: "mounted",
			status: "disconnected",
		});
		await mcp.discoverAndConnect();
		await mcp.waitForStartup(0);

		expect(mcp.listServers()).toEqual([
			expect.objectContaining({
				name: "cfg",
				origin: "config",
				status: "connected",
			}),
			expect.objectContaining({
				name: "extra",
				origin: "mounted",
				status: "connected",
			}),
		]);

		configs = { cfg: http("cfg"), extra: http("configured-extra") };
		await mcp.disconnectAll();
		await mcp.discoverAndConnect();
		await mcp.waitForStartup(0);

		expect(mcp.describeServer("extra")).toMatchObject({
			origin: "config",
			status: "connected",
		});
		expect(mcp.getServerConfig("extra")).toEqual(http("configured-extra"));
	});

	it("leaves no server known and no unit leased when the mount is aborted mid-connect", async () => {
		const mcp = create();
		// The host attaches, then the server never answers discovery; no timeout ends the connect.
		answers["server/discover"] = () => undefined;
		const controller = new AbortController();
		const mounting = mcp.mountServer("slow", http("slow", { timeout: 0 }), {
			signal: controller.signal,
		});
		const tunnel = await host.attached(1);
		expect(mcp.describeServer("slow")).toMatchObject({
			origin: "mounted",
			status: "connecting",
		});

		controller.abort();
		await expect(mounting).rejects.toThrow();
		await settled();

		expect(tunnel.released).toBe(true);
		expect(mcp.describeServer("slow")).toBeUndefined();
		expect(mcp.listServers()).toEqual([]);
	});

	it("leaves nothing mounted when the connect fails", async () => {
		const mcp = create();
		answers["tools/list"] = () => ({
			error: { code: -32603, message: "catalog unavailable" },
		});

		await expect(mcp.mountServer("broken", http("broken"))).rejects.toThrow("catalog unavailable");

		expect(mcp.describeServer("broken")).toBeUndefined();
		expect(mcp.listServers()).toEqual([]);
		expect(mcp.getTools()).toEqual([]);
		answers["tools/list"] = () => ({ result: TOOLS });
		expect(await mcp.mountServer("broken", http("broken"))).toMatchObject({
			status: "connected",
		});
	});
});
