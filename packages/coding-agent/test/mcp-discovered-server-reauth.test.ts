import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { SourceMeta } from "../src/capability/types";
import { readMCPConfigFile, updateMCPServer } from "../src/mcp/config-writer";
import { MCPManager } from "../src/mcp/manager";
import type { MCPHttpServerConfig, MCPStdioServerConfig } from "../src/mcp/types";

const name = "cloudflare:cloudflare-api";

it("retains the discovered config and source for reauth even after connection fails", async () => {
	using dir = TempDir.createSync("@omp-mcp-discovered-");
	const manager = new MCPManager(dir.path());
	const config: MCPStdioServerConfig = { type: "stdio", command: process.execPath, args: ["-e", "process.exit(0)"] };
	const source: SourceMeta = {
		provider: "claude-plugins",
		providerName: "Claude Code Marketplace",
		path: dir.join(".mcp.json"),
		level: "user",
	};
	try {
		const result = await manager.connectServers({ [name]: config }, { [name]: source }, undefined, 0);
		expect(result.connectedServers).not.toContain(name);
		expect(manager.getConnectionStatus(name)).not.toBe("connected");
		expect(manager.getServerConfig(name)).toEqual(config);
		expect(manager.getSource(name)).toEqual(source);
		expect(manager.getServerConfig("never-registered")).toBeUndefined();
	} finally {
		await manager.disconnectAll();
	}
}, 15_000);

it("persists the reauth OAuth override under a colon-namespaced server name", async () => {
	using dir = TempDir.createSync("@omp-mcp-persist-");
	const file = dir.join("mcp.json");
	const config: MCPHttpServerConfig = {
		type: "http",
		url: "https://api.cloudflare.com/mcp",
		auth: { type: "oauth", credentialId: "mcp_oauth_test", tokenUrl: "https://auth.cloudflare.com/token" },
	};
	await updateMCPServer(file, name, config);
	expect((await readMCPConfigFile(file)).mcpServers?.[name]).toEqual(config);
});
