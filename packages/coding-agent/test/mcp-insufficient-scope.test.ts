import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import * as oauthDiscovery from "@oh-my-pi/pi-coding-agent/mcp/oauth-discovery";
import { type MCPStoredOAuthCredential, mcpOAuthCredentialId } from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import { MCPOAuthCancelledError, reauthorizeMcpServer } from "@oh-my-pi/pi-coding-agent/mcp/oauth-reauth";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPAuthChallenge, MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

const STEP_UP_CHALLENGE =
	'Bearer error="insufficient_scope", scope="cabinet:write", resource_metadata="https://jug.example/.well-known/oauth-protected-resource/mcp"';
const WRITE_TOKEN = "Bearer read-write";

/**
 * A handshake-era Streamable HTTP server whose one tool refuses any token but
 * {@link WRITE_TOKEN} with HTTP 403 and `challenge`.
 */
function startScopedServer(challenge: string) {
	const seen = { toolCalls: 0 };
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(request) {
			if (request.method === "GET") return new Response(null, { status: 405 });
			if (request.method !== "POST") return new Response(null, { status: 200 });
			const message = (await request.json()) as { id?: string | number; method: string };
			if (message.id === undefined) return new Response(null, { status: 202 });
			let result: unknown = {};
			switch (message.method) {
				case "initialize":
					result = {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "jug", version: "1.0.0" },
					};
					break;
				case "tools/list":
					result = { tools: [{ name: "save_version", inputSchema: { type: "object" } }] };
					break;
				case "tools/call":
					seen.toolCalls++;
					if (request.headers.get("Authorization") !== WRITE_TOKEN) {
						return new Response(JSON.stringify({ error: "insufficient_scope" }), {
							status: 403,
							headers: { "Content-Type": "application/json", "WWW-Authenticate": challenge },
						});
					}
					result = { content: [{ type: "text", text: "saved" }] };
					break;
			}
			return Response.json({ jsonrpc: "2.0", id: message.id, result });
		},
	});
	return { url: `http://127.0.0.1:${server.port}/mcp`, seen, stop: () => server.stop(true) };
}

describe("MCP tool call refused with 403 insufficient_scope", () => {
	const noop = () => {};
	const noCtx = {} as Parameters<MCPTool["execute"]>[3];
	let cleanup: (() => Promise<void>) | undefined;

	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
		await disposeLocalMcpHost();
	});

	/** Connect with a read-only token; `authorize` answers each challenge with the config to reconnect with. */
	async function connect(
		authorize: (current: MCPServerConfig) => MCPServerConfig | undefined,
		challenge = STEP_UP_CHALLENGE,
	) {
		const workDir = TempDir.createSync("omp-mcp-step-up-");
		const remote = startScopedServer(challenge);
		const manager = new MCPManager(workDir.path());
		cleanup = async () => {
			await manager.disconnectAll();
			await remote.stop();
			await workDir.remove();
		};
		const config: MCPServerConfig = {
			type: "http",
			url: remote.url,
			timeout: 5_000,
			headers: { Authorization: "Bearer read-only" },
		};
		const challenges: MCPAuthChallenge[] = [];
		manager.setAuthHandler(async (_name, received) => {
			challenges.push(received);
			return authorize(config);
		});
		await manager.connectServers({ jug: config }, {});
		await manager.waitForStartup(0);
		const tool = manager.getTools().find(candidate => candidate.mcpServerName === "jug");
		if (!tool) throw new Error("jug tool not registered");
		return { tool, remote, challenges };
	}

	// MCP step-up (RFC 6750 §3.1, #20340): one retry only after consent.
	it.each([
		["new grant works", STEP_UP_CHALLENGE, WRITE_TOKEN, 1, 2, "saved"],
		["authorization declined", STEP_UP_CHALLENGE, undefined, 1, 1, "HTTP 403"],
		["new grant still lacks scope", STEP_UP_CHALLENGE, "Bearer read-only", 1, 2, "insufficient_scope"],
		["different 403 challenge", 'Bearer error="invalid_token"', undefined, 0, 1, "HTTP 403"],
	] as const)(
		"%s",
		async (_name, challenge, authorization, prompts, calls, text) => {
			const { tool, remote, challenges } = await connect(
				current =>
					authorization
						? {
								...current,
								headers: { Authorization: authorization },
							}
						: undefined,
				challenge,
			);
			const result = await tool.execute("save", {}, noop, noCtx);
			expect(challenges).toEqual(prompts ? [{ wwwAuthenticate: [challenge] }] : []);
			expect(remote.seen.toolCalls).toBe(calls);
			if (authorization === WRITE_TOKEN) {
				expect(result.details?.isError).toBeFalsy();
				expect(result.content).toEqual([{ type: "text", text }]);
			} else {
				expect(result.details?.isError).toBe(true);
				expect(JSON.stringify(result.content)).toContain(text);
			}
		},
		20_000,
	);
});

describe("step-up reauthorization scopes", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("requests the granted, advertised and challenged scopes together", async () => {
		const serverUrl = "https://jug.example/mcp";
		const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		try {
			const granted: MCPStoredOAuthCredential = {
				type: "oauth",
				access: "read-only",
				refresh: "refresh",
				expires: Date.now() + 3_600_000,
				scope: "cabinet:read offline_access",
			};
			await authStorage.credentials.set(mcpOAuthCredentialId(serverUrl), granted);
			vi.spyOn(mcpClient, "connectToServer").mockRejectedValue(new Error("HTTP 401: Unauthorized"));
			// Protected-resource metadata advertises only the baseline scope.
			vi.spyOn(oauthDiscovery, "discoverOAuthEndpoints").mockResolvedValue({
				authorizationUrl: "https://auth.jug.example/authorize",
				tokenUrl: "https://auth.jug.example/token",
				scopes: "cabinet:read",
			});
			const controller = new AbortController();
			let authorizeUrl: URL | undefined;

			const reauth = reauthorizeMcpServer(
				"jug",
				{
					filePath: "/nonexistent/mcp.json",
					scope: "user",
					discovered: true,
					config: { type: "http", url: serverUrl, oauth: { clientId: "public-client", callbackPort: 38475 } },
				},
				{
					authStorage,
					authChallenge: { wwwAuthenticate: [STEP_UP_CHALLENGE] },
					silent: true,
					signal: controller.signal,
					onAuth: info => {
						authorizeUrl = new URL(info.url);
						controller.abort();
					},
				},
			);

			await expect(reauth).rejects.toBeInstanceOf(MCPOAuthCancelledError);
			expect(authorizeUrl?.searchParams.get("scope")).toBe("cabinet:read offline_access cabinet:write");
		} finally {
			authStorage.close();
		}
	});

	it("keeps the advertised baseline when the stored grant does not record its scopes", async () => {
		const serverUrl = "https://jug.example/mcp";
		const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		try {
			// A login minted before grants recorded their `scope`.
			const legacy: MCPStoredOAuthCredential = {
				type: "oauth",
				access: "read-only",
				refresh: "refresh",
				expires: Date.now() + 3_600_000,
			};
			await authStorage.credentials.set(mcpOAuthCredentialId(serverUrl), legacy);
			vi.spyOn(mcpClient, "connectToServer").mockRejectedValue(new Error("HTTP 401: Unauthorized"));
			const documents: Record<string, unknown> = {
				"https://jug.example/.well-known/oauth-protected-resource/mcp": {
					resource: serverUrl,
					authorization_servers: ["https://auth.jug.example"],
					scopes_supported: ["cabinet:read"],
				},
				"https://auth.jug.example/.well-known/oauth-authorization-server": {
					issuer: "https://auth.jug.example",
					authorization_endpoint: "https://auth.jug.example/authorize",
					token_endpoint: "https://auth.jug.example/token",
				},
			};
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(input => {
					const url = input instanceof Request ? input.url : String(input);
					return url in documents ? Response.json(documents[url]) : new Response("not found", { status: 404 });
				}),
			);
			const controller = new AbortController();
			let authorizeUrl: URL | undefined;

			const reauth = reauthorizeMcpServer(
				"jug",
				{
					filePath: "/nonexistent/mcp.json",
					scope: "user",
					discovered: true,
					config: { type: "http", url: serverUrl, oauth: { clientId: "public-client", callbackPort: 38476 } },
				},
				{
					authStorage,
					authChallenge: { wwwAuthenticate: [STEP_UP_CHALLENGE] },
					silent: true,
					signal: controller.signal,
					onAuth: info => {
						authorizeUrl = new URL(info.url);
						controller.abort();
					},
				},
			);

			await expect(reauth).rejects.toBeInstanceOf(MCPOAuthCancelledError);
			expect(authorizeUrl?.searchParams.get("scope")).toBe("cabinet:read cabinet:write");
		} finally {
			authStorage.close();
		}
	});
});
