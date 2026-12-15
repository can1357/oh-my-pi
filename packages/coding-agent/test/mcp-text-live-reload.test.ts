import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import {
	getAgentDir,
	getMCPConfigPath,
	getProjectDir,
	removeSyncWithRetries,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const mcpFixture = path.join(import.meta.dir, "fixtures", "readiness-mcp.ts");

function server(label: string, enabled = true) {
	return { type: "stdio", command: process.execPath, args: [mcpFixture], env: { SRV_NAME: label }, enabled };
}

/** RPC (and print) mode dispatch `/mcp` through the text handlers against a session that owns its MCP manager. */
describe("text-mode /mcp applies config changes to the live session", () => {
	const tempDirs: string[] = [];
	const originalProjectDir = getProjectDir();
	const originalAgentDir = getAgentDir();
	let daemon: IsolatedDaemon | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await daemon?.dispose();
		} finally {
			daemon = undefined;
			setProjectDir(originalProjectDir);
			setAgentDir(originalAgentDir);
			AgentStorage.close();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	}, 15_000);

	it("/mcp enable, /mcp disable, and /mcp reload connect and drop servers without a restart", async () => {
		const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-text-reload-")));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		// A test-local home keeps the machine's own MCP configs out of discovery.
		const home = path.join(tempDir, "home");
		fs.mkdirSync(home);
		spyOn(os, "homedir").mockReturnValue(home);
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		setAgentDir(agentDir);
		daemon = await IsolatedDaemon.create();
		const projectConfig = getMCPConfigPath("project", cwd);
		await Bun.write(
			projectConfig,
			JSON.stringify({ mcpServers: { alpha: server("alpha"), beta: server("beta", false) } }),
		);
		setProjectDir(cwd);

		const authStorage = createInMemoryAuthStorage();
		const settings = await Settings.loadIsolated({ cwd, agentDir });
		const sessionManager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, agentDir));
		let session: AgentSession | undefined;
		let mcpManager: MCPManager | undefined;
		try {
			({ session, mcpManager } = await createAgentSession({
				cwd,
				agentDir,
				sessionManager,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml")),
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				toolNames: ["read"],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
			}));
			const live = session;
			const manager = mcpManager!;
			const mounted = (label: string) => live.getAllToolNames().some(name => name.endsWith(`${label}_marker`));
			const run = async (command: string) => {
				const output: string[] = [];
				const result = await executeAcpBuiltinSlashCommand(command, {
					session: live,
					sessionManager,
					settings,
					cwd,
					output: text => {
						output.push(text);
					},
					refreshCommands: () => {},
					reloadPlugins: async () => {},
					mcpManager: manager,
				});
				expect(result).toEqual({ consumed: true });
				// Servers may still be connecting when the command returns; wait for those connects themselves.
				expect((await manager.waitForStartup(0)).failed).toEqual([]);
				return output.join("\n");
			};

			expect((await manager.waitForStartup(0)).failed).toEqual([]);
			expect(mounted("alpha")).toBe(true);
			expect(mounted("beta")).toBe(false);

			await run("/mcp enable beta");
			expect(mounted("beta")).toBe(true);

			await run("/mcp disable alpha");
			expect(mounted("alpha")).toBe(false);
			expect(mounted("beta")).toBe(true);

			// An edit made outside omp takes effect on `/mcp reload`.
			await Bun.write(projectConfig, JSON.stringify({ mcpServers: { alpha: server("alpha") } }));
			expect(await run("/mcp reload")).toContain("Reloaded MCP servers");
			expect(mounted("alpha")).toBe(true);
			expect(mounted("beta")).toBe(false);
		} finally {
			await session?.dispose();
			authStorage.close();
		}
	}, 60_000);
});
