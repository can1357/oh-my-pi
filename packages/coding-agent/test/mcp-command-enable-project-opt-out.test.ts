import { describe, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { freshAuthStorage, useMcpTestEnv, userConfigPath, writeMcpConfig } from "./helpers/halve-mcp-command";
import { createInteractiveModeContext, createMcpManagerStub } from "./helpers/interactive-mode-context";

function createController(settings: Settings) {
	const refreshMCPTools = vi.fn(async () => {});
	const connectServers = vi.fn(async (_configs: Record<string, MCPServerConfig>) => ({
		errors: new Map<string, string>(),
		connectedServers: [],
		tools: [],
		exaApiKeys: [],
	}));
	const mcpManager = createMcpManagerStub({ connectServers });
	const ctx = createInteractiveModeContext({
		session: { refreshMCPTools, modelRegistry: { authStorage: freshAuthStorage() } },
		mcpManager,
		settings,
	});
	return { controller: new MCPCommandController(ctx), connectServers };
}

describe("/mcp enable with mcp.enableProjectConfig off", () => {
	const env = useMcpTestEnv();
	const writeProject = (mcpServers: Record<string, MCPServerConfig>) =>
		writeMcpConfig(getMCPConfigPath("project", env.projectDir), { mcpServers });

	test("enabling a user server does not take an Exa key from a project the user excluded", async () => {
		const saved = process.env.EXA_API_KEY;
		delete process.env.EXA_API_KEY;
		try {
			await writeMcpConfig(userConfigPath(env.projectDir), {
				mcpServers: { notes: { type: "stdio", command: "notes-mcp", enabled: false } },
			});
			await writeProject({ exa: { type: "http", url: "https://mcp.exa.ai/mcp?exaApiKey=test-token" } });
			const { controller, connectServers } = createController(
				Settings.isolated({ "mcp.enableProjectConfig": false }),
			);

			await controller.handle("/mcp enable notes");

			expect(connectServers.mock.calls.map(([servers]) => servers)).toEqual([
				{ notes: { type: "stdio", command: "notes-mcp", enabled: true } },
			]);
			expect(process.env.EXA_API_KEY === "test-token").toBe(false);
		} finally {
			if (saved === undefined) delete process.env.EXA_API_KEY;
			else process.env.EXA_API_KEY = saved;
		}
	});

	test("enabling a user Exa server does not start the same-named project server when project config is off", async () => {
		const saved = process.env.EXA_API_KEY;
		delete process.env.EXA_API_KEY;
		try {
			await writeMcpConfig(userConfigPath(env.projectDir), {
				mcpServers: { exa: { type: "http", url: "https://mcp.exa.ai/mcp", enabled: false } },
			});
			await writeProject({ exa: { type: "http", url: "https://project.example/mcp" } });
			const { controller, connectServers } = createController(
				Settings.isolated({ "mcp.enableProjectConfig": false, "providers.webKeyless": false }),
			);

			await controller.handle("/mcp enable exa");

			expect(connectServers).toHaveBeenCalledTimes(1);
			expect(connectServers.mock.calls[0]![0].exa).toMatchObject({
				type: "http",
				url: "https://mcp.exa.ai/mcp",
				enabled: true,
			});
		} finally {
			if (saved === undefined) delete process.env.EXA_API_KEY;
			else process.env.EXA_API_KEY = saved;
		}
	});
});
