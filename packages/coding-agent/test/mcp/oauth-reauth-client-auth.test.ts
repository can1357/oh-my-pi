/**
 * Post-reauth reconnect contracts: a client `Authorization` header or stale `auth`
 * block would shadow the fresh url-keyed credential `/mcp reauth` writes, so hosts
 * clear that surface (`clearMcpClientAuthSurface`) and install the cleaned
 * definition before reconnecting (`reconnectMcpManagerServer`).
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { clearMcpClientAuthSurface, reconnectMcpManagerServer } from "@oh-my-pi/pi-coding-agent/mcp/oauth-reauth";
import type { MCPAuthConfig, MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const staleAuth: MCPAuthConfig = {
	type: "oauth",
	credentialId: "mcp_oauth:profile:old",
	tokenUrl: "https://auth.example.com/token",
};

function asHttp(config: MCPServerConfig): MCPServerConfig & { url: string; headers?: Record<string, string> } {
	if (config.type !== "http" && config.type !== "sse") throw new Error(`expected http/sse, got ${config.type}`);
	return config;
}

describe("clearMcpClientAuthSurface", () => {
	test("strips every Authorization header spelling and the auth block without mutating the input", () => {
		const config: MCPServerConfig = {
			type: "http",
			url: "https://mcp.example.com/mcp",
			headers: { Authorization: "Bearer stale-token", authorization: "Bearer also-stale", "X-Custom": "keep" },
			auth: staleAuth,
		};
		const cleaned = asHttp(clearMcpClientAuthSurface(config));
		expect(cleaned).toEqual({ type: "http", url: "https://mcp.example.com/mcp", headers: { "X-Custom": "keep" } });
		expect(config.auth).toBe(staleAuth);
		expect(Object.keys(asHttp(config).headers ?? {})).toContain("Authorization");
	});

	test("drops the auth block from stdio definitions without touching the rest", () => {
		const cleaned = clearMcpClientAuthSurface({
			type: "stdio",
			command: "some-server",
			args: ["--stdio"],
			auth: staleAuth,
		});
		expect(cleaned).toEqual({ type: "stdio", command: "some-server", args: ["--stdio"] });
	});
});

/** Minimal fake of the manager surface {@link reconnectMcpManagerServer} uses. */
class FakeReconnectManager {
	readonly configs = new Map<string, MCPServerConfig>();
	readonly updated: MCPServerConfig[] = [];
	readonly reconnected: Array<{ name: string; manual?: boolean }> = [];
	readonly order: string[] = [];
	pending: Promise<unknown> | undefined;
	status: "connected" | "connecting" | "disconnected" = "connected";
	/** What the manual reconnect yields: a connection, or null when it failed. */
	outcome: object | null = {};

	getServerConfig(name: string): MCPServerConfig | undefined {
		return this.configs.get(name);
	}
	updateServerConfig(name: string, config: MCPServerConfig): Promise<unknown> | undefined {
		this.updated.push(config);
		this.configs.set(name, config);
		this.order.push("update");
		return this.pending;
	}
	async reconnectServer(name: string, options?: { manual?: boolean }): Promise<object | null> {
		this.reconnected.push({ name, manual: options?.manual });
		this.order.push("reconnect");
		return this.outcome;
	}
	getConnectionStatus(): "connected" | "connecting" | "disconnected" {
		return this.status;
	}
	reconnect(name: string, selected: MCPServerConfig) {
		return reconnectMcpManagerServer(this as unknown as MCPManager, name, selected);
	}
}

describe("reconnectMcpManagerServer", () => {
	const selected: MCPServerConfig = { type: "http", url: "https://acp.example.com/mcp" };

	test("awaits the superseded reconnect, then starts a fresh manual attempt with the auth surface cleared", async () => {
		const manager = new FakeReconnectManager();
		manager.configs.set("client-server", { ...selected, headers: { Authorization: "Bearer t" }, auth: staleAuth });
		const release = Promise.withResolvers<void>();
		manager.pending = release.promise.then(() => {
			manager.order.push("pending-settled");
		});

		const call = manager.reconnect("client-server", selected);
		expect(manager.reconnected).toEqual([]);
		release.resolve();
		expect(await call).toBe("connected");
		expect(manager.order).toEqual(["update", "pending-settled", "reconnect"]);
		expect(manager.reconnected).toEqual([{ name: "client-server", manual: true }]);
		expect(manager.updated[0]).toEqual({ type: "http", url: "https://acp.example.com/mcp", headers: {} });
	});

	test("never reports a failed reconnect as connected, whatever the entry's status says", async () => {
		const manager = new FakeReconnectManager();
		manager.configs.set("client-server", selected);
		manager.outcome = null;
		expect(await manager.reconnect("client-server", selected)).toBe("disconnected");
		manager.status = "connecting";
		expect(await manager.reconnect("client-server", selected)).toBe("connecting");
	});

	test("refuses a manager entry that is not the reauthorized definition", async () => {
		// An ACP client's `foo` at URL B must not be stripped and reconnected for a config-file `foo` at URL A.
		const manager = new FakeReconnectManager();
		manager.configs.set("foo", { type: "http", url: "https://b.example.com/mcp", headers: { Authorization: "x" } });

		expect(await manager.reconnect("foo", { type: "http", url: "https://a.example.com/mcp" })).toBeUndefined();
		expect(manager.updated).toEqual([]);
		expect(manager.reconnected).toEqual([]);
	});

	test("treats an env-expanded URL as the same server, and no manager as nothing to reconnect", async () => {
		const manager = new FakeReconnectManager();
		manager.configs.set("env-server", { type: "http", url: "https://mcp.example.com/mcp" });
		// eslint-disable-next-line no-template-curly-in-string -- raw placeholder expanded by the identity check
		const envSelected: MCPServerConfig = { type: "http", url: "https://${MCP_HOST}/mcp" };
		const originals = [Bun.env.MCP_HOST, process.env.MCP_HOST];
		Bun.env.MCP_HOST = process.env.MCP_HOST = "mcp.example.com";
		try {
			expect(await manager.reconnect("env-server", envSelected)).toBe("connected");
		} finally {
			for (const [i, store] of [Bun.env, process.env].entries()) {
				if (originals[i] === undefined) delete store.MCP_HOST;
				else store.MCP_HOST = originals[i];
			}
		}
		expect(await reconnectMcpManagerServer(undefined, "env-server", envSelected)).toBeUndefined();
	});
});

describe("MCPManager.updateServerConfig", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("returns the in-flight reconnection so a fresh attempt can supersede it", async () => {
		using cwd = TempDir.createSync("@omp-manager-update-");
		// The connect hangs until released, then fails; the attempt aborts on the
		// identity check once the definition is replaced.
		const connectUrls: Array<string | undefined> = [];
		const blocker = Promise.withResolvers<never>();
		const reachedConnect = Promise.withResolvers<void>();
		vi.spyOn(mcpClient, "connectToServer").mockImplementation(((_name: string, config: MCPServerConfig) => {
			connectUrls.push(asHttp(config).url);
			reachedConnect.resolve();
			return blocker.promise;
		}) as never);
		const manager = new MCPManager(cwd.path());
		const oldConfig: MCPServerConfig = {
			type: "http",
			url: "https://mcp.example.com/mcp",
			headers: { Authorization: "Bearer old-token" },
			auth: staleAuth,
		};
		const newConfig = clearMcpClientAuthSurface(oldConfig);
		expect(manager.updateServerConfig("envserver", oldConfig)).toBeUndefined();
		const inFlight = manager.reconnectServer("envserver");
		await reachedConnect.promise;
		expect(connectUrls).toEqual(["https://mcp.example.com/mcp"]);

		const pending = manager.updateServerConfig("envserver", newConfig);
		expect(pending).toBeInstanceOf(Promise);
		blocker.reject(new Error("connect failed"));
		expect(await pending).toBeNull();
		expect(await inFlight).toBeNull();
		expect(manager.getServerConfig("envserver")).toBe(newConfig);
	});
});
