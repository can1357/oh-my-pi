import { expect, test } from "bun:test";
import type { SourceMeta } from "@oh-my-pi/pi-coding-agent/capability/types";
import { filterExaMCPServers, shouldFilterBrowserMCPForPrelude } from "@oh-my-pi/pi-coding-agent/mcp/config";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";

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

function http(query = ""): MCPServerConfig {
	return { type: "http", url: `https://mcp.exa.ai/mcp${query}` };
}

function stdio(...args: string[]): MCPServerConfig {
	return { type: "stdio", command: "npx", args: ["-y", "exa-mcp-server", ...args] };
}

test.each([
	["unrestricted HTTP", http(), false, []],
	["native HTTP tools", http(`?tools=${native}&exaApiKey=test-key`), false, ["test-key"]],
	["extra HTTP tools", http(`?tools=${extra}&exaApiKey=test-key`), true, ["test-key"]],
	["inline extra stdio tools", stdio(`--tools=${extra}`), true, []],
	["separate extra stdio tools", stdio("--tools", extra), true, []],
] as const)("keeps Exa MCP when it adds tools beyond native search (%s)", (_case, exa, kept, keys) => {
	const result = filterExaMCPServers({ exa }, { exa: source });
	expect(result.configs).toEqual(kept ? { exa } : {});
	if (kept) expect(result.sources.exa).toEqual(source);
	expect(result.exaApiKeys).toEqual([...keys]);
});
