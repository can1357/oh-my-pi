import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { reconnectMCPServers, refreshOwnerMcpTools } from "@oh-my-pi/pi-coding-agent/mcp/reload";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { applyMcpToggleRuntime } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/mcp-runtime";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgFindEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { YAML } from "bun";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { getMCPConfigPath, getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext, createMcpManagerStub } from "./helpers/interactive-mode-context";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

function bundled(provider: "anthropic" | "openai-codex" | "openai", id: string): Model {
	const model = getBundledModel(provider, id) as Model | undefined;
	if (!model) throw new Error(`no bundled model ${provider}/${id}`);
	return model;
}

const CLAUDE = bundled("anthropic", "claude-opus-5-6");
/** Its prompt cache never expires. */
const CODEX = bundled("openai-codex", "gpt-6.3-astra");
const GPT = bundled("openai", "gpt-4o-mini");
const HOUR_MS = 60 * 60_000;

const BEFORE = {
	find: { enabled: "off" },
	security: { enabled: false },
	personality: "default",
	compaction: { methodOrder: ["snapcompact"] },
};
/** Adds a tool, rewrites the prompt and reorders compaction, as an edit of config.yml by another process does. */
const AFTER = {
	...BEFORE,
	find: { enabled: "on" },
	personality: "none",
	compaction: { methodOrder: ["snapcompact", "soft"] },
};

interface SentHead {
	systemPrompt: readonly string[];
	tools: string;
	toolNames: string[];
}

describe("config file edits under a running session", () => {
	const kits: LeanSessionKit[] = [];

	afterEach(async () => {
		for (const kit of kits.splice(0)) await kit[Symbol.asyncDispose]();
		vi.restoreAllMocks();
		setSystemTime();
	});

	async function start(model: Model = CLAUDE, fetch?: FetchImpl) {
		const kit = new LeanSessionKit("pi-stable-head-", { keys: ["anthropic", "openai-codex", "openai"] });
		kits.push(kit);
		const configPath = path.join(kit.dir.path(), "config.yml");
		const write = (config: Record<string, unknown>) => Bun.write(configPath, YAML.stringify(config));
		await write(BEFORE);
		const settings = await Settings.loadIsolated({ cwd: kit.dir.path(), agentDir: kit.dir.path() });
		const sessionDir = kit.dir.join("sessions");
		const sessionManager = SessionManager.create(kit.dir.path(), sessionDir);
		const session = await kit.start({ settings, model, sessionManager });
		const sent: SentHead[] = [];
		const capture = (target: AgentSession) =>
			vi.spyOn(target.agent, "streamFn").mockImplementation((requestModel, context, options) => {
				if (fetch) {
					return streamSimple({ ...requestModel, preferWebsockets: false }, context, {
						...options,
						statefulResponses: false,
						fetch,
					});
				}
				sent.push({
					systemPrompt: [...(context.systemPrompt ?? [])],
					tools: JSON.stringify(context.tools),
					toolNames: (context.tools ?? []).map(tool => tool.name),
				});
				return createMockModel({
					id: requestModel.id,
					provider: requestModel.provider,
					responses: [{ content: ["ok"], usage: { input: 10, cacheWrite: 100_000 } }],
				}).stream(requestModel, context, options);
			});
		const edit = async (config: Record<string, unknown>) => {
			await write(config);
			await settings.reloadFromDisk();
			await settle(session);
		};
		capture(session);
		/** Opens the same transcript in a new process, after `config` was written while none had it open. */
		const resume = async (config: Record<string, unknown>, resumeModel = model) => {
			await sessionManager.flush();
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("the session has no transcript file");
			await session.dispose();
			await write(config);
			const resumed = await kit.start({
				settings: await Settings.loadIsolated({ cwd: kit.dir.path(), agentDir: kit.dir.path() }),
				model: resumeModel,
				sessionManager: await SessionManager.open(file, sessionDir),
			});
			capture(resumed);
			return resumed;
		};
		await session.prompt("first");
		return { session, settings, sent, edit, resume };
	}

	/** Lets setting listeners (microtask-queued, some chained) finish their registry mutations. */
	async function settle(session: AgentSession) {
		for (let round = 0; round < 5; round++) {
			await Promise.resolve();
			await session.runToolRegistryMutation(async () => undefined);
		}
	}

	function expectNewest(head: SentHead | undefined, first: SentHead) {
		expect(head?.toolNames).toContain("find");
		expect(head?.systemPrompt).not.toEqual(first.systemPrompt);
	}

	const wireBody = type({
		"system?": "unknown",
		"instructions?": "string",
		"prompt_cache_key?": "string",
		tools: type({ name: "string", "defer_loading?": "boolean" }).array(),
		"messages?": type({ role: "string", content: "unknown" }).array(),
		"input?": type({ "role?": "string", "type?": "string" }).array(),
	});

	async function startWire(model: Model) {
		const bodies: (typeof wireBody.infer)[] = [];
		const { session } = await start(model, async (_url, init) => {
			bodies.push(wireBody.assert(JSON.parse(requestBodyText(init)!)));
			const id = `msg_${bodies.length}`;
			const usage =
				model === CLAUDE
					? { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 100_000 }
					: { input_tokens: 100_010, output_tokens: 1, input_tokens_details: { cached_tokens: 100_000 } };
			const item = { type: "message", id, role: "assistant", content: [{ type: "output_text", text: "ok" }] };
			const events =
				model === CLAUDE
					? [
							{ type: "message_start", message: { id, role: "assistant", model: model.id, content: [], usage } },
							{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
							{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
							{ type: "content_block_stop", index: 0 },
							{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
							{ type: "message_stop" },
						]
					: [
							{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
							{
								type: "response.content_part.added",
								output_index: 0,
								content_index: 0,
								part: { type: "output_text", text: "" },
							},
							{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
							{ type: "response.output_item.done", output_index: 0, item },
							{ type: "response.done", response: { id, status: "completed", output: [item], usage } },
						];
			return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		});
		await session.setActiveToolsByName(["read"]);
		await session.newSession();
		const turn = async (text: string) => {
			const index = bodies.length;
			await session.prompt(text);
			expect(bodies).toHaveLength(index + 1);
			return bodies[index]!;
		};
		return { session, turn };
	}

	function controls(body: typeof wireBody.infer) {
		return body.messages!.flatMap(message =>
			message.role === "system" && Array.isArray(message.content)
				? message.content.filter(block => block.type === "tool_addition" || block.type === "tool_removal")
				: [],
		);
	}

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
	] as const)("keeps the wire prefix until the user activates a background MCP tool (%s)", async (_, model) => {
		const { session, turn } = await startWire(model);
		const docs = mcpTool("docs");
		const warm = await turn("warm");
		await session.refreshMCPTools([docs]);
		const held = await turn("background");
		expect(JSON.stringify(held.tools)).toBe(JSON.stringify(warm.tools));
		expect(warm.tools.map(tool => tool.name)).not.toContain(docs.name);
		await session.refreshMCPTools([docs], { userServers: [{ name: "docs", signal: new AbortController().signal }] });
		const selected = await turn("selected");
		if (model === CLAUDE) {
			expect(JSON.stringify(held.system)).toBe(JSON.stringify(warm.system));
			expect(controls(held)).toEqual([]);
			expect(selected.tools).toContainEqual(expect.objectContaining({ name: docs.name, defer_loading: true }));
			expect(controls(selected)).toEqual([
				{ type: "tool_addition", tool: { type: "tool_reference", name: docs.name } },
			]);
		} else {
			expect(held.prompt_cache_key).toBe(warm.prompt_cache_key);
			expect(held.instructions).toBe(warm.instructions);
			expect(JSON.stringify(held.input!.slice(0, warm.input!.length))).toBe(JSON.stringify(warm.input));
			expect(held.input!.some(item => item.type === "additional_tools")).toBe(false);
			expect(selected.tools.map(tool => tool.name)).toContain(docs.name);
		}
	});

	it("sends Claude wire controls for MCP withdrawal and return while another addition is held", async () => {
		const { session, turn } = await startWire(CLAUDE);
		const docs = mcpTool("docs");
		const other = mcpTool("other");
		await session.refreshMCPTools([docs]);
		const warm = await turn("warm");
		expect(warm.tools.map(tool => tool.name)).toContain(docs.name);
		await session.refreshMCPTools([docs, other]);
		const held = await turn("background");
		await session.refreshMCPTools([other]);
		const withdrawn = await turn("withdrawn");
		await session.refreshMCPTools([docs, other]);
		const returned = await turn("returned");

		for (const body of [held, withdrawn, returned]) {
			expect(JSON.stringify(body.system)).toBe(JSON.stringify(warm.system));
			expect(JSON.stringify(body.tools)).toBe(JSON.stringify(warm.tools));
		}
		const tool = { type: "tool_reference", name: docs.name };
		const removal = { type: "tool_removal", tool };
		expect(controls(held)).toEqual([]);
		expect(controls(withdrawn)).toEqual([removal]);
		expect(controls(returned)).toEqual([removal, { type: "tool_addition", tool }]);
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
	] as const)("sends a byte-identical head after an edit while the cache is warm (%s)", async (_label, model) => {
		const { session, sent, edit } = await start(model);
		await edit(AFTER);
		await session.prompt("second");
		await session.prompt("third");

		expect(sent).toHaveLength(3);
		expect(sent[0]!.toolNames).not.toContain("find");
		expect(sent[1]).toEqual(sent[0]!);
		expect(sent[2]).toEqual(sent[0]!);
	});

	it("applies the edit once the cache expired", async () => {
		const { session, sent, edit } = await start();
		await edit(AFTER);
		setSystemTime(new Date(Date.now() + 2 * HOUR_MS));
		await session.prompt("second");
		await session.prompt("third");

		expectNewest(sent[1], sent[0]!);
		expect(sent[2]).toEqual(sent[1]!);
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
	] as const)("applies the edit at the next compaction (%s)", async (_label, model) => {
		const { session, sent, edit } = await start(model);
		for (let turn = 0; turn < 3; turn++) await session.prompt(`filler ${"words ".repeat(8_000)}`);
		await edit(AFTER);
		await session.compact();
		await session.prompt("after");

		expectNewest(sent.at(-1), sent[0]!);
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
	] as const)("applies the edit in a new session (%s)", async (_label, model) => {
		const { session, sent, edit } = await start(model);
		await edit(AFTER);
		await session.newSession();
		await session.prompt("fresh");

		expectNewest(sent.at(-1), sent[0]!);
	});

	it("applies the edit when the model changes", async () => {
		const { session, sent, edit } = await start();
		await edit(AFTER);
		await session.setModel(GPT);
		await session.prompt("second");

		expectNewest(sent.at(-1), sent[0]!);
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
		["GPT", GPT],
	] as const)("applies a tool switched on in the session itself at once (%s)", async (_label, model) => {
		const { session, settings, sent } = await start(model);
		cfgFindEnabled.override(settings, "on");
		await settle(session);
		await session.prompt("second");

		expect(sent[1]!.toolNames).toContain("find");
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
		["GPT", GPT],
	] as const)("refuses a tool switched off in the session itself without losing the cache (%s)", async (_l, model) => {
		const { session, settings, sent, edit } = await start(model);
		await edit({ ...BEFORE, find: { enabled: "on" } });
		await session.newSession();
		await session.prompt("with find");
		cfgFindEnabled.override(settings, "off");
		await settle(session);
		await session.prompt("without find");

		expect(session.getActiveToolNames()).not.toContain("find");
		expect(sent.at(-2)!.toolNames).toContain("find");
		expect(sent.at(-1)!.systemPrompt).toEqual(sent.at(-2)!.systemPrompt);
	});

	it("declares a tool switched on under one model when returning to another whose cache is warm", async () => {
		const { session, settings, sent } = await start(CODEX);
		await session.setModel(CLAUDE);
		await session.prompt("on Claude");
		cfgFindEnabled.override(settings, "on");
		await settle(session);
		await session.prompt("find on Claude");
		await session.setModel(CODEX);
		await session.prompt("back on Codex");

		expect(sent.at(-2)!.toolNames).toContain("find");
		expect(sent.at(-1)!.toolNames).toContain("find");
	});

	const mcpTool = (server: string): CustomTool => ({
		name: `mcp__${server}_lookup`,
		label: `${server}/lookup`,
		description: "lookup",
		parameters: type({}),
		mcpServerName: server,
		mcpToolName: "lookup",
		async execute() {
			return { content: [{ type: "text", text: "ok" }] };
		},
	});

	it("declares a server the user connected, also when its tools arrive later, but not one that connects by itself", async () => {
		const { session, sent, edit } = await start(CODEX);
		// Without bash there is no command transport: MCP tools are declared like any other.
		await session.setActiveToolsByName(["read"]);
		await session.newSession();
		await session.prompt("fresh");
		await session.refreshMCPTools([mcpTool("background")]);
		await session.prompt("second");
		expect(sent.at(-1)).toEqual(sent.at(-2)!);

		// The user connects `slow`; nothing has arrived yet, and unrelated held changes stay held.
		await edit(AFTER);
		const userServers = [{ name: "slow", signal: new AbortController().signal }];
		await session.refreshMCPTools([mcpTool("background")], { userServers });
		await session.prompt("third");
		expect(sent.at(-1)).toEqual(sent.at(-2)!);

		await session.refreshMCPTools([mcpTool("background"), mcpTool("slow")]);
		await session.prompt("fourth");
		expect(sent.at(-1)!.toolNames).toContain("mcp__slow_lookup");
	});

	it("keeps a selected MCP tool across a partial reload and declares it on a warm Codex head", async () => {
		const { session, sent } = await start(CODEX);
		await session.setActiveToolsByName(["read"]);
		await session.newSession();
		await session.prompt("fresh");
		await session.setModel(CLAUDE);
		await session.prompt("Claude warm");
		const userServers = [{ name: "docs", signal: new AbortController().signal }];
		await session.refreshMCPTools([mcpTool("docs")], { userServers });
		await session.prompt("selected on Claude");

		// A reload comes back before the server does: its tools are absent while it connects.
		await session.refreshMCPTools([], { connectingServers: ["docs"] });
		await session.refreshMCPTools([mcpTool("docs")]);
		await session.setModel(CODEX);
		await session.prompt("back on warm Codex");

		expect(sent.at(-1)!.toolNames).toContain("mcp__docs_lookup");
	});

	it("keeps a selected slow server through a reload when a fast server publishes first", async () => {
		const { session, sent } = await start(CODEX);
		await session.setActiveToolsByName(["read"]);
		await session.newSession();
		await session.prompt("fresh");
		await session.setModel(CLAUDE);
		await session.prompt("Claude warm");
		const userServers = [{ name: "docs", signal: new AbortController().signal }];
		await session.refreshMCPTools([mcpTool("docs")], { userServers });
		await session.prompt("selected on Claude");

		const fast = mcpTool("fast");
		const slow = mcpTool("docs");
		let status: Record<string, string> = { docs: "connected" };
		let current: CustomTool[] = [fast, slow];
		let onToolsChanged: ((tools: CustomTool[]) => Promise<void> | void) | undefined;
		const manager = {
			disconnectAll: vi.fn(async () => {
				status = { docs: "disconnected" };
			}),
			discoverAndConnect: vi.fn(async () => {
				status = { docs: "connecting" };
				current = [fast];
				await onToolsChanged?.(current);
				return {
					tools: current,
					errors: new Map<string, string>(),
					connectedServers: ["fast"],
					exaApiKeys: [],
				};
			}),
			getTools: vi.fn(() => current),
			getAllServerNames: vi.fn(() => ["docs"]),
			getConnectionStatus: vi.fn((name: string) => status[name] ?? "disconnected"),
			getConnectionAttempts: vi.fn((names: readonly string[]) =>
				names.filter(name => name === "docs").map(name => ({ name, signal: new AbortController().signal })),
			),
			setOnToolsChanged: vi.fn((handler: (tools: CustomTool[]) => Promise<void> | void) => {
				onToolsChanged = handler;
			}),
		} as unknown as MCPManager;
		manager.setOnToolsChanged(async tools => {
			await refreshOwnerMcpTools(manager, session, tools);
		});

		await reconnectMCPServers(manager, session, {});
		cfgFindEnabled.override(session.settings, "on");
		await settle(session);
		status = { docs: "connected" };
		current = [fast, slow];
		await onToolsChanged?.(current);
		await session.setModel(CODEX);
		await session.prompt("back on warm Codex");

		expect(sent.at(-1)!.toolNames).toContain("mcp__docs_lookup");
	});

	it("declares a user server revealed by removing the project server of the same name", async () => {
		const { session, sent } = await start(CODEX);
		await session.setActiveToolsByName(["read"]);
		await session.newSession();
		await session.prompt("fresh");
		const original = getProjectDir();
		const dir = kits[0]!.dir.path();
		try {
			setProjectDir(dir);
			await Bun.write(
				getMCPConfigPath("project", dir),
				JSON.stringify({ mcpServers: { docs: { command: "project-docs" } } }),
			);
			const manager = createMcpManagerStub({
				getServerConfig: name => (name === "docs" ? { type: "stdio", command: "user-docs" } : undefined),
				getConnectionAttempts: names => Array.from(names, name => ({ name, signal: new AbortController().signal })),
				getTools: () => [mcpTool("docs")],
			});
			const controller = new MCPCommandController(
				createInteractiveModeContext({
					session: { refreshMCPTools: session.refreshMCPTools.bind(session) },
					mcpManager: manager,
				}),
			);
			await controller.handle("/mcp remove docs --scope project");
			await session.prompt("after removal");
			expect(sent.at(-1)!.toolNames).toContain("mcp__docs_lookup");
		} finally {
			setProjectDir(original);
		}
	});

	it("keeps a selected tool when navigating back to an older Codex head", async () => {
		const { session, settings, sent } = await start(CODEX);
		const reply = session.sessionManager.getLeafId();
		if (!reply) throw new Error("missing first reply");
		cfgFindEnabled.override(settings, "on");
		await settle(session);
		await session.prompt("selected");
		await session.navigateTree(reply);
		await session.prompt("on the other branch");
		expect(sent[0]!.toolNames).not.toContain("find");
		expect(sent.at(-1)!.toolNames).toContain("find");
	});

	it("declares a user-enabled server when its automatic startup retry succeeds", async () => {
		const { session, sent } = await start(CODEX);
		await session.setActiveToolsByName(["read"]);
		await session.newSession();
		await session.prompt("fresh");
		const cwd = kits[0]!.dir.path();
		const manager = new MCPManager(cwd);
		manager.setOnToolsChanged(tools => session.refreshMCPTools(tools));
		vi.spyOn(mcpClient, "connectToServer").mockRejectedValueOnce(
			new mcpClient.MCPConnectionTimeoutError("slow", 100),
		);
		try {
			const args = [path.join(import.meta.dir, "fixtures/readiness-mcp.ts")];
			await applyMcpToggleRuntime({
				name: "slow",
				cwd,
				manager,
				session,
				enabled: true,
				loadConfigs: async () => ({
					configs: { slow: { command: process.execPath, args } },
					sources: {},
					exaApiKeys: [],
				}),
			});
			await manager.waitForPendingConnections();
			await settle(session);
			expect(session.getActiveToolNames()).toContain("mcp__slow_srv_marker");
			await session.prompt("after retry");
			expect(sent.at(-1)!.toolNames).toContain("mcp__slow_srv_marker");
		} finally {
			await manager.disconnectAll();
		}
	});

	it("keeps the warm head when a canceled enable is followed by a background connection of the same name", async () => {
		const { session, sent } = await start(CODEX);
		await session.setActiveToolsByName(["read"]);
		await session.newSession();
		await session.prompt("fresh");
		const cwd = kits[0]!.dir.path();
		const manager = new MCPManager(cwd);
		const toggle = { name: "slow", cwd, manager, session };
		const fixture = (file: string) => ({
			command: process.execPath,
			args: [path.join(import.meta.dir, "fixtures", file)],
		});
		manager.setOnToolsChanged(tools => session.refreshMCPTools(tools));
		try {
			await applyMcpToggleRuntime({
				...toggle,
				enabled: true,
				loadConfigs: async () => ({
					configs: { slow: fixture("hang-during-init-mcp.ts") },
					sources: {},
					exaApiKeys: [],
				}),
			});
			expect(manager.getConnectionStatus("slow")).toBe("connecting");
			await applyMcpToggleRuntime({ ...toggle, enabled: false });
			await manager.connectServers({ slow: fixture("readiness-mcp.ts") }, {}, undefined, 0);
			await settle(session);
			expect(session.getActiveToolNames()).toContain("mcp__slow_srv_marker");
			await session.prompt("after background connection");
			expect(sent.at(-1)).toEqual(sent.at(-2)!);
		} finally {
			await manager.disconnectAll();
		}
	});

	it("forgets a pending server when the transcript changes", async () => {
		const { session, sent } = await start(CODEX);
		await session.setActiveToolsByName(["read"]);
		await session.refreshMCPTools([], { userServers: [{ name: "slow", signal: new AbortController().signal }] });
		await session.newSession();
		await session.prompt("fresh");
		await session.refreshMCPTools([mcpTool("slow")]);
		await session.prompt("second");

		expect(sent.at(-1)).toEqual(sent.at(-2)!);
	});

	it("declares a tool switched off and on again to a warm model that never had it", async () => {
		const { session, settings, sent } = await start(CODEX);
		await session.setModel(CLAUDE);
		cfgFindEnabled.override(settings, "on");
		await settle(session);
		await session.prompt("on Claude");
		cfgFindEnabled.override(settings, "off");
		await settle(session);
		await session.prompt("without");
		cfgFindEnabled.override(settings, "on");
		await settle(session);
		await session.prompt("with again");
		await session.setModel(CODEX);
		await session.prompt("back on Codex");

		expect(sent.at(-1)!.toolNames).toContain("find");
	});

	it.each([
		["a changed security setting", { ...BEFORE, security: { enabled: true } }, true],
		["any other edit", AFTER, false],
	] as const)("resumes a warm session and applies at once only %s", async (_label, config, applied) => {
		const { sent, resume } = await start(CODEX);
		const resumed = await resume(config);
		await resumed.prompt("second");

		expect(sent).toHaveLength(2);
		if (applied) expect(sent[1]!.systemPrompt.join("\n")).toContain("security://");
		else expect(sent[1]).toEqual(sent[0]!);
	});

	it("declares a tool re-enabled after resuming with a different live roster", async () => {
		const { sent, resume } = await start(CODEX);
		const resumed = await resume({ ...BEFORE, find: { enabled: "on" } });
		await resumed.prompt("still held");
		expect(sent.at(-1)!.toolNames).not.toContain("find");
		cfgFindEnabled.override(resumed.settings, "off");
		await settle(resumed);
		cfgFindEnabled.override(resumed.settings, "on");
		await settle(resumed);
		await resumed.prompt("selected");
		expect(sent.at(-1)!.toolNames).toContain("find");
	});

	it.each([CODEX, bundled("openai", "gpt-5.4")])(
		"declares a selected tool on a second model restored from disk ($id)",
		async model => {
			const { session, sent, resume } = await start(model);
			await session.setModel(CLAUDE);
			await session.prompt("on Claude");
			const resumed = await resume(BEFORE, CLAUDE);
			cfgFindEnabled.override(resumed.settings, "on");
			await settle(resumed);
			await resumed.prompt("selected");
			await resumed.setModel(model);
			await resumed.prompt("back on the first model");
			expect(sent.at(-1)!.toolNames).toContain("find");
		},
	);
	it("resumes with security guidance when security changed after capture but before dispatch", async () => {
		const { session, sent, edit, resume } = await start(CODEX);
		const secured = { ...BEFORE, security: { enabled: true } };
		await session.newSession();
		session.agent.addBeforeModelCall(async () => {
			await edit(secured);
		});
		await session.prompt("gated");
		expect(sent.at(-1)!.systemPrompt.join("\n")).not.toContain("security://");
		const resumed = await resume(secured);
		await resumed.prompt("after restart");
		expect(sent.at(-1)!.systemPrompt.join("\n")).toContain("security://");
	});

	it("applies an edited security setting at once", async () => {
		const { session, sent, edit } = await start();
		await edit({ ...BEFORE, security: { enabled: true } });
		await session.prompt("second");

		expect(sent[1]!.systemPrompt.join("\n")).toContain("security://");
	});
});
