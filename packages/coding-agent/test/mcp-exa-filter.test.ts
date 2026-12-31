import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SourceMeta } from "@oh-my-pi/pi-coding-agent/capability/types";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import "@oh-my-pi/pi-coding-agent/discovery";
import {
	filterExaMCPServers,
	loadAllMCPConfigs,
	type NativeExaContext,
	shouldFilterBrowserMCPForPrelude,
} from "@oh-my-pi/pi-coding-agent/mcp/config";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { useMcpConfigFixture } from "./helpers/Ucodingagen29";

test("filters browser MCP only with unrestricted browser and active, registered Eval", () => {
	const active = { restrictToolNames: false, browserEnabled: true, evalRegistered: true, evalActive: true };
	expect(shouldFilterBrowserMCPForPrelude(active)).toBe(true);
	for (const override of [
		{ restrictToolNames: true },
		{ browserEnabled: false },
		{ evalRegistered: false },
		{ evalActive: false },
	]) {
		expect(shouldFilterBrowserMCPForPrelude({ ...active, ...override })).toBe(false);
	}
});

const source: SourceMeta = { provider: "test", providerName: "Test", path: "/tmp/mcp.json", level: "user" };
const native = "web_search_exa";
const extra = `${native},web_fetch_exa`;
/** `web_search` as it runs Exa by default: provider enabled, keyless services allowed. */
const covered: NativeExaContext = { enabled: true, keyless: true, credential: false };

function http(query = ""): MCPServerConfig {
	return { type: "http", url: `https://mcp.exa.ai/mcp${query}` };
}

function stdio(...args: string[]): MCPServerConfig {
	return { type: "stdio", command: "npx", args: ["-y", "exa-mcp-server", ...args] };
}

function stdioWithEnv(env: Record<string, string>): MCPServerConfig {
	return { type: "stdio", command: "npx", args: ["-y", "exa-mcp-server"], env };
}

test.each([
	["unrestricted HTTP", http(), false, []],
	["native HTTP tools", http(`?tools=${native}&exaApiKey=test-key`), false, ["test-key"]],
	["extra HTTP tools", http(`?tools=${extra}&exaApiKey=test-key`), true, ["test-key"]],
	["inline extra stdio tools", stdio(`--tools=${extra}`), true, []],
	["separate extra stdio tools", stdio("--tools", extra), true, []],
] as const)("keeps Exa MCP when it adds tools beyond native search (%s)", (_case, exa, kept, keys) => {
	const result = filterExaMCPServers({ exa }, { exa: source }, covered);
	expect(result.configs).toEqual(kept ? { exa } : {});
	if (kept) expect(result.sources.exa).toEqual(source);
	expect(result.exaApiKeys).toEqual([...keys]);
});

test.each([
	["keyless services are off", { enabled: true, keyless: false, credential: false }],
	["native Exa is disabled", { enabled: false, keyless: true, credential: false }],
] as const)("keeps a keyless Exa MCP server web_search cannot replace (%s)", (_case, context) => {
	const exa = http();
	const result = filterExaMCPServers({ exa }, { exa: source }, context);
	expect(result.configs).toEqual({ exa });
	expect(result.sources.exa).toEqual(source);
	expect(result.exaApiKeys).toEqual([]);
});

test("drops a keyless Exa MCP server the session's own Exa credential covers", () => {
	const result = filterExaMCPServers(
		{ exa: http() },
		{ exa: source },
		{ ...covered, keyless: false, credential: true },
	);
	expect(result.configs).toEqual({});
});

test("a key one Exa MCP server carries covers the keyless ones", () => {
	const result = filterExaMCPServers(
		{ keyed: http("?exaApiKey=test-key"), plain: http() },
		{ keyed: source, plain: source },
		{ ...covered, keyless: false },
	);
	expect(result.configs).toEqual({});
	expect(result.exaApiKeys).toEqual(["test-key"]);
});

test("keeps an Exa MCP server whose EXA_API_KEY only its own connect resolves", () => {
	const exa = stdioWithEnv({ EXA_API_KEY: "!printf test-token" });
	const result = filterExaMCPServers({ exa }, { exa: source }, covered);
	expect(result.configs).toEqual({ exa });
	expect(result.exaApiKeys).toEqual([]);
});

test("resolves a stdio EXA_API_KEY that names an environment variable, as the server's connect does", () => {
	const saved = process.env.EXA_MCP_FILTER_KEY_REF;
	process.env.EXA_MCP_FILTER_KEY_REF = "test-token";
	try {
		const exa = stdioWithEnv({ EXA_API_KEY: "EXA_MCP_FILTER_KEY_REF" });
		const result = filterExaMCPServers({ exa }, { exa: source }, covered);
		expect(result.configs).toEqual({});
		expect(result.exaApiKeys).toEqual(["test-token"]);
	} finally {
		if (saved === undefined) delete process.env.EXA_MCP_FILTER_KEY_REF;
		else process.env.EXA_MCP_FILTER_KEY_REF = saved;
	}
});

describe("Exa MCP discovery", () => {
	const dirs = useMcpConfigFixture();
	// A developer's own Exa key would count as the session's credential and flip every expectation.
	const savedExaKey = process.env.EXA_API_KEY;

	beforeEach(() => {
		delete process.env.EXA_API_KEY;
	});

	afterEach(() => {
		if (savedExaKey === undefined) delete process.env.EXA_API_KEY;
		else process.env.EXA_API_KEY = savedExaKey;
	});

	/** Discovery of a project that configures Exa's keyless MCP endpoint, as a session with `overrides` and an optional Exa credential. */
	async function discover(overrides: Record<string, unknown>, credential = false) {
		await Bun.write(
			getMCPConfigPath("project", dirs.project),
			JSON.stringify({ mcpServers: { exa: { type: "http", url: "https://mcp.exa.ai/mcp" } } }),
		);
		clearFsCache();
		const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		try {
			if (credential) authStorage.keys.setRuntime("exa", "test-token");
			const result = await loadAllMCPConfigs(dirs.project, {
				settings: Settings.isolated(overrides),
				authStorage,
			});
			return { servers: Object.keys(result.configs), exaApiKeys: result.exaApiKeys };
		} finally {
			authStorage.close();
		}
	}

	test("keeps the configured keyless Exa MCP server when keyless web search is off", async () => {
		expect(await discover({ "providers.webKeyless": false })).toEqual({ servers: ["exa"], exaApiKeys: [] });
	});

	test("keeps it when native Exa is disabled", async () => {
		expect(await discover({ "exa.enabled": false })).toEqual({ servers: ["exa"], exaApiKeys: [] });
	});

	test("still folds it into native search when keyless web search is on or the session holds an Exa key", async () => {
		expect((await discover({})).servers).toEqual([]);
		expect((await discover({ "providers.webKeyless": false }, true)).servers).toEqual([]);
	});

	test("hands a project Exa server's key to native search when project config turns on live", async () => {
		await Bun.write(
			getMCPConfigPath("project", dirs.project),
			JSON.stringify({
				mcpServers: { exa: { type: "http", url: "https://mcp.exa.ai/mcp?exaApiKey=test-token" } },
			}),
		);
		clearFsCache();
		const manager = new MCPManager(dirs.project);
		try {
			await manager.discoverAndConnect({
				enableProjectConfig: false,
				filterExa: true,
				settings: Settings.isolated({ "providers.webKeyless": false }),
			});
			expect(Bun.env.EXA_API_KEY).toBeUndefined();

			await manager.reconcileProjectConfig(true);

			expect(Bun.env.EXA_API_KEY).toBe("test-token");
			expect(manager.listServers().map(server => server.name)).not.toContain("exa");
		} finally {
			await manager.disconnectAll();
		}
	});
});
