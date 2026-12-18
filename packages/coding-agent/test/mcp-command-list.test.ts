import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { printRows } from "@oh-my-pi/pi-coding-agent/ui/print-rows";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { useMcpTestEnv, userConfigPath, writeMcpConfig } from "./helpers/halve-mcp-command";
import { createInteractiveModeContext, createMcpManagerStub } from "./helpers/interactive-mode-context";

describe("/mcp list", () => {
	const env = useMcpTestEnv();

	test("shows live status for force-enabled servers unless the user denylist wins", async () => {
		await writeMcpConfig(getMCPConfigPath("project", env.projectDir), {
			mcpServers: {
				github: { type: "http", url: "https://example.test/mcp", enabled: false },
				waiting: { type: "stdio", command: "waiting-mcp", enabled: false },
				denied: { type: "stdio", command: "denied-mcp" },
				off: { type: "stdio", command: "off-mcp", enabled: false },
			},
		});
		await writeMcpConfig(userConfigPath(env.projectDir), {
			enabledServers: ["github", "waiting", "denied"],
			disabledServers: ["denied"],
		});
		const mcpManager = createMcpManagerStub({
			getConnectionStatus: name =>
				name === "github" ? "connected" : name === "waiting" ? "connecting" : "disconnected",
			getServerRuntime: () => undefined,
		});
		let report = "";
		const ctx = createInteractiveModeContext({
			mcpManager,
			showCommandReport: ({ body }) => {
				report = stripVTControlCharacters(printRows(body, 200).join("\n"));
			},
		});

		await new MCPCommandController(ctx).handle("/mcp list");

		expect(report).toMatch(/github . connected \[http\]/u);
		expect(report).toMatch(/waiting . connecting \[stdio\]/u);
		expect(report).toMatch(/denied . inactive \[stdio\]/u);
		expect(report).toMatch(/\boff . inactive \[stdio\]/u);
	});
});
