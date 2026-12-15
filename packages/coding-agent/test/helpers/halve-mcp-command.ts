import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { reset as resetDiscoveryCache } from "@oh-my-pi/pi-coding-agent/discovery";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import * as oauthFlow from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import type { MCPStoredOAuthCredential } from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import type { MCPConfigFile, MCPHttpServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { handleMcpAcp } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/mcp";
import type { SlashCommandResult, SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import {
	getConfigRootDir,
	getMCPConfigPath,
	getProjectDir,
	removeWithRetries,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { restoreEnvValue } from "./settings-test-state";

export const RAW_SERVER_URL = `https://\${MCP_HOST}/mcp`;
export const EXPANDED_SERVER_URL = "https://mcp.example.com/mcp";
export const AUTH_ERROR = new Error(
	'HTTP 401: {"authorization_url":"https://auth.example.com/authorize","token_url":"https://auth.example.com/token"}',
);
export const TOKEN_RESPONSE = { access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 };
export const TOKEN_URL = "https://auth.example.com/token";
/** Authorization-server metadata endpoints on auth.example.com. */
export const ENDPOINTS = { authorization_endpoint: "https://auth.example.com/authorize", token_endpoint: TOKEN_URL };
const CALLBACK = "http://127.0.0.1:53192/callback";

/** Stored credential for a server URL. */
export function credentialFor(storage: AuthStorage, url: string): MCPStoredOAuthCredential | undefined {
	return storage.credentials.get(oauthFlow.mcpOAuthCredentialId(url)) as MCPStoredOAuthCredential | undefined;
}

const openAuthStores: AuthStorage[] = [];
/** In-memory auth store; closed after each test (leaked sqlite handles can crash a later GC sweep). */
export function freshAuthStorage(): AuthStorage {
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	openAuthStores.push(storage);
	return storage;
}

export interface McpTestEnv {
	projectDir: string;
	agentDir: string;
}

/** Fresh temp project/agent dirs and `MCP_HOST=mcp.example.com` per test; everything restored after. */
export function useMcpTestEnv(): McpTestEnv {
	const env: McpTestEnv = { projectDir: "", agentDir: "" };
	const originalProjectDir = getProjectDir();
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let originalMcpHost: string | undefined;
	beforeAll(() => initTheme());
	beforeEach(async () => {
		env.projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-project-"));
		env.agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-agent-"));
		originalMcpHost = Bun.env.MCP_HOST;
		Bun.env.MCP_HOST = process.env.MCP_HOST = "mcp.example.com";
		setProjectDir(env.projectDir);
		setAgentDir(env.agentDir);
	});
	afterEach(async () => {
		while (openAuthStores.length > 0) openAuthStores.pop()?.close();
		vi.useRealTimers();
		vi.restoreAllMocks();
		clearFsCache();
		resetDiscoveryCache();
		restoreEnvValue("MCP_HOST", originalMcpHost);
		setProjectDir(originalProjectDir);
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		await removeWithRetries(env.projectDir);
		await removeWithRetries(env.agentDir);
	});
	return env;
}

export async function writeMcpConfig(file: string, config: MCPConfigFile): Promise<void> {
	await Bun.write(file, `${JSON.stringify(config, null, 2)}\n`);
}

/** Parsed MCP config file, or `{}` when it does not exist. */
export async function readMcpConfig(file: string): Promise<MCPConfigFile> {
	const handle = Bun.file(file);
	return (await handle.exists()) ? ((await handle.json()) as MCPConfigFile) : {};
}

export const userConfigPath = (projectDir: string) => getMCPConfigPath("user", projectDir);

/** Writes the project config with one http server at {@link RAW_SERVER_URL}. */
export function writeEnvServer(extra: Partial<MCPHttpServerConfig> = {}, name = "envserver"): Promise<void> {
	return writeMcpConfig(getMCPConfigPath("project"), {
		mcpServers: { [name]: { type: "http", url: RAW_SERVER_URL, ...extra } },
	});
}

export async function savedServer(name = "envserver"): Promise<Partial<MCPHttpServerConfig>> {
	return ((await readMcpConfig(getMCPConfigPath("project"))).mcpServers?.[name] ?? {}) as MCPHttpServerConfig;
}

type RouteReply = Response | object;
export type Route = RouteReply | ((init: RequestInit | undefined) => RouteReply);

/**
 * Stubs `globalThis.fetch`: a route matches its exact URL or that URL plus a query.
 * Plain objects answer as JSON; everything else is a 404 unless `fallback` handles it.
 */
export function routeFetch(
	routes: Record<string, Route>,
	fallback?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
) {
	const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		for (const key in routes) {
			if (url !== key && !url.startsWith(`${key}?`)) continue;
			const route = routes[key];
			const reply = typeof route === "function" ? route(init) : route;
			return reply instanceof Response ? reply : Response.json(reply);
		}
		return fallback ? fallback(input, init) : new Response("not found", { status: 404 });
	};
	return vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
}

/** Token endpoint that records each request body and answers with {@link TOKEN_RESPONSE}. */
export function tokenEndpoint(requests: URLSearchParams[]): Route {
	return init => {
		requests.push(new URLSearchParams(String(init?.body ?? "")));
		return TOKEN_RESPONSE;
	};
}

export function freshTokens(access = "fresh-access") {
	return { access, refresh: "fresh-refresh", expires: Date.now() + 3_600_000 };
}

export type LoginSpy = Mock<oauthFlow.MCPOAuthFlow["login"]>;

export function loginReturns(access = "fresh-access"): LoginSpy {
	return vi.spyOn(oauthFlow.MCPOAuthFlow.prototype, "login").mockResolvedValue(freshTokens(access));
}

/**
 * Login that builds the real authorization URL (recorded in the returned list), then either
 * exchanges a code at the token endpoint or returns fresh tokens.
 */
export function loginViaAuthUrl(exchange = false): URL[] {
	const urls: URL[] = [];
	vi.spyOn(oauthFlow.MCPOAuthFlow.prototype, "login").mockImplementation(async function (
		this: oauthFlow.MCPOAuthFlow,
	) {
		urls.push(new URL((await this.generateAuthUrl("state", CALLBACK)).url));
		return exchange ? await this.exchangeToken("authorization-code", "state", CALLBACK) : freshTokens();
	});
	return urls;
}

export function rejectConnect(error: Error = AUTH_ERROR) {
	return vi.spyOn(mcpClient, "connectToServer").mockRejectedValue(error);
}

export type ConnectSpy = Mock<typeof mcpClient.connectToServer>;

/** The anonymous handshake succeeds (only tool calls may need OAuth). */
export function acceptConnect(): ConnectSpy {
	vi.spyOn(mcpClient, "disconnectServer").mockResolvedValue();
	return vi.spyOn(mcpClient, "connectToServer").mockResolvedValue({ capabilities: {} } as never);
}

export interface AcpHarness {
	runtime: SlashCommandRuntime;
	outputs: string[];
	/** Resolves with the first output line matching `predicate`. */
	waitForOutput(predicate: (line: string) => boolean): Promise<string>;
	/** Dispatches `/mcp <args>`. */
	run(args: string): Promise<SlashCommandResult>;
}

/** Minimal ACP slash-command runtime that records output lines. */
export function acpRuntime(options: {
	cwd: string;
	authStorage?: AuthStorage;
	signal?: AbortSignal;
	mcpManager?: SlashCommandRuntime["mcpManager"];
}): AcpHarness {
	const outputs: string[] = [];
	const waiters: Array<{ predicate: (line: string) => boolean; resolve: (line: string) => void }> = [];
	const runtime = {
		// ACP sessions own no config-discovered MCP manager: config edits reload nothing.
		session: { modelRegistry: { authStorage: options.authStorage ?? {} }, reloadMCPServers: async () => undefined },
		sessionManager: {},
		settings: Settings.isolated(),
		cwd: options.cwd,
		signal: options.signal,
		mcpManager: options.mcpManager,
		output: (text: string) => {
			outputs.push(text);
			for (let index = waiters.length - 1; index >= 0; index--) {
				if (!waiters[index]!.predicate(text)) continue;
				waiters.splice(index, 1)[0]!.resolve(text);
			}
		},
		refreshCommands: () => {},
		reloadPlugins: () => Promise.resolve(),
	} as unknown as SlashCommandRuntime;
	return {
		runtime,
		outputs,
		run: args => handleMcpAcp({ name: "mcp", args, text: `/mcp ${args}` }, runtime),
		waitForOutput(predicate) {
			const existing = outputs.find(predicate);
			if (existing !== undefined) return Promise.resolve(existing);
			const waiter = Promise.withResolvers<string>();
			waiters.push({ predicate, resolve: waiter.resolve });
			return waiter.promise;
		},
	};
}
