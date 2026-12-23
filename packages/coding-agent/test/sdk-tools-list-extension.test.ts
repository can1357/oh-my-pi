import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { cfgSpeechgenEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	discoverAuthStorage,
	type CustomTool,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const textTool = (name: string) => ({
	name,
	label: name,
	description: `${name} tool.`,
	parameters: type({ "path?": "string" }),
	async execute() {
		return { content: [{ type: "text" as const, text: name }] };
	},
});

/** Adds `demo_x` at load and `late_x` from `session_start` (issue #22394). */
const toolsExtension: ExtensionFactory = pi => {
	pi.registerTool(textTool("demo_x"));
	pi.on("session_start", async () => {
		await Promise.resolve();
		pi.registerTool(textTool("late_x"));
	});
};

const prepared = (factory: ExtensionFactory): PreparedExtension[] => [
	{ path: "<inline-0>", resolvedPath: "<inline-0>", factory, error: null },
];

const sdkCustomTool = (name: string): CustomTool => ({
	name,
	label: name,
	description: `${name} tool.`,
	parameters: type({}),
	async execute() {
		return { content: [{ type: "text" as const, text: name }] };
	},
});

/** Extension tool with stamped MCP origin fields but no manager origin (#22394 BLOCKER2). */
const extensionMcpTool = (name: string, server: string, tool: string) => ({
	name,
	label: name,
	description: `${name} tool.`,
	parameters: type({}),
	mcpServerName: server,
	mcpToolName: tool,
	async execute() {
		return { content: [{ type: "text" as const, text: name }] };
	},
});

/** Registers an `mcp__*` tool carrying origin stamps, from a plain extension. */
const fakeMcpExtension: ExtensionFactory = pi => {
	pi.registerTool(extensionMcpTool("mcp__fake_ping", "fake", "ping"));
};

const MANAGER_MCP_FIXTURE = path.join(import.meta.dir, "fixtures", "instructions-mcp.ts");
const MANAGER_TOOL = "mcp__instr_do_thing";

describe("explicit tools list limits extension/custom tools (#22394)", () => {
	const tempDirs: string[] = [];
	const sessions: AgentSession[] = [];
	let modelRegistry!: ModelRegistry;
	let authDir: string;

	let restoreDirs: () => void;
	let isolatedHome: string;

	beforeAll(async () => {
		authDir = path.join(os.tmpdir(), `pi-tools-list-ext-auth-${Snowflake.next()}`);
		fs.mkdirSync(authDir, { recursive: true });
		modelRegistry = new ModelRegistry(await discoverAuthStorage(authDir));
		// Manager-MCP discovery reads user-level config via the process agent dir and home:
		// point both at an empty home so only the per-test `.mcp.json` fixture is discovered.
		isolatedHome = path.join(os.tmpdir(), `pi-tools-list-ext-home-${Snowflake.next()}`);
		fs.mkdirSync(path.join(isolatedHome, ".omp", "agent"), { recursive: true });
		// Full snapshot: setAgentDir drops the active profile and PI_CODING_AGENT_DIR, so a plain
		// setAgentDir(original) restore would leave getActiveProfile() undefined and wrong env behind.
		restoreDirs = __saveDirsForTests();
		setAgentDir(path.join(isolatedHome, ".omp", "agent"));
		vi.spyOn(os, "homedir").mockReturnValue(isolatedHome);
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		modelRegistry.authStorage.close();
		closeModelCache();
		restoreDirs();
		removeSyncWithRetries(authDir);
		removeSyncWithRetries(isolatedHome);
	});

	/** Active plus bash-mounted names: the tools actually offered to the model. */
	const effectiveNames = (session: AgentSession): string[] => [
		...session.getActiveToolNames(),
		...session.getToolCommandEntries().map(entry => entry.name),
	];

	const open = async (options: Partial<CreateAgentSessionOptions>): Promise<AgentSession> => {
		const tempDir = path.join(os.tmpdir(), `pi-tools-list-ext-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			// Issue #22394 is about subagent sessions carved out of an agent's `tools:` list.
			taskDepth: 1,
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		sessions.push(session);
		await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
		return session;
	};

	it("keeps unnamed extension tools out of an explicit subagent tools list, host tools stay", async () => {
		const session = await open({
			toolNames: ["read"],
			customTools: [sdkCustomTool("demo_sdk")],
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(effectiveNames(session)).not.toContain("demo_x");
		expect(effectiveNames(session)).not.toContain("late_x");
		// Host-supplied custom tools were deliberately handed to this spawn; they stay.
		expect(effectiveNames(session)).toContain("demo_sdk");
		expect(session.getActiveToolNames()).toContain("read");
	});

	it("keeps unnamed settings-gated tools out of an explicit subagent tools list", async () => {
		const tempDir = path.join(os.tmpdir(), `pi-tools-list-ext-tts-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		tempDirs.push(tempDir);
		const settings = Settings.isolated({ "speechgen.enabled": false });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(tempDir),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			taskDepth: 1,
			toolNames: ["read"],
			rules: [],
		});
		sessions.push(session);
		expect(session.getActiveToolNames()).not.toContain("tts");
		// Live-enabling the gated tool must not activate it when unnamed (#22394).
		cfgSpeechgenEnabled.override(settings, true);
		await session.reconcileBuiltinTools();
		expect(session.getActiveToolNames()).not.toContain("tts");
	});

	it("activates a named settings-gated tool on live reconcile", async () => {
		const tempDir = path.join(os.tmpdir(), `pi-tools-list-ext-tts-named-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		tempDirs.push(tempDir);
		const settings = Settings.isolated({ "speechgen.enabled": false });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(tempDir),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			taskDepth: 1,
			toolNames: ["read", "tts"],
			rules: [],
		});
		sessions.push(session);
		expect(session.getActiveToolNames()).not.toContain("tts");
		cfgSpeechgenEnabled.override(settings, true);
		await session.reconcileBuiltinTools();
		expect(session.getActiveToolNames()).toContain("tts");
	});

	it("keeps an explicitly named extension tool reachable", async () => {
		const session = await open({
			toolNames: ["read", "demo_x", "demo_sdk"],
			customTools: [sdkCustomTool("demo_sdk")],
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(effectiveNames(session)).toContain("demo_x");
		expect(effectiveNames(session)).toContain("demo_sdk");
	});

	it("keeps always-include behavior when no tools list is given", async () => {
		const session = await open({
			customTools: [sdkCustomTool("demo_sdk")],
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(effectiveNames(session)).toContain("demo_x");
		expect(effectiveNames(session)).toContain("demo_sdk");
		expect(effectiveNames(session)).toContain("late_x");
	});

	it("does not limit a revived subagent that never had an explicit tools list", async () => {
		const session = await open({
			// Revive shape: `toolNames` replays the persisted enabled set, which carries no spawn-time explicitness.
			toolNames: ["read"],
			limitExtensionToolsToNamed: false,
			customTools: [sdkCustomTool("demo_sdk")],
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(effectiveNames(session)).toContain("demo_x");
		expect(effectiveNames(session)).toContain("late_x");
	});

	it("limits a revived subagent whose spawn had an explicit tools list", async () => {
		const session = await open({
			toolNames: ["read"],
			limitExtensionToolsToNamed: true,
			customTools: [sdkCustomTool("demo_sdk")],
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(effectiveNames(session)).not.toContain("demo_x");
		expect(effectiveNames(session)).not.toContain("late_x");
		expect(effectiveNames(session)).toContain("demo_sdk");
	});

	it("treats an empty tools list as no tools", async () => {
		const session = await open({
			toolNames: [],
			customTools: [sdkCustomTool("demo_sdk")],
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(effectiveNames(session)).not.toContain("demo_x");
		// Host-supplied custom tools stay even under an empty explicit list.
		expect(effectiveNames(session)).toContain("demo_sdk");
		expect(effectiveNames(session)).not.toContain("late_x");
		expect(session.getActiveToolNames()).not.toContain("read");
	});

	it("keeps manager-owned MCP tools active under toolNames:[read]+limit:true", async () => {
		const tempDir = path.join(os.tmpdir(), `pi-tools-list-ext-mgrmcp-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		tempDirs.push(tempDir);
		fs.writeFileSync(
			path.join(tempDir, ".mcp.json"),
			JSON.stringify({
				mcpServers: { instr: { type: "stdio", command: process.execPath, args: [MANAGER_MCP_FIXTURE] } },
			}),
		);
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			enableMCP: true,
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "mcp.startupTimeoutMs": 0, "mcp.shared": false }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			taskDepth: 1,
			toolNames: ["read"],
			limitExtensionToolsToNamed: true,
			rules: [],
		});
		sessions.push(session);
		// Manager-owned (self-discovered via createCustomToolsExtension, origin-stamped):
		// `mcp:` policy governs, not the explicit tools list (#22394 BLOCKER2).
		expect(session.hasMCPManagerTool(MANAGER_TOOL)).toBe(true);
		expect(session.getActiveToolNames()).toContain(MANAGER_TOOL);
		expect(session.getActiveToolNames()).toContain("read");
	}, 20_000);

	it("keeps an extension mcp__* tool without manager origin gated", async () => {
		const session = await open({
			toolNames: ["read"],
			limitExtensionToolsToNamed: true,
			preloadedPreparedExtensions: prepared(fakeMcpExtension),
		});
		// Origin stamps alone do not confer manager ownership: no manager minted this tool.
		expect(session.hasMCPManagerTool("mcp__fake_ping")).toBe(false);
		expect(effectiveNames(session)).not.toContain("mcp__fake_ping");
		expect(session.getActiveToolNames()).toContain("read");
	});
});
