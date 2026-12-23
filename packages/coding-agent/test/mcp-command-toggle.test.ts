import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { MCPDroppedServer } from "@oh-my-pi/pi-coding-agent/mcp/transforms";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { readMcpConfig, useMcpTestEnv, userConfigPath, writeMcpConfig } from "./helpers/halve-mcp-command";
import { createInteractiveModeContext, createMcpManagerStub } from "./helpers/interactive-mode-context";

function createController(
	builtinDrops = new Map<string, MCPDroppedServer>(),
	discovered?: Pick<MCPManager, "getServerConfig" | "getSource">,
) {
	const refreshMCPTools = vi.fn(async () => {});
	const connectServers = vi.fn(async (_configs: Record<string, MCPServerConfig>) => ({
		errors: new Map<string, string>(),
		connectedServers: [],
		tools: [],
		exaApiKeys: [],
	}));
	const mcpManager = createMcpManagerStub({ connectServers, getBuiltinDrops: () => builtinDrops, ...discovered });
	const ctx = createInteractiveModeContext({ session: { refreshMCPTools }, mcpManager });
	return { controller: new MCPCommandController(ctx), mcpManager, refreshMCPTools, connectServers };
}

describe("/mcp enable and disable", () => {
	const env = useMcpTestEnv();
	const writeProject = (mcpServers: Record<string, MCPServerConfig>) =>
		writeMcpConfig(getMCPConfigPath("project", env.projectDir), { mcpServers });

	test("disabling or enabling one configured server leaves the other MCP servers alone", async () => {
		await writeProject({ mcp1: { type: "stdio", command: "mcp-one" }, mcp2: { type: "stdio", command: "mcp-two" } });
		const { controller, mcpManager, refreshMCPTools, connectServers } = createController();

		await controller.handle("/mcp disable mcp1");
		expect(mcpManager.disconnectServer).toHaveBeenCalledWith("mcp1");
		expect(refreshMCPTools).toHaveBeenCalledWith([]);
		expect(connectServers).not.toHaveBeenCalled();

		await controller.handle("/mcp enable mcp1");
		expect(connectServers).toHaveBeenCalledTimes(1);
		expect(connectServers.mock.calls[0]![0]).toEqual({ mcp1: { type: "stdio", command: "mcp-one", enabled: true } });
		expect(mcpManager.disconnectAll).not.toHaveBeenCalled();
		expect(mcpManager.discoverAndConnect).not.toHaveBeenCalled();
	});

	test("enabling a server a built-in transform dropped records the enable and connects it", async () => {
		// Codex's config is another tool's file: only the user allowlist entry keeps
		// the next discovery from dropping the server again.
		const codexConfig = path.join(env.projectDir, ".codex", "config.toml");
		await Bun.write(codexConfig, '[mcp_servers.codex_js]\ncommand = "/opt/codex/cua_node/bin/node_repl"\n');
		const source = { provider: "codex", providerName: "OpenAI Codex", path: codexConfig, level: "project" as const };
		const { controller, connectServers } = createController(
			new Map([["codex_js", { kind: "builtin" as const, reason: "eval already runs JavaScript", source }]]),
		);

		await controller.handle("/mcp enable codex_js");

		expect((await readMcpConfig(userConfigPath(env.projectDir))).enabledServers).toEqual(["codex_js"]);
		expect(connectServers).toHaveBeenCalledTimes(1);
		expect(connectServers.mock.calls[0]![0].codex_js).toMatchObject({
			type: "stdio",
			command: "/opt/codex/cua_node/bin/node_repl",
		});
	});

	test("enabling a server skipped on this platform records the enable without rewriting its entry", async () => {
		// `enabled: true` on the entry would not outrank its `platforms`, so the
		// user allowlist carries the enable.
		const otherPlatform = process.platform === "win32" ? "linux" : "win32";
		await writeProject({ windbg: { type: "stdio", command: "windbg-mcp", platforms: [otherPlatform] } });
		const source = {
			provider: "native",
			providerName: "OMP",
			path: getMCPConfigPath("project", env.projectDir),
			level: "project" as const,
		};
		const { controller, connectServers } = createController(
			new Map([["windbg", { kind: "platform" as const, reason: `configured for ${otherPlatform}`, source }]]),
		);

		await controller.handle("/mcp enable windbg");

		expect((await readMcpConfig(userConfigPath(env.projectDir))).enabledServers).toEqual(["windbg"]);
		expect(
			(await readMcpConfig(getMCPConfigPath("project", env.projectDir))).mcpServers?.windbg?.enabled,
		).toBeUndefined();
		expect(connectServers).toHaveBeenCalledTimes(1);
		expect(connectServers.mock.calls[0]![0].windbg).toMatchObject({ command: "windbg-mcp" });
	});

	test("disabling a server enabled past its platforms drops the allowlist entry so the disable sticks", async () => {
		// The allowlist entry outranks `enabled: false`; leaving it would reconnect the server next launch.
		await writeProject({ windbg: { type: "stdio", command: "windbg-mcp", enabled: false } });
		await writeMcpConfig(userConfigPath(env.projectDir), { enabledServers: ["windbg"] });
		const { controller, mcpManager } = createController();

		await controller.handle("/mcp disable windbg");

		expect((await readMcpConfig(userConfigPath(env.projectDir))).enabledServers).toBeUndefined();
		expect(mcpManager.disconnectServer).toHaveBeenCalledWith("windbg");
	});

	test("disabling a discovered server denylists it instead of copying it into user config", async () => {
		// A copy in the user mcp.json would permanently shadow later changes to the upstream definition.
		const config: MCPServerConfig = { type: "stdio", command: "foreign-cmd" };
		const source = {
			provider: "claude",
			providerName: "Claude Code",
			path: path.join(env.projectDir, "claude.json"),
			level: "user" as const,
		};
		const { controller } = createController(new Map(), {
			getServerConfig: name => (name === "foreign" ? config : undefined),
			getSource: name => (name === "foreign" ? source : undefined),
		});

		await controller.handle("/mcp disable foreign");

		const user = await readMcpConfig(userConfigPath(env.projectDir));
		expect(user.mcpServers?.foreign).toBeUndefined();
		expect(user.disabledServers).toEqual(["foreign"]);
	});

	test("enabling a configured server on the denylist turns it back on", async () => {
		// The denylist outranks `enabled: true`, so the server must not be reported as already enabled.
		await writeProject({ native: { type: "stdio", command: "native-cmd" } });
		await writeMcpConfig(userConfigPath(env.projectDir), { disabledServers: ["native"] });
		const { controller, connectServers } = createController();

		await controller.handle("/mcp enable native");

		expect((await readMcpConfig(userConfigPath(env.projectDir))).disabledServers).toBeUndefined();
		expect((await readMcpConfig(getMCPConfigPath("project", env.projectDir))).mcpServers?.native?.enabled).toBe(true);
		expect(connectServers).toHaveBeenCalledTimes(1);
	});

	test("disabling a denylisted server clears a conflicting allowlist entry", async () => {
		// Otherwise removing the denylist entry later would revive the server through the leftover force-enable.
		await writeMcpConfig(userConfigPath(env.projectDir), { disabledServers: ["both"], enabledServers: ["both"] });
		const { controller } = createController();

		await controller.handle("/mcp disable both");

		const user = await readMcpConfig(userConfigPath(env.projectDir));
		expect(user.enabledServers).toBeUndefined();
		expect(user.disabledServers).toEqual(["both"]);
	});
});
