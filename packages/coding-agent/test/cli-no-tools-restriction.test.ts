import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { buildSessionOptions, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { type CustomTool, createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const READINESS_MCP_FIXTURE = path.join(import.meta.dir, "fixtures", "readiness-mcp.ts");
const STOP_AFTER_SESSION = "stop after inspecting CLI session";

// `--no-tools` must give the model exactly the `--tools` names. It used to clear
// only the built-in list, so auto-learn, memory, Auto-QA, MCP, extension and
// custom tools still reached the model and `-p --no-tools` runs wrote managed
// skills and long-term memories into the real profile.

function fixtureTool(name: string, extra: Partial<CustomTool> = {}): CustomTool {
	return {
		name,
		label: name,
		description: `Fixture tool ${name}.`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: name }] };
		},
		...extra,
	};
}

const extensionTool: ExtensionFactory = pi => {
	pi.registerTool({
		name: "ext_tool",
		label: "ext_tool",
		description: "Extension fixture tool.",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text: "ext_tool" }] }),
	});
};

describe("--no-tools", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	beforeAll(async () => {
		tempDir = await TempDir.create("cli-no-tools-");
		authStorage = createInMemoryAuthStorage();
	});
	afterEach(() => {
		clearOmpExtensionCliRoots();
	});
	afterAll(async () => {
		await session?.dispose();
		authStorage.close();
		await tempDir.remove();
	});

	it("enables only the named built-ins despite auto-learn, memory, Auto-QA, MCP, extension and custom tools", async () => {
		// Auto-learn plus mnemopi is the profile that widened the list with
		// manage_skill, learn, recall, retain, reflect and memory_edit.
		const settings = Settings.isolated({
			"autolearn.enabled": true,
			"memory.backend": "mnemopi",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"dev.autoqa": true,
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const args = parseArgs(["--no-tools", "--tools", "read"]);
		const options = await buildSessionOptions(args, [], sessionManager, modelRegistry, settings);
		({ session } = await createAgentSession({
			...options,
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			skipPythonPreflight: true,
			extensions: [extensionTool],
			customTools: [fixtureTool("sdk_tool")],
			mcpTools: [fixtureTool("mcp__fixture_ping", { mcpServerName: "fixture", mcpToolName: "ping" })],
		}));

		expect(session.getEnabledToolNames()).toEqual(["read"]);
		const prompt = session.systemPrompt.join("\n");
		for (const absent of ["manage_skill", "long-term memory", "report_issue"]) expect(prompt).not.toContain(absent);
	});

	it("rejects explicit extensions, which a --no-tools session would not load", () => {
		expect(() => parseArgs(["--no-tools", "-e", "./ext.ts"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--no-tools", "--hook", "./hook.ts"])).toThrow(CliUsageError);
	});

	it("admits only allowlisted MCP tools when --no-tools is combined with --only-mcp", async () => {
		const settings = Settings.isolated({
			"autolearn.enabled": true,
			"memory.backend": "mnemopi",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"dev.autoqa": true,
			"mcp.allowedServers": ["fixture"],
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const args = parseArgs(["--no-tools", "--only-mcp", "fixture"]);
		const options = await buildSessionOptions(args, [], sessionManager, modelRegistry, settings);
		expect(options.restrictToolNames).toBe(true);
		expect(options.allowRestrictedMcp).toBe(true);
		expect(options.toolNames).toEqual([]);

		const { session: mcpOnlySession } = await createAgentSession({
			...options,
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			skipPythonPreflight: true,
			extensions: [extensionTool],
			customTools: [fixtureTool("sdk_tool")],
			mcpTools: [
				fixtureTool("mcp__fixture_ping", { mcpServerName: "fixture", mcpToolName: "ping" }),
				fixtureTool("mcp__other_secret", { mcpServerName: "other", mcpToolName: "secret" }),
			],
		});
		try {
			expect(mcpOnlySession.getEnabledToolNames()).toEqual(["mcp__fixture_ping"]);
			const prompt = mcpOnlySession.systemPrompt.join("\n");
			for (const absent of ["manage_skill", "long-term memory", "report_issue"]) {
				expect(prompt).not.toContain(absent);
			}
		} finally {
			await mcpOnlySession.dispose();
		}
	});

	it("overrides a conflicting mcp.allowedServers setting through the CLI launch path and keeps the allowlist enforced after startup", async () => {
		const projectDir = await TempDir.create("cli-no-tools-mcp-cli-launch-");
		const blockedSentinel = projectDir.join("blocked-spawned");
		const blockedScript = projectDir.join("blocked-mcp.ts");
		const priorGlobalManager = MCPManager.instance();
		const sentinelGlobalManager = new MCPManager(projectDir.path());
		MCPManager.setInstance(sentinelGlobalManager);
		try {
			await Bun.write(
				blockedScript,
				`import * as fs from "node:fs"; fs.writeFileSync(${JSON.stringify(blockedSentinel)}, "spawned");`,
			);
			const blockedServerConfig = {
				type: "stdio" as const,
				command: process.execPath,
				args: [blockedScript],
			};
			clearFsCache();
			await Bun.write(
				projectDir.join(".mcp.json"),
				JSON.stringify({
					mcpServers: {
						allowed: {
							type: "stdio",
							command: process.execPath,
							args: [READINESS_MCP_FIXTURE],
							env: { SRV_NAME: "allowed" },
						},
						blocked: blockedServerConfig,
					},
				}),
			);

			const argv = [
				"--cwd",
				projectDir.path(),
				"--no-tools",
				"--only-mcp",
				"allowed",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				"--no-context-files",
				"--no-session",
				"-p",
				"hi",
			];
			const parsed = parseArgs(argv);
			const configuredSettings = Settings.isolated({
				"marketplace.autoUpdate": "off",
				"autolearn.enabled": true,
				"memory.backend": "mnemopi",
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
				"dev.autoqa": true,
				"mcp.enableProjectConfig": true,
				"mcp.shared": false,
				"mcp.startupTimeoutMs": 0,
				// Deliberately conflicts with `--only-mcp allowed` to prove `runRootCommand` applies the CLI override.
				"mcp.allowedServers": ["blocked"],
			});

			let observedTools: string[] | undefined;
			let markerResultText: string | undefined;
			await expect(
				runRootCommand(parsed, argv, {
					discoverAuthStorage: async () => authStorage,
					settings: configuredSettings,
					createAgentSession: async (options = {}) => {
						const { session: cliSession, mcpManager } = await createAgentSession({
							...options,
							cwd: projectDir.path(),
							agentDir: projectDir.path(),
							model: getBundledModel("openai", "gpt-4o-mini"),
							contextFiles: [],
							skipPythonPreflight: true,
							extensions: [extensionTool],
							customTools: [fixtureTool("sdk_tool")],
						});
						try {
							expect(mcpManager?.getConnectedServers()).toEqual(["allowed"]);
							observedTools = cliSession.getEnabledToolNames();
							expect(observedTools).toEqual(["mcp__allowed_marker"]);

							// The selected server's tool must actually be callable end-to-end.
							const markerTool = cliSession.getToolByName("mcp__allowed_marker");
							expect(markerTool).toBeDefined();
							const execResult = await markerTool!.execute("call-1", {});
							const firstBlock = execResult.content[0];
							markerResultText = firstBlock && firstBlock.type === "text" ? firstBlock.text : undefined;

							// Restricted roots must never replace another session's process-global MCP manager.
							expect(MCPManager.instance()).toBe(sentinelGlobalManager);

							// Post-startup connects/mounts on the owned manager must stay restricted to the allowlist.
							const lateConnect = await mcpManager!.connectServers({ blocked: blockedServerConfig }, {});
							expect(lateConnect.connectedServers).toEqual([]);
							expect(lateConnect.errors.get("blocked")).toContain("not allowed");
							await expect(mcpManager!.mountServer("blocked", blockedServerConfig)).rejects.toThrow(
								"not allowed",
							);
							expect(await mcpManager!.reconnectServer("blocked")).toBeNull();
							expect(mcpManager!.getConnectedServers()).toEqual(["allowed"]);
							expect(cliSession.getEnabledToolNames()).toEqual(["mcp__allowed_marker"]);

							const prompt = cliSession.systemPrompt.join("\n");
							for (const absent of ["manage_skill", "long-term memory", "report_issue"]) {
								expect(prompt).not.toContain(absent);
							}
						} finally {
							await cliSession.dispose();
						}
						throw new Error(STOP_AFTER_SESSION);
					},
				}),
			).rejects.toThrow(STOP_AFTER_SESSION);

			expect(observedTools).toEqual(["mcp__allowed_marker"]);
			expect(markerResultText).toContain("allowed");
			expect(fs.existsSync(blockedSentinel)).toBe(false);
		} finally {
			MCPManager.setInstance(priorGlobalManager instanceof MCPManager ? priorGlobalManager : undefined);
			await projectDir.remove();
		}
	});

	it("keeps explicit mcpTools separate from discovery and unscoped manager reuse", async () => {
		const projectDir = await TempDir.create("cli-no-tools-explicit-mcp-tools-");
		const ambientSentinel = projectDir.join("ambient-spawned");
		const ambientScript = projectDir.join("ambient-mcp.ts");
		const injectedManager = new MCPManager(projectDir.path());
		try {
			await Bun.write(
				ambientScript,
				`import * as fs from "node:fs"; fs.writeFileSync(${JSON.stringify(ambientSentinel)}, "spawned");`,
			);
			clearFsCache();
			await Bun.write(
				projectDir.join(".mcp.json"),
				JSON.stringify({
					mcpServers: {
						ambient: {
							type: "stdio",
							command: process.execPath,
							args: [ambientScript],
						},
					},
				}),
			);
			const settings = Settings.isolated({
				"mcp.enableProjectConfig": true,
				"mcp.shared": false,
				"mcp.startupTimeoutMs": 0,
			});
			const modelRegistry = new ModelRegistry(authStorage, projectDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(projectDir.path());
			const { session: toolsOnlySession, mcpManager } = await createAgentSession({
				cwd: projectDir.path(),
				agentDir: projectDir.path(),
				authStorage,
				modelRegistry,
				sessionManager,
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				toolNames: [],
				restrictToolNames: true,
				allowRestrictedMcp: true,
				mcpManager: injectedManager,
				mcpTools: [fixtureTool("mcp__explicit_ping", { mcpServerName: "explicit", mcpToolName: "ping" })],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				skipPythonPreflight: true,
			});
			try {
				expect(mcpManager).toBeUndefined();
				expect(toolsOnlySession.getEnabledToolNames()).toEqual(["mcp__explicit_ping"]);
				expect(fs.existsSync(ambientSentinel)).toBe(false);
			} finally {
				await toolsOnlySession.dispose();
			}
		} finally {
			await projectDir.remove();
		}
	});

	it("applies effective mcpServers intersection to sdk mcpTools, including empty mcpServers and disjoint scopes", async () => {
		const settings = Settings.isolated({
			"mcp.allowedServers": ["fixture", "other"],
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const baseOptions = {
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: [] as string[],
			restrictToolNames: true,
			allowRestrictedMcp: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			skipPythonPreflight: true,
			mcpTools: [
				fixtureTool("mcp__fixture_ping", { mcpServerName: "fixture", mcpToolName: "ping" }),
				fixtureTool("mcp__other_secret", { mcpServerName: "other", mcpToolName: "secret" }),
			],
		};

		// Narrowing via `mcpServers` excludes settings-allowed servers outside `mcpServers`.
		const { session: narrowed } = await createAgentSession({
			...baseOptions,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			mcpServers: ["fixture"],
		});
		try {
			expect(narrowed.getEnabledToolNames()).toEqual(["mcp__fixture_ping"]);
		} finally {
			await narrowed.dispose();
		}

		// Explicit `mcpServers: []` allows none, even when `mcp.allowedServers` and `mcpTools` are set.
		const { session: emptyServers } = await createAgentSession({
			...baseOptions,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			mcpServers: [],
		});
		try {
			expect(emptyServers.getEnabledToolNames()).toEqual([]);
		} finally {
			await emptyServers.dispose();
		}

		// Disjoint `mcpServers` and `mcp.allowedServers` fail closed with zero tools.
		const { session: disjoint } = await createAgentSession({
			...baseOptions,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			mcpServers: ["third"],
		});
		try {
			expect(disjoint.getEnabledToolNames()).toEqual([]);
		} finally {
			await disjoint.dispose();
		}
	});

	it("combines --no-tools --tools <builtin> --only-mcp <server> without widening beyond those two", async () => {
		const settings = Settings.isolated({
			"autolearn.enabled": true,
			"mcp.allowedServers": ["fixture"],
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const args = parseArgs(["--no-tools", "--tools", "read", "--only-mcp", "fixture"]);
		const options = await buildSessionOptions(args, [], sessionManager, modelRegistry, settings);

		const { session: comboSession } = await createAgentSession({
			...options,
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			skipPythonPreflight: true,
			extensions: [extensionTool],
			customTools: [fixtureTool("sdk_tool")],
			mcpTools: [
				fixtureTool("mcp__fixture_ping", { mcpServerName: "fixture", mcpToolName: "ping" }),
				fixtureTool("mcp__other_secret", { mcpServerName: "other", mcpToolName: "secret" }),
			],
		});
		try {
			expect(comboSession.getEnabledToolNames().sort()).toEqual(["mcp__fixture_ping", "read"]);
		} finally {
			await comboSession.dispose();
		}
	});

	it("fails closed when allowRestrictedMcp is set without any MCP allowlist", async () => {
		const settings = Settings.isolated();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const { session: closedSession, mcpManager } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: [],
			restrictToolNames: true,
			allowRestrictedMcp: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			skipPythonPreflight: true,
		});
		try {
			expect(mcpManager).toBeUndefined();
			expect(closedSession.getEnabledToolNames()).toEqual([]);
		} finally {
			await closedSession.dispose();
		}
	});
});
