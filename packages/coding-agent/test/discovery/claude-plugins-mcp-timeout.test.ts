import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import type { MCPServer } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { logger } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery/claude-plugins";
import { useTempHome, writeRegistry } from "../helpers/tcodingagen30-discovery-plugins";

describe("Claude plugin MCP timeout compatibility", () => {
	const ctx = useTempHome("claude-plugins-timeout-");

	/** Installs one user-scope plugin whose `.mcp.json` stdio server carries `timeout` (ms). */
	async function installPluginWithTimeout(timeout: number): Promise<void> {
		const pluginPath = path.join(ctx.home, "plugins", "sap-fiori-mcp-server");
		await Bun.write(
			path.join(pluginPath, ".mcp.json"),
			JSON.stringify({
				mcpServers: { "fiori-mcp": { type: "stdio", timeout, command: "npx", args: ["fiori-mcp"] } },
			}),
		);
		await writeRegistry(ctx.home, { "sap-fiori-mcp-server@claude-plugins-official": pluginPath });
	}

	// Regression (#12485): SAP plugins ship `"timeout": 600`, which Claude Code ignores (<1000 is
	// invalid there). Passing it verbatim gave npx servers a 600ms budget so they never came up;
	// dropping it lets resolveMCPTimeoutMs apply OMP's default.
	test.each([
		[600, undefined, true],
		[60000, 60000, false],
	])(".mcp.json timeout %p resolves to %p (warns: %p) (#12485)", async (timeout, expected, warns) => {
		await installPluginWithTimeout(timeout);

		const result = await loadCapability<MCPServer>("mcps", { cwd: ctx.home, providers: ["claude-plugins"] });
		const server = result.items.find(i => i.name === "sap-fiori-mcp-server:fiori-mcp");
		expect(server).toBeDefined();
		expect(server?.timeout).toBe(expected);
		expect(result.warnings.some(w => w.includes("timeout"))).toBe(warns);
	});

	test("the dropped-timeout warning survives the real MCP config consumer", async () => {
		// Regression (review on #14574): loadAllMCPConfigs() is what users hit at startup.
		await installPluginWithTimeout(600);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		await loadAllMCPConfigs(ctx.home, { enableProjectConfig: false });
		expect(warn.mock.calls.some(([message]) => String(message).includes("timeout"))).toBe(true);
	});
});
