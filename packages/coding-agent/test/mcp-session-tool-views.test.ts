import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { MCPManager, type MCPToolGrant } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	createMCPProxyTools,
	followMCPTools,
	type MCPToolFollowerSession,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries } from "@oh-my-pi/pi-utils";
import { LATE_LOADER_TOOL, LIST_DELAY_ENV, LOADED_TOOL, LOADER_TOOL } from "./fixtures/lazy-loader-mcp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-loader-mcp.ts");
const TOOLS_LIST_CHANGED = "notifications/tools/list_changed";
const ctx = {} as CustomToolContext;

/**
 * The lazy-loader fixture as server `name`. The variable naming it keeps two servers of one manager
 * apart: equal configurations share one server process, so a load on one would load on both.
 */
function fixtureServer(name: string, env: Record<string, string> = {}): MCPStdioServerConfig {
	return {
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
		env: { ...env, OMP_TEST_MCP_SERVER: name },
	};
}

function mcpToolNames(tools: readonly { mcpToolName?: string }[]): string[] {
	return tools.map(tool => tool.mcpToolName ?? "");
}

/** Each tool as `server:tool`, so same-named tools of two servers stay apart. */
function serverToolNames(tools: readonly { mcpServerName?: string; mcpToolName?: string }[]): string[] {
	return tools.map(tool => `${tool.mcpServerName ?? ""}:${tool.mcpToolName ?? ""}`);
}

function findTool(tools: readonly CustomTool[], mcpToolName: string, server = "alpha"): CustomTool {
	const tool = tools.find(candidate => candidate.mcpServerName === server && candidate.mcpToolName === mcpToolName);
	if (!tool?.execute) throw new Error(`expected ${server}:${mcpToolName}`);
	return tool;
}

/** Call `mcpToolName` as the session whose view is `scope` would. */
async function callAs(
	manager: MCPManager,
	scope: string,
	mcpToolName: string,
	toolCallId: string,
	server = "alpha",
): Promise<void> {
	await findTool(createMCPProxyTools(manager, scope), mcpToolName, server).execute!(toolCallId, {}, undefined, ctx);
}

/** Run every release, newest first; one that fails does not skip the others. */
async function releaseAll(releases: Array<() => unknown>): Promise<void> {
	const failures: unknown[] = [];
	for (const release of releases.splice(0).reverse()) {
		try {
			await release();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw new AggregateError(failures, "a test release failed");
}

/** A child session as its follower sees it; `dispose` runs what the follower bound to it, as a disposed session does. */
function followerSession(): MCPToolFollowerSession & { dispose(): void } {
	const disposers: Array<() => void> = [];
	return {
		refreshMCPTools: async () => {},
		addDisposer: dispose => {
			disposers.push(dispose);
		},
		dispose: () => {
			for (const dispose of disposers.splice(0)) dispose();
		},
	};
}

describe("per-session MCP tool views", () => {
	const releases: Array<() => unknown> = [];
	let manager: MCPManager;
	let ownerSnapshots: string[][];

	async function connect(env: Record<string, string> = {}, servers: readonly string[] = ["alpha"]): Promise<void> {
		const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-scope-"));
		releases.push(() => removeSyncWithRetries(workDir));
		const created = new MCPManager(workDir);
		manager = created;
		releases.push(() => created.disconnectAll());
		ownerSnapshots = [];
		manager.setOnToolsChanged(tools => {
			ownerSnapshots.push(mcpToolNames(tools));
		});
		// No startup deadline: the slow-list case must not fall back to cached tools.
		await manager.connectServers(
			Object.fromEntries(servers.map(name => [name, fixtureServer(name, env)])),
			{},
			undefined,
			0,
		);
	}

	function viewOf(scope?: string): string[] {
		return serverToolNames(manager.getTools(scope));
	}

	afterEach(() => releaseAll(releases), 30_000);

	it("shows tools a session's call loads to that session alone until another session calls the server", async () => {
		await connect();
		manager.openToolScope("loader");
		manager.openToolScope("sibling");

		await callAs(manager, "loader", LOADER_TOOL, "a-load");

		// The call returns only after its refresh landed, with the tool in its own view.
		expect(mcpToolNames(manager.getTools("loader"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools("sibling"))).not.toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools())).not.toContain(LOADED_TOOL);
		expect(ownerSnapshots.some(names => names.includes(LOADED_TOOL))).toBe(false);

		// The sibling's own call reaches the server; nothing changes there, yet it now sees the tool.
		await callAs(manager, "sibling", LOADER_TOOL, "b-load");
		expect(mcpToolNames(manager.getTools("sibling"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools())).not.toContain(LOADED_TOOL);

		// The owner's call does the same for the owner.
		await findTool(manager.getTools(), LOADER_TOOL).execute!("owner-load", {}, undefined, ctx);
		expect(mcpToolNames(manager.getTools())).toContain(LOADED_TOOL);
		expect(ownerSnapshots.at(-1)).toContain(LOADED_TOOL);
	});

	it("keeps a reopened view's tools and starts a new view from its spawner's", async () => {
		await connect();
		manager.openToolScope("parent");
		await callAs(manager, "parent", LOADER_TOOL, "parent-load");

		// A revived session reopens its view: the seed is ignored and its own grants stay.
		manager.openToolScope("parent", "unrelated");
		expect(mcpToolNames(manager.getTools("parent"))).toContain(LOADED_TOOL);

		// A child spawned by that session starts from its view; one spawned by the owner does not.
		manager.openToolScope("nested", "parent");
		manager.openToolScope("top-level");
		expect(mcpToolNames(manager.getTools("nested"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools("top-level"))).not.toContain(LOADED_TOOL);
	});

	it("a disposed session's view leaves the manager, and its revive sees exactly its own tools", async () => {
		await connect({}, ["alpha", "beta", "gamma", "delta"]);
		const sessionTool = `alpha:${LOADED_TOOL}`;
		const ownerTool = `beta:${LOADED_TOOL}`;
		const trackToolCall = vi.spyOn(manager, "trackToolCall");
		releases.push(() => trackToolCall.mockRestore());

		const closes: Array<readonly MCPToolGrant[]> = [];
		const session = followerSession();
		const follower = followMCPTools(manager, { scope: "S", onClose: grants => closes.push(grants) });
		releases.push(() => follower.dispose());
		follower.bind(session);
		manager.openToolScope("sibling");

		// A call in S loads a tool only S sees; a call of the owner loads one only the owner sees.
		await callAs(manager, "S", LOADER_TOOL, "s-load");
		await findTool(manager.getTools(), LOADER_TOOL, "beta").execute!("owner-load", {}, undefined, ctx);
		expect(viewOf("S")).toContain(sessionTool);
		expect(viewOf("S")).not.toContain(ownerTool);
		expect(viewOf()).toContain(ownerTool);

		// S's session is disposed: its close hands over exactly the tools S saw.
		session.dispose();
		expect(closes).toEqual([[{ server: "alpha", tool: LOADED_TOOL }]]);
		// The tool S alone saw keeps its set, now empty: no other view sees it, not even one opened since.
		manager.openToolScope("later");
		expect(viewOf("sibling")).not.toContain(sessionTool);
		expect(viewOf()).not.toContain(sessionTool);
		expect(viewOf("later")).not.toContain(sessionTool);
		// S is no longer a known view: reopened with no seed, it shows none of its earlier tools.
		manager.openToolScope("S", null);
		expect(viewOf("S")).not.toContain(sessionTool);
		expect(manager.closeToolScope("S")).toEqual([]);

		// The revive, given the recorded pair, sees exactly the view S had: its tool, not the owner's.
		const revived = followMCPTools(manager, { scope: "S", grants: closes[0] });
		releases.push(() => revived.dispose());
		expect(viewOf("S")).toContain(sessionTool);
		expect(viewOf("S")).not.toContain(ownerTool);

		// A call in a view, still running when the view closes and ending after the close, grants it nothing.
		// This view and the two below open with no seed, so each holds no grant before its call.
		manager.openToolScope("ending", null);
		const gamma = manager.getConnection("gamma")?.transport;
		const deliver = gamma?.onNotification;
		if (!gamma || !deliver) throw new Error("expected gamma's transport onNotification to be wired");
		const closedMidCall: Array<readonly MCPToolGrant[]> = [];
		const notices = vi.spyOn(gamma, "onNotification").mockImplementation((method, params) => {
			// The load announces its tool while its call runs: the view closes before the manager hears of it.
			if (method === TOOLS_LIST_CHANGED) closedMidCall.push(manager.closeToolScope("ending"));
			deliver.call(gamma, method, params);
		});
		releases.push(() => notices.mockRestore());
		await callAs(manager, "ending", LOADER_TOOL, "ending-load", "gamma");
		expect(closedMidCall).toEqual([[]]);
		expect(viewOf("ending")).not.toContain(`gamma:${LOADED_TOOL}`);
		expect(viewOf()).not.toContain(`gamma:${LOADED_TOOL}`);

		// A call attributed to a view before its close, whose observer starts after it, grants neither it nor the owner.
		manager.openToolScope("starting", null);
		const releaseStarting = manager.trackToolCall("starting", "starting-load");
		releases.push(releaseStarting);
		expect(manager.closeToolScope("starting")).toEqual([]);
		await findTool(manager.getTools(), LOADER_TOOL, "delta").execute!("starting-load", {}, undefined, ctx);
		releaseStarting();
		expect(viewOf("starting")).not.toContain(`delta:${LOADED_TOOL}`);
		expect(viewOf()).not.toContain(`delta:${LOADED_TOOL}`);

		// A call attributed to a view before its close that never starts: its release runs after the close.
		manager.openToolScope("never", null);
		const releaseNever = manager.trackToolCall("never", "never-started");
		releases.push(releaseNever);
		expect(manager.closeToolScope("never")).toEqual([]);
		releaseNever();

		// Once every call settled, none is still attributed to a closed view: each call id, reused by an
		// owner call, now counts as the owner's, which gains the tool the server added for the closed view.
		const endingCallId = trackToolCall.mock.calls.find(([scope]) => scope === "ending")?.[1];
		if (!endingCallId) throw new Error("expected the ending call to be tracked");
		await findTool(manager.getTools(), LOADER_TOOL, "gamma").execute!(endingCallId, {}, undefined, ctx);
		expect(viewOf()).toContain(`gamma:${LOADED_TOOL}`);
		await findTool(manager.getTools(), LOADER_TOOL, "delta").execute!("starting-load", {}, undefined, ctx);
		expect(viewOf()).toContain(`delta:${LOADED_TOOL}`);
		await findTool(manager.getTools(), LOADER_TOOL, "alpha").execute!("never-started", {}, undefined, ctx);
		expect(viewOf()).toContain(sessionTool);
	}, 30_000);

	it("scopes a load whose notice lands while an unrelated refresh is still listing", async () => {
		await connect({ [LIST_DELAY_ENV]: "300" });
		manager.openToolScope("loader");
		const connection = manager.getConnection("alpha");
		if (!connection?.transport.onNotification) throw new Error("expected transport onNotification to be wired");

		// A server-initiated change starts a refresh whose list predates the load below.
		void connection.transport.onNotification("notifications/tools/list_changed", {});
		await callAs(manager, "loader", LOADER_TOOL, "a-load");

		expect(mcpToolNames(manager.getTools("loader"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools())).not.toContain(LOADED_TOOL);
		expect(ownerSnapshots.some(names => names.includes(LOADED_TOOL))).toBe(false);
	});

	it("shows every session a change the server announces while no call to it runs", async () => {
		await connect();
		manager.openToolScope("loader");
		const { promise: announced, resolve } = Promise.withResolvers<void>();
		const off = manager.addToolsChangedListener(() => {
			if (mcpToolNames(manager.getTools()).includes(LOADED_TOOL)) resolve();
		});
		try {
			await callAs(manager, "loader", LATE_LOADER_TOOL, "late-load");
			await announced;
		} finally {
			off();
		}

		manager.openToolScope("later");
		expect(mcpToolNames(manager.getTools("later"))).toContain(LOADED_TOOL);
		expect(ownerSnapshots.at(-1)).toContain(LOADED_TOOL);
	});
});

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
const AGENT_ID = "Scoped";
/** Sentinels no other prompt text contains: the run's own turns carry the marker, its first task the load. */
const SCRIPT_ID = Bun.randomUUIDv7("hex");
const AGENT_MARKER = `omp-test-agent-${SCRIPT_ID}`;
const LOAD_TASK = `omp-test-scripted-load-${SCRIPT_ID}`;

const AGENT: AgentDefinition = {
	name: "task",
	description: "MCP tool scope test agent",
	systemPrompt: `You are a test agent (${AGENT_MARKER}).`,
	source: "bundled",
	tools: ["read"],
};

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
	} else {
		process.env[key] = value;
		Bun.env[key] = value;
	}
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * OpenAI-compatible model the worker's registry also finds through `models.yml`. Only the agent's own
 * turns are scripted: the load task calls alpha's loader, a tool result is answered `done`, anything
 * else `pong`. It keeps the tool names each of the agent's requests offered.
 */
class ScriptedModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly runTurnTools: string[][] = [];

	constructor() {
		this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.#fetch(request) });
	}

	async writeModelsYml(agentDir: string): Promise<string> {
		const file = path.join(agentDir, "models.yml");
		await Bun.write(
			file,
			[
				"providers:",
				"  fake:",
				`    baseUrl: http://127.0.0.1:${this.#server.port}/v1`,
				"    auth: none",
				"    api: openai-completions",
				"    models:",
				"      - id: fake-model",
				"        name: Fake Model",
				"        reasoning: false",
				"",
			].join("\n"),
		);
		return file;
	}

	stop(): void {
		this.#server.stop(true);
	}

	async #fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body = recordOf(await request.json());
		const messages = (Array.isArray(body?.messages) ? body.messages : []).flatMap(message => {
			const record = recordOf(message);
			return typeof record?.role === "string" ? [{ role: record.role, content: record.content }] : [];
		});
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		let delta: Record<string, unknown> = { role: "assistant", content: "pong" };
		if (systemText.includes(AGENT_MARKER)) {
			const tools = Array.isArray(body?.tools) ? body.tools : [];
			this.runTurnTools.push(tools.map(tool => String(recordOf(recordOf(tool)?.function)?.name ?? "")));
			const lastUser = messages.findLast(message => message.role === "user");
			if (messages.at(-1)?.role === "tool") {
				delta = { role: "assistant", content: "done" };
			} else if (messageText(lastUser?.content).includes(LOAD_TASK)) {
				const name = createMCPToolName("alpha", LOADER_TOOL);
				delta = {
					role: "assistant",
					tool_calls: [{ index: 0, id: "call_load", type: "function", function: { name, arguments: "{}" } }],
				};
			}
		}
		const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
		const finish = "tool_calls" in delta ? "tool_calls" : "stop";
		const frames = [
			{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
			{ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
			{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		];
		const stream = `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
		return new Response(stream, { headers: { "content-type": "text/event-stream" } });
	}
}

describe("a parked subagent's MCP tool view", () => {
	const releases: Array<() => unknown> = [];
	let root: string;
	let cwd: string;
	let server: ScriptedModelServer;
	let manager: MCPManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-mcp-scope-record-"));
		const created = root;
		releases.push(() => removeWithRetries(created));
		const home = path.join(root, "home");
		const agentDir = path.join(home, ".omp", "agent");
		cwd = path.join(root, "work");
		await fs.promises.mkdir(agentDir, { recursive: true });
		await fs.promises.mkdir(cwd, { recursive: true });
		// Workers read these at start-up, so they are set before any pool spawns one.
		const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		releases.push(() => {
			for (const key of ENV_KEYS) setEnv(key, savedEnv[key]);
			__resetDirsFromEnvForTests();
		});
		setEnv("HOME", home);
		setEnv("PI_CODING_AGENT_DIR", agentDir);
		setEnv("OMP_PROFILE", undefined);
		setEnv("PI_PROFILE", undefined);
		__resetDirsFromEnvForTests();
		releases.push(() => {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
			AgentStorage.close();
			closeModelCache();
		});
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();

		const modelServer = new ScriptedModelServer();
		server = modelServer;
		releases.push(() => modelServer.stop());
		const modelsPath = await server.writeModelsYml(agentDir);
		const auth = createInMemoryAuthStorage();
		authStorage = auth;
		releases.push(() => auth.close());
		modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();

		const mcp = new MCPManager(cwd);
		manager = mcp;
		releases.push(() => mcp.disconnectAll());
		await manager.connectServers({ alpha: fixtureServer("alpha"), beta: fixtureServer("beta") }, {}, undefined, 0);
	}, 60_000);

	afterEach(() => releaseAll(releases), 60_000);

	it.each(["the main thread", "a worker"] as const)(
		"a spawn's record keeps its grants and a revive takes them, on %s",
		async placement => {
			if (placement === "a worker") {
				const pool = new SubagentWorkerPool({
					maxWorkers: () => 1,
					idleMs: 600_000,
					hostsOnMain: false,
					worker: { initTimeoutMs: 60_000 },
				});
				setSubagentWorkerPoolForTests(pool);
				releases.push(() => {
					setSubagentWorkerPoolForTests(undefined);
					pool.dispose();
				});
			}
			releases.push(() => AgentLifecycleManager.global().dispose());

			// The subagent's call loads alpha's extra tool into its own view.
			const result = await runSubprocess({
				cwd,
				agent: AGENT,
				task: LOAD_TASK,
				index: 0,
				id: AGENT_ID,
				description: "scoped load",
				modelOverride: MODEL,
				settings: Settings.isolated({
					"task.agentIdleTtlMs": 0,
					"task.completionProbe": false,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
					"async.enabled": false,
					modelRoles: { default: MODEL },
				}),
				authStorage,
				modelRegistry,
				artifactsDir: path.join(root, "artifacts"),
				enableLsp: false,
				enableMCP: true,
				mcpManager: manager,
				taskDepth: 0,
			});
			expect(result.error).toBeUndefined();
			expect(result.output).toBe("done");
			// A worker-homed session reaches main as its mirror: the worker's follower spoke through mcp-remote.
			expect(AgentRegistry.global().get(AGENT_ID)?.session instanceof RemoteAgentSession).toBe(
				placement === "a worker",
			);

			// Parked, the subagent's record holds the tools its view saw.
			await AgentLifecycleManager.global().park(AGENT_ID);
			const parked = AgentRegistry.global().get(AGENT_ID);
			expect(parked?.status).toBe("parked");
			expect(parked?.history?.mcpToolGrants).toEqual([{ server: "alpha", tool: LOADED_TOOL }]);

			// While it is parked, the owner loads a tool only the owner sees.
			await findTool(manager.getTools(), LOADER_TOOL, "beta").execute!("owner-load", {}, undefined, ctx);
			expect(serverToolNames(manager.getTools())).toContain(`beta:${LOADED_TOOL}`);

			// Revived for a follow-up, it offers its model exactly the tools its view had at the park.
			const followUp = await runSubagentFollowUpTurn({ id: AGENT_ID, agent: AGENT, message: "again" });
			expect(followUp.error).toBeUndefined();
			expect(followUp.output).toBe("pong");
			const revivedTools = server.runTurnTools.at(-1);
			expect(revivedTools).toContain(createMCPToolName("alpha", LOADED_TOOL));
			expect(revivedTools).not.toContain(createMCPToolName("beta", LOADED_TOOL));
		},
		120_000,
	);
});
