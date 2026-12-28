import { expect, mock, test } from "bun:test";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { MCPToolRefreshOptions } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { applyMcpToggleRuntime } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/mcp-runtime";

function stubCustomTool(name: string): CustomTool {
	return {
		name,
		label: name,
		description: name,
		parameters: { type: "object" },
		async execute() {
			return { content: [{ type: "text", text: "" }] };
		},
	};
}

test.each([false, true])("toggles a live server and refreshes session tools (enabled: %s)", async enabled => {
	const tools = [stubCustomTool(enabled ? "github_search" : "other_tool")];
	const configs = { github: { command: "github-mcp-server" } };
	const discovery = { enableProjectConfig: false, filterExa: true, filterBrowser: true };
	const loadConfigs = mock(async (_cwd: string, _options: unknown) => ({ configs, sources: {}, exaApiKeys: [] }));
	const connectServers = mock(async (_configs: unknown) => ({ errors: new Map() }));
	const disconnectServer = mock(async (_name: string) => {});
	const userServers = [{ name: "github", signal: new AbortController().signal }];
	const refreshMCPTools = mock((_tools: CustomTool[], _options?: MCPToolRefreshOptions) => {});
	await applyMcpToggleRuntime({
		name: "github",
		enabled,
		cwd: "/tmp/project",
		discovery,
		loadConfigs,
		manager: {
			getConnectionStatus: () => (enabled ? "disconnected" : "connected"),
			getConnectionAttempts: () => userServers,
			getTools: () => tools,
			connectServers,
			disconnectServer,
		},
		session: { refreshMCPTools },
	});
	expect(disconnectServer.mock.calls).toEqual(enabled ? [] : [["github"]]);
	expect(connectServers.mock.calls.map(([servers]) => servers)).toEqual(enabled ? [configs] : []);
	expect(loadConfigs.mock.calls).toEqual(enabled ? [["/tmp/project", discovery]] : []);
	expect(refreshMCPTools.mock.calls).toEqual([enabled ? [tools, { userServers }] : [tools]]);
});

test("does not connect a requested server excluded by discovery", async () => {
	const connectServers = mock(async (_configs: unknown) => ({ errors: new Map() }));
	await applyMcpToggleRuntime({
		name: "project-only",
		enabled: true,
		cwd: "/tmp/project",
		loadConfigs: async () => ({ configs: {}, sources: {}, exaApiKeys: [] }),
		manager: {
			getConnectionStatus: () => "disconnected",
			getConnectionAttempts: () => [],
			getTools: () => [],
			disconnectServer: async () => {
				throw new Error("enable must not disconnect");
			},
			connectServers,
		},
	});
	expect(connectServers).not.toHaveBeenCalled();
});
