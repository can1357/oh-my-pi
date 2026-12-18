import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { discoverAndLoadMCPTools } from "@oh-my-pi/pi-coding-agent/mcp/loader";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery";
import { beginSettingsTest, restoreEnvValue, restoreSettingsTestState } from "./helpers/settings-test-state";

test("discovers MCP servers from session-provided extension roots", async () => {
	using dir = TempDir.createSync("omp-mcp-loader-");
	const state = beginSettingsTest();
	clearClaudePluginRootsCache();
	clearFsCache();
	try {
		const home = dir.join("home");
		const project = dir.join("home", "project");
		const extension = dir.join("extension");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		restoreEnvValue("HOME", home);
		restoreEnvValue("CLAUDE_CONFIG_DIR", undefined);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(dir.join("home", ".omp", "agent"));
		await Bun.write(
			dir.join("extension", ".mcp.json"),
			JSON.stringify({ mcpServers: { extensionserver: { command: "extension-mcp" } } }),
		);
		vi.spyOn(MCPManager.prototype, "connectServers").mockImplementation(async configs => ({
			tools: [],
			errors: new Map(),
			connectedServers: Object.keys(configs),
			exaApiKeys: [],
		}));
		const result = await discoverAndLoadMCPTools(project, {
			filterExa: false,
			includeLightpanda: false,
			extensionRoots: { explicit: [extension], mode: "explicit-only", configured: [], configuredLevel: "user" },
		});
		expect(result.connectedServers).toEqual(["extensionserver"]);
	} finally {
		restoreSettingsTestState(state);
		clearFsCache();
		clearClaudePluginRootsCache();
	}
});
