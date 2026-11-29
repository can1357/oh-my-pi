import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { MCPManager, type MCPToolGrant, type MCPToolScope } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	createMCPProxyTools,
	followMCPTools,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { type McpManagerProtocol, RemoteMCPManager } from "@oh-my-pi/pi-coding-agent/thread/services/mcp-remote";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries } from "@oh-my-pi/pi-utils";
import { LATE_LOADER_TOOL, LIST_DELAY_ENV, LOADED_TOOL, LOADER_TOOL, UNLOADER_TOOL } from "./fixtures/lazy-loader-mcp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { localSession } from "./helpers/local-session";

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

/** Each tool as `server:tool`, so same-named tools of two servers stay apart. */
function serverToolNames(tools: readonly { mcpServerName?: string; mcpToolName?: string }[]): string[] {
	return tools.map(tool => `${tool.mcpServerName ?? ""}:${tool.mcpToolName ?? ""}`);
}

function findTool(tools: readonly CustomTool[], mcpToolName: string, server = "alpha"): CustomTool {
	const tool = tools.find(candidate => candidate.mcpServerName === server && candidate.mcpToolName === mcpToolName);
	if (!tool?.execute) throw new Error(`expected ${server}:${mcpToolName}`);
	return tool;
}

/** Calls `server`'s loader as the session whose view is `scope` would; no scope calls it as the owner. */
async function callLoader(manager: MCPManager, scope: string | undefined, toolCallId: string, server = "alpha") {
	const tools = scope === undefined ? manager.getTools() : createMCPProxyTools(manager, scope);
	await findTool(tools, LOADER_TOOL, server).execute!(toolCallId, {}, undefined, ctx);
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

/**
 * A worker's link to main's manager inside one thread: each call runs on `target` at once, as a
 * synchronous call does. It keeps the scope of every `tools` fetch, and can deliver a change of
 * main's tools to the listeners the worker subscribed.
 */
class InThreadManagerLink implements RemoteObject<McpManagerProtocol> {
	readonly id = 1;
	/** The scope each `tools` fetch named, in order. */
	readonly toolsFetches: Array<MCPToolScope | undefined> = [];
	readonly #listeners = new Set<() => void>();
	readonly #serve: {
		[K in keyof McpManagerProtocol]?: (...args: McpManagerProtocol[K]["args"]) => McpManagerProtocol[K]["result"];
	};

	constructor(target: MCPManager) {
		this.#serve = {
			tools: (knownVersion, scope) => {
				this.toolsFetches.push(scope);
				const version = target.toolViewsRevision;
				return version === knownVersion ? { version } : { version, tools: target.getTools(scope) };
			},
			openToolScope: (scope, seed) => target.openToolScope(scope, seed),
			closeToolScope: scope => target.closeToolScope(scope),
			grantToolScope: (scope, tools) => target.grantToolScope(scope, tools),
			onToolsChanged: listener => {
				this.#listeners.add(listener);
				const unsubscribe = target.addToolsChangedListener(listener);
				return () => {
					this.#listeners.delete(listener);
					unsubscribe();
				};
			},
		};
	}

	/** Deliver a change of main's tools to every listener still subscribed. */
	fireToolsChanged(): void {
		for (const listener of this.#listeners) listener();
	}

	callSync<K extends keyof McpManagerProtocol & string>(
		method: K,
		...args: McpManagerProtocol[K]["args"]
	): McpManagerProtocol[K]["result"] {
		const serve = this.#serve[method];
		if (!serve) throw new Error(`the in-thread link serves no ${method}`);
		return serve(...args);
	}

	async call<K extends keyof McpManagerProtocol & string>(
		method: K,
		...args: McpManagerProtocol[K]["args"]
	): Promise<McpManagerProtocol[K]["result"]> {
		return this.callSync(method, ...args);
	}

	notify<K extends keyof McpManagerProtocol & string>(method: K, ...args: McpManagerProtocol[K]["args"]): void {
		this.callSync(method, ...args);
	}
}

describe("per-session MCP tool views", () => {
	const releases: Array<() => unknown> = [];
	let manager: MCPManager;
	/** Whether the owner was ever told of the loaded tool. */
	let ownerSawLoaded: boolean;

	async function connect(env: Record<string, string> = {}, servers: readonly string[] = ["alpha"]): Promise<void> {
		const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-scope-"));
		releases.push(() => removeSyncWithRetries(workDir));
		const created = new MCPManager(workDir);
		manager = created;
		releases.push(() => created.disconnectAll());
		ownerSawLoaded = false;
		manager.setOnToolsChanged(tools => {
			ownerSawLoaded ||= tools.some(tool => tool.mcpToolName === LOADED_TOOL);
		});
		// No startup deadline: the slow-list case must not fall back to cached tools.
		const configs: Record<string, MCPStdioServerConfig> = {};
		for (const name of servers) configs[name] = fixtureServer(name, env);
		await manager.connectServers(configs, {}, undefined, 0);
	}

	const viewOf = (scope?: string) => serverToolNames(manager.getTools(scope));
	/** Whether `scope`'s view (the owner's when omitted) holds `server`'s loaded tool. */
	const sees = (scope?: string, server = "alpha") => viewOf(scope).includes(`${server}:${LOADED_TOOL}`);

	afterEach(() => releaseAll(releases), 30_000);

	it("shows tools a session's call loads to that session alone until another session calls the server", async () => {
		await connect();
		manager.openToolScope("loader");
		manager.openToolScope("sibling");
		await callLoader(manager, "loader", "a-load");
		// The call returns only after its refresh landed, with the tool in its own view.
		expect([sees("loader"), sees("sibling"), sees(), ownerSawLoaded]).toEqual([true, false, false, false]);
		// The sibling's own call reaches the server; nothing changes there, yet it now sees the tool.
		await callLoader(manager, "sibling", "b-load");
		expect([sees("sibling"), sees()]).toEqual([true, false]);
		// The owner's call does the same for the owner.
		await callLoader(manager, undefined, "owner-load");
		expect([sees(), ownerSawLoaded]).toEqual([true, true]);
	});

	it("keeps a reopened view's tools and starts a new view from its spawner's", async () => {
		await connect();
		manager.openToolScope("parent");
		await callLoader(manager, "parent", "parent-load");
		// A revived session reopens its view: the seed is ignored and its own grants stay.
		manager.openToolScope("parent", "unrelated");
		expect(sees("parent")).toBe(true);
		// A child spawned by that session starts from its view; one spawned by the owner does not.
		manager.openToolScope("nested", "parent");
		manager.openToolScope("top-level");
		expect([sees("nested"), sees("top-level")]).toEqual([true, false]);
	});

	it("a disposed session's view leaves the manager, and its revive sees exactly its own tools", async () => {
		await connect({}, ["alpha", "beta", "gamma", "delta"]);
		const trackToolCall = vi.spyOn(manager, "trackToolCall");
		releases.push(() => trackToolCall.mockRestore());

		// A child session as its follower sees it; disposing it runs what the follower bound to it.
		const closes: Array<readonly MCPToolGrant[]> = [];
		const disposers: Array<() => void> = [];
		const follower = followMCPTools(manager, { scope: "S", onClose: grants => closes.push(grants) });
		releases.push(() => follower.dispose());
		follower.bind({ refreshMCPTools: async () => {}, addDisposer: dispose => void disposers.push(dispose) });
		manager.openToolScope("sibling");

		// A call in S loads a tool only S sees; a call of the owner loads one only the owner sees.
		await callLoader(manager, "S", "s-load");
		await callLoader(manager, undefined, "owner-load", "beta");
		expect([sees("S"), sees("S", "beta"), sees(undefined, "beta")]).toEqual([true, false, true]);

		// S's session is disposed: its close hands over exactly the tools S saw.
		for (const dispose of disposers.splice(0)) dispose();
		expect(closes).toEqual([[expect.objectContaining({ server: "alpha", tool: LOADED_TOOL })]]);
		// The tool S alone saw keeps its set, now empty: no other view sees it, not even one opened since.
		manager.openToolScope("later");
		expect([sees("sibling"), sees(), sees("later")]).toEqual([false, false, false]);
		// S is no longer a known view: reopened with no seed, it shows none of its earlier tools.
		manager.openToolScope("S", null);
		expect(sees("S")).toBe(false);
		expect(manager.closeToolScope("S")).toEqual([]);

		// The revive, given the recorded pair, sees exactly the view S had: its tool, not the owner's.
		const revived = followMCPTools(manager, { scope: "S", grants: closes[0] });
		releases.push(() => revived.dispose());
		expect([sees("S"), sees("S", "beta")]).toEqual([true, false]);

		// A call still running when its view closes, ending after the close, grants it nothing.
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
		await callLoader(manager, "ending", "ending-load", "gamma");
		expect(closedMidCall).toEqual([[]]);
		expect([sees("ending", "gamma"), sees(undefined, "gamma")]).toEqual([false, false]);

		// A call attributed to a view before its close, whose observer starts after it, grants neither it nor the owner.
		manager.openToolScope("starting", null);
		const releaseStarting = manager.trackToolCall("starting", "starting-load");
		releases.push(releaseStarting);
		expect(manager.closeToolScope("starting")).toEqual([]);
		await callLoader(manager, undefined, "starting-load", "delta");
		releaseStarting();
		expect([sees("starting", "delta"), sees(undefined, "delta")]).toEqual([false, false]);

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
		for (const [server, callId] of [
			["gamma", endingCallId],
			["delta", "starting-load"],
			["alpha", "never-started"],
		]) {
			await callLoader(manager, undefined, callId, server);
			expect(sees(undefined, server)).toBe(true);
		}
	}, 30_000);

	it("a call of a view that closes and reopens while it runs grants the reopened view nothing", async () => {
		await connect();
		// The view opens with no seed, so it holds no grant before its call.
		manager.openToolScope("reopened", null);
		const alpha = manager.getConnection("alpha")?.transport;
		const deliver = alpha?.onNotification;
		if (!alpha || !deliver) throw new Error("expected alpha's transport onNotification to be wired");
		const reopenedMidCall: Array<readonly MCPToolGrant[]> = [];
		const notices = vi.spyOn(alpha, "onNotification").mockImplementation((method, params) => {
			// The load announces its tool while its call runs: before the manager hears of it, the view's
			// session is disposed and a revive opens the view again under the same id.
			if (method === TOOLS_LIST_CHANGED) {
				reopenedMidCall.push(manager.closeToolScope("reopened"));
				manager.openToolScope("reopened", null);
			}
			deliver.call(alpha, method, params);
		});
		releases.push(() => notices.mockRestore());
		await callLoader(manager, "reopened", "reopened-load");
		expect(reopenedMidCall).toEqual([[]]);
		// The call belongs to the view that closed: the reopened view sees only what its revive gave it.
		expect([sees("reopened"), sees()]).toEqual([false, false]);
	}, 30_000);

	it("a revived view takes back no grant for a tool its server dropped and another session's call added again", async () => {
		await connect();
		const closes: Array<readonly MCPToolGrant[]> = [];
		const disposers: Array<() => void> = [];
		const follower = followMCPTools(manager, { scope: "S", onClose: grants => closes.push(grants) });
		releases.push(() => follower.dispose());
		follower.bind({ refreshMCPTools: async () => {}, addDisposer: dispose => void disposers.push(dispose) });
		manager.openToolScope("sibling");

		// S's call loads the tool into S's view alone; S's session is then disposed, and S's grant is kept.
		await callLoader(manager, "S", "s-load");
		expect([sees("S"), sees("sibling")]).toEqual([true, false]);
		for (const dispose of disposers.splice(0)) dispose();
		expect(closes).toMatchObject([[{ server: "alpha", tool: LOADED_TOOL }]]);

		// While S is parked, the server drops the tool, and the sibling's call makes it add one of that name again.
		await findTool(manager.getTools(), UNLOADER_TOOL).execute!("owner-unload", {}, undefined, ctx);
		await callLoader(manager, "sibling", "sibling-load");
		expect(sees("sibling")).toBe(true);

		// S's revive gets back none of it: the tool S was granted is gone, and the one served now is the sibling's.
		const revived = followMCPTools(manager, { scope: "S", grants: closes[0] });
		releases.push(() => revived.dispose());
		expect([sees("S"), sees("sibling")]).toEqual([false, true]);
	}, 30_000);

	it("a manager takes back no grant another manager issued, though it names an entry of the same number", async () => {
		// On manager A, S's call loads the tool into S's view alone; S's session is then disposed, and S's grant is kept.
		await connect();
		const issuing = manager;
		issuing.openToolScope("S");
		await callLoader(issuing, "S", "s-load");
		const grants = issuing.closeToolScope("S");
		expect(grants).toMatchObject([{ server: "alpha", tool: LOADED_TOOL }]);

		// Manager B, installed since, serves a server of the same name, and a sibling's call loads the tool of that
		// name into the sibling's view alone: B's first scoped entry, as the one S was granted was A's.
		await connect();
		manager.openToolScope("sibling");
		await callLoader(manager, "sibling", "sibling-load");

		// S's revive on B, given A's grant, sees none of it: the tool B serves is the sibling's alone.
		manager.openToolScope("S", null);
		manager.grantToolScope("S", grants);
		expect([sees("S"), sees("sibling")]).toEqual([false, true]);

		// B ignored the grant for its issuer alone: B's own grant of that tool names the same server, tool, and entry.
		manager.openToolScope("probe", "sibling");
		const [own] = manager.closeToolScope("probe");
		const [foreign] = grants;
		expect(own).toEqual({ ...foreign, issuer: expect.any(String) });
		expect(own.issuer).not.toBe(foreign.issuer);
	}, 30_000);

	it("a tools change queued at dispose fetches no tools for the closed view", async () => {
		await connect();
		// The follower runs in a worker: its manager reaches main's over the link.
		const link = new InThreadManagerLink(manager);
		const disposers: Array<() => void> = [];
		const follower = followMCPTools(new RemoteMCPManager(link), { scope: "S" });
		releases.push(() => follower.dispose());
		// The spawn mints the session's tools from its view, then binds the session.
		follower.proxyTools();
		follower.bind({ refreshMCPTools: async () => {}, addDisposer: dispose => void disposers.push(dispose) });
		expect(link.toolsFetches).toEqual(["S"]);

		// A change reaches the worker, and the session is disposed before the rebind it queued runs.
		link.fireToolsChanged();
		for (const dispose of disposers.splice(0)) dispose();
		// The rebind is a queued microtask, and no signal says it ran: each zero-delay turn drains the queue.
		for (let turn = 0; turn < 3; turn++) await Bun.sleep(0);

		// The queued rebind found no session: nothing fetched the closed view's tools into the worker again.
		expect(link.toolsFetches).toEqual(["S"]);
	}, 30_000);

	it("scopes a load whose notice lands while an unrelated refresh is still listing", async () => {
		await connect({ [LIST_DELAY_ENV]: "300" });
		manager.openToolScope("loader");
		const connection = manager.getConnection("alpha");
		if (!connection?.transport.onNotification) throw new Error("expected transport onNotification to be wired");
		// A server-initiated change starts a refresh whose list predates the load below.
		void connection.transport.onNotification(TOOLS_LIST_CHANGED, {});
		await callLoader(manager, "loader", "a-load");
		expect([sees("loader"), sees(), ownerSawLoaded]).toEqual([true, false, false]);
	});

	it("shows every session a change the server announces while no call to it runs", async () => {
		await connect();
		manager.openToolScope("loader");
		const { promise: announced, resolve } = Promise.withResolvers<void>();
		const off = manager.addToolsChangedListener(() => {
			if (sees()) resolve();
		});
		try {
			await findTool(createMCPProxyTools(manager, "loader"), LATE_LOADER_TOOL).execute!(
				"late-load",
				{},
				undefined,
				ctx,
			);
			await announced;
		} finally {
			off();
		}
		manager.openToolScope("later");
		expect([sees("later"), ownerSawLoaded]).toEqual([true, true]);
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

/** The text of a chat message's `content`, string or parts. */
function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map(part => String(part?.text ?? "")).join("") : "";
}

/** The fields of an OpenAI chat request this fake reads. */
interface ChatRequest {
	messages?: Array<{ role: string; content: unknown }>;
	tools?: Array<{ function?: { name?: string } }>;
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
		const model = "{ id: fake-model, name: Fake Model, reasoning: false }";
		await Bun.write(
			file,
			`providers:\n  fake:\n    baseUrl: http://127.0.0.1:${this.#server.port}/v1\n    auth: none\n    api: openai-completions\n    models:\n      - ${model}\n`,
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
		const body = (await request.json()) as ChatRequest;
		const messages = body.messages ?? [];
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		let delta: Record<string, unknown> = { role: "assistant", content: "pong" };
		if (systemText.includes(AGENT_MARKER)) {
			this.runTurnTools.push((body.tools ?? []).map(tool => tool.function?.name ?? ""));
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
			expect(parked?.history?.mcpToolGrants).toEqual([
				expect.objectContaining({ server: "alpha", tool: LOADED_TOOL }),
			]);

			// While it is parked, the owner loads a tool only the owner sees.
			await callLoader(manager, undefined, "owner-load", "beta");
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

	it("a parked /tan revives with the tools its own view had, not the owner's", async () => {
		const model = modelRegistry.find("fake", "fake-model");
		if (!model) throw new Error(`expected ${MODEL} in the model registry`);
		const settings = Settings.isolated({
			"async.enabled": true,
			"task.agentIdleTtlMs": 0,
			"task.enableLsp": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: MODEL },
		});
		// The interactive session `/tan` runs in: it owns the manager and offers the owner's MCP tools.
		const { session: owner } = await createAgentSession({
			cwd,
			authStorage,
			modelRegistry,
			model,
			settings,
			sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
			systemPrompt: [AGENT.systemPrompt],
			toolNames: ["read"],
			mcpManager: manager,
			mcpTools: manager.getTools(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			enableLsp: false,
			hasUI: false,
		});
		releases.push(() => owner.dispose());
		releases.push(() => MCPManager.resetForTests());
		// A random name, not one the small model would pick.
		const naming = vi.spyOn(owner, "generateTitle").mockResolvedValue(null);
		releases.push(() => naming.mockRestore());
		const jobs = owner.asyncJobManager;
		if (!jobs) throw new Error("expected the owner's async job manager");
		let runJob: (() => Promise<unknown>) | undefined;
		let tanId: string | undefined;
		const register = vi.spyOn(jobs, "register").mockImplementation((_type, _label, run, options) => {
			tanId = options?.agentId;
			runJob = () =>
				run({
					jobId: "tan-job",
					signal: new AbortController().signal,
					reportProgress: async () => {},
					markRunning: () => {},
				});
			return "tan-job";
		});
		releases.push(() => register.mockRestore());
		// Cold revive is how a parked /tan comes back: from its transcript, bound to the owner (see `main.ts`).
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: owner,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			}),
			() => 0,
		);
		releases.push(() => AgentLifecycleManager.global().dispose());
		const context = {
			session: owner,
			sessionManager: owner.sessionManager,
			settings,
			mcpManager: manager,
			showError: (message: string) => {
				throw new Error(message);
			},
			showWarning: () => {},
			showStatus: () => {},
			showHookConfirm: async () => true,
			rebuildChatFromMessages: () => {},
		} as unknown as InteractiveModeContext;

		// The tan's call loads alpha's extra tool into its own view; the tan then finishes and parks.
		expect(await new TanCommandController(context).start(LOAD_TASK)).toBe(true);
		if (!runJob || !tanId) throw new Error("expected /tan to register its job");
		expect(await runJob()).toBe("done");
		expect(AgentRegistry.global().get(tanId)?.status).toBe("parked");

		// While it is parked, the owner loads a tool only the owner sees.
		await callLoader(manager, undefined, "owner-load", "beta");
		expect(serverToolNames(manager.getTools())).toContain(`beta:${LOADED_TOOL}`);

		// Woken, it holds the MCP tools its own view had at the park: its tool, not the owner's. This reads the
		// session's tools, not its request list: a cold revive presents only the tools its transcript's
		// `session_init` names, written before any call loaded one, so neither extra tool reaches a request.
		const revived = localSession(await AgentLifecycleManager.global().ensureLive(tanId));
		expect(revived.getToolByName(createMCPToolName("alpha", LOADED_TOOL))).toBeDefined();
		expect(revived.getToolByName(createMCPToolName("beta", LOADED_TOOL))).toBeUndefined();
	}, 120_000);
});
