import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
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

	async function start(model: Model = CLAUDE) {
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
		await session.refreshMCPTools([mcpTool("background")], { userServers: ["slow"] });
		await session.prompt("third");
		expect(sent.at(-1)).toEqual(sent.at(-2)!);

		await session.refreshMCPTools([mcpTool("background"), mcpTool("slow")]);
		await session.prompt("fourth");
		expect(sent.at(-1)!.toolNames).toContain("mcp__slow_lookup");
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

	it("forgets a pending server when the transcript changes", async () => {
		const { session, sent } = await start(CODEX);
		await session.setActiveToolsByName(["read"]);
		await session.refreshMCPTools([], { userServers: ["slow"] });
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
	it("applies an edited security setting at once", async () => {
		const { session, sent, edit } = await start();
		await edit({ ...BEFORE, security: { enabled: true } });
		await session.prompt("second");

		expect(sent[1]!.systemPrompt.join("\n")).toContain("security://");
	});
});
