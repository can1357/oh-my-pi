import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionAgentIdentity,
	PreparedExtension,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	discoverAuthStorage,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { mockDiscovery, testAgent } from "./helpers/Ucodingagen10";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const textTool = (name: string, text = name) => ({
	name,
	label: name,
	description: `${name} tool.`,
	parameters: type({ "path?": "string" }),
	async execute() {
		return { content: [{ type: "text" as const, text }] };
	},
});

/** Overrides `read` and adds `probe_x` at load; registers `late_x` from `session_start`. */
const toolsExtension: ExtensionFactory = pi => {
	pi.registerTool(textTool("read", "extension read"));
	pi.registerTool(textTool("probe_x"));
	pi.on("session_start", async () => {
		await Promise.resolve();
		pi.registerTool(textTool("late_x"));
	});
};

const prepared = (factory: ExtensionFactory): PreparedExtension[] => [
	{ path: "<inline-0>", resolvedPath: "<inline-0>", factory, error: null },
];

describe("restricted sessions and extension tools (#20291)", () => {
	const tempDirs: string[] = [];
	const sessions: AgentSession[] = [];
	let modelRegistry!: ModelRegistry;
	let authDir: string;

	beforeAll(async () => {
		authDir = path.join(os.tmpdir(), `pi-restricted-ext-tools-auth-${Snowflake.next()}`);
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

	const open = async (options: Partial<CreateAgentSessionOptions>): Promise<AgentSession> => {
		const tempDir = path.join(os.tmpdir(), `pi-restricted-ext-tools-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		fs.writeFileSync(path.join(tempDir, "fixture.txt"), "native fixture\n");
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		sessions.push(session);
		await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
		return session;
	};

	const readOutput = async (session: AgentSession) => {
		const result = await session.getToolByName("read")!.execute("call-read", { path: "fixture.txt" });
		const [first] = result.content;
		return first?.type === "text" ? first.text : undefined;
	};

	it("advertises disabled built-ins only when a child inherits their extension replacements", async () => {
		mockDiscovery([{ ...testAgent("lookout"), tools: ["read", "grep", "glob"] }]);
		const session = await open({
			toolNames: ["task"],
			settings: Settings.isolated({ "grep.enabled": false, "glob.enabled": false }),
			extensions: [pi => pi.registerTool({ ...textTool("grep"), defaultInactive: true })],
			topLevelExtensions: [pi => pi.registerTool(textTool("glob"))],
		});
		expect(session.getEnabledToolNames()).not.toContain("grep");
		expect(session.getEnabledToolNames()).toContain("glob");
		expect(session.getToolByName("task")?.description).toContain("(tools: read, grep)");
	});

	it("keeps extension tools out of restricted sessions by default", async () => {
		const session = await open({
			toolNames: ["read", "probe_x", "late_x"],
			restrictToolNames: true,
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(session.getAllToolNames()).toEqual(["read"]);
		expect(await readOutput(session)).toContain("native fixture");
	});

	it("admits extension tools and overrides when a restricted host opts in, activating only named tools", async () => {
		const session = await open({
			toolNames: ["read", "late_x"],
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(session.getAllToolNames()).toEqual(expect.arrayContaining(["read", "probe_x", "late_x"]));
		// `probe_x` is admitted but not named, so the restricted roster keeps it inactive.
		expect(session.getActiveToolNames().sort()).toEqual(["late_x", "read"]);
		expect(await readOutput(session)).toBe("extension read");
	});

	it("leaves an unnamed late registration inactive in an opted-in restricted session", async () => {
		const session = await open({
			toolNames: ["read"],
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			preloadedPreparedExtensions: prepared(toolsExtension),
		});
		expect(session.getAllToolNames()).toContain("late_x");
		expect(session.getActiveToolNames()).toEqual(["read"]);
	});

	it("lets an opted-in extension enable an admitted unnamed tool from session_start", async () => {
		const enableProbe: ExtensionFactory = pi => {
			pi.on("session_start", async () => {
				await pi.setActiveTools([...pi.getActiveTools(), "probe_x"]);
			});
		};
		const session = await open({
			toolNames: ["read"],
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			preloadedPreparedExtensions: [
				...prepared(toolsExtension),
				{ path: "<inline-1>", resolvedPath: "<inline-1>", factory: enableProbe, error: null },
			],
		});
		expect(session.getActiveToolNames().sort()).toEqual(["probe_x", "read"]);
	});

	it("lets session_start read and shape the active tools through pi in a subagent", async () => {
		const seen: string[][] = [];
		const hideInSubagents: ExtensionFactory = pi => {
			pi.on("session_start", async (_event, ctx) => {
				seen.push(pi.getActiveTools());
				if (ctx.agent.kind === "sub") await pi.setActiveTools(pi.getActiveTools().filter(name => name !== "grep"));
			});
		};
		const id = `0-Probe${Snowflake.next()}`;
		const child = await open({
			toolNames: ["read", "grep"],
			restrictToolNames: true,
			preloadedPreparedExtensions: prepared(hideInSubagents),
			taskDepth: 1,
			agentId: id,
			parentTaskPrefix: id,
			parentAgentId: "Main",
		});
		expect(seen.map(names => [...names].sort())).toEqual([["grep", "read"]]);
		expect(child.getActiveToolNames()).toEqual(["read"]);
	});

	it("populates ctx.agent in tool_call handlers for main, task subagent, and /tan clone sessions", async () => {
		const identities: ExtensionAgentIdentity[] = [];
		const recordAgent: ExtensionFactory = pi => {
			pi.on("tool_call", (_event, ctx) => {
				identities.push(ctx.agent);
			});
		};
		const base = {
			toolNames: ["read"],
			restrictToolNames: true,
			preloadedPreparedExtensions: prepared(recordAgent),
		};
		const taskId = `0-Reviewer${Snowflake.next()}`;
		const tanId = `Tan${Snowflake.next()}`;
		const main = await open(base);
		const sub = await open({
			...base,
			taskDepth: 1,
			agentId: taskId,
			agentName: "reviewer",
			parentTaskPrefix: taskId,
			parentAgentId: "Main",
		});
		const tan = await open({ ...base, agentId: tanId, parentTaskPrefix: tanId, parentAgentId: "Main" });
		for (const session of [main, sub, tan]) await readOutput(session);

		expect(identities).toEqual([
			expect.objectContaining({ kind: "main", depth: 0 }),
			{ kind: "sub", id: taskId, name: "reviewer", depth: 1, parentId: "Main" },
			{ kind: "sub", id: tanId, name: "sub", depth: 0, parentId: "Main" },
		]);
	});
});
