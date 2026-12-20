import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { type CustomTool, createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const READINESS_MCP_FIXTURE = path.join(import.meta.dir, "fixtures", "readiness-mcp.ts");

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

	it("discovers and connects only allowlisted MCP servers from .mcp.json under --no-tools --only-mcp", async () => {
		const projectDir = await TempDir.create("cli-no-tools-mcp-discovery-");
		try {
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
						blocked: {
							type: "stdio",
							command: process.execPath,
							args: [READINESS_MCP_FIXTURE],
							env: { SRV_NAME: "blocked" },
						},
					},
				}),
			);
			const settings = Settings.isolated({
				"autolearn.enabled": true,
				"memory.backend": "mnemopi",
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
				"dev.autoqa": true,
				"mcp.enableProjectConfig": true,
				"mcp.shared": false,
				"mcp.startupTimeoutMs": 0,
				"mcp.allowedServers": ["allowed"],
			});
			const modelRegistry = new ModelRegistry(authStorage, projectDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(projectDir.path());
			const args = parseArgs(["--no-tools", "--only-mcp", "allowed"]);
			const options = await buildSessionOptions(args, [], sessionManager, modelRegistry, settings);
			const { session: discoveredSession, mcpManager } = await createAgentSession({
				...options,
				cwd: projectDir.path(),
				agentDir: projectDir.path(),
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
			});
			try {
				expect(mcpManager?.getConnectedServers()).toEqual(["allowed"]);
				expect(discoveredSession.getEnabledToolNames()).toEqual(["mcp__allowed_marker"]);
				const prompt = discoveredSession.systemPrompt.join("\n");
				for (const absent of ["manage_skill", "long-term memory", "report_issue"]) {
					expect(prompt).not.toContain(absent);
				}
			} finally {
				await discoveredSession.dispose();
			}
		} finally {
			await projectDir.remove();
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
