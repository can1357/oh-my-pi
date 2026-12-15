import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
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

const sdkCustomTool = (name: string): CustomTool =>
	({
		name,
		label: name,
		description: `${name} tool.`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text" as const, text: name }] };
		},
	}) as CustomTool;

describe("explicit tools list limits extension/custom tools (#22394)", () => {
	const tempDirs: string[] = [];
	const sessions: AgentSession[] = [];
	let modelRegistry!: ModelRegistry;
	let authDir: string;

	beforeAll(async () => {
		authDir = path.join(os.tmpdir(), `pi-tools-list-ext-auth-${Snowflake.next()}`);
		fs.mkdirSync(authDir, { recursive: true });
		modelRegistry = new ModelRegistry(await discoverAuthStorage(authDir));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		modelRegistry.authStorage.close();
		removeSyncWithRetries(authDir);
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
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "speechgen.enabled": true }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			taskDepth: 1,
			toolNames: ["read"],
			rules: [],
		});
		sessions.push(session);
		// A settings reconcile must not re-activate the unnamed gated tool.
		await session.reconcileBuiltinTools();
		expect(session.getActiveToolNames()).not.toContain("tts");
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
});
