import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, type Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { reset as resetCapabilityCache } from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import {
	isMcpConnectionStatusEvent,
	MCP_CONNECTION_STATUS_EVENT_CHANNEL,
	type McpConnectionStatusEvent,
} from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import {
	BOUNDED_GUIDANCE_MODE,
	BOUNDED_GUIDANCE_TOOL_COUNT,
	CONTEXT_MODE_NO_INSTRUCTIONS_MODE,
	OVERSIZED_SCHEMA_MODE,
	SERVER_INSTRUCTIONS,
	TOOL_RESULT,
} from "./fixtures/instructions-mcp";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

// Contract: a deferred interactive (`hasUI`) session runs MCP discovery off the
// first-paint path; the later `refreshMCPTools` rebuild adds one bounded route
// section for every mounted MCP tool plus any server instructions.
const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "instructions-mcp.ts");
const MCP_TOOL_NAME = "mcp__instr_do_thing";
/** Route line for the fixture's backtick-named tool: escaped label, normalized mount path. */
const DO_THING_ROUTE = '- "do\\u0060thing" → `mcp__instr_do_thing`';
const MCP_ROUTE_SECTION = "## MCP Tool Commands";
const INSTRUCTIONS_SECTION = "## MCP Server Instructions";
const CONTEXT_MODE_ROUTE = '- "ctx_execute" → `mcp__context_mode_ctx_execute`';
const CONTEXT_MODE_MCP_TOOL_NAME = "mcp__context_mode_ctx_execute";
const USER_APPEND_MARKER = "USER_APPEND_SENTINEL_7d13f2: prefer Bun APIs over Node APIs.";
/** Fixture tools of the `peers` and `off` servers; their extra argv keeps the identical fixture command from deduplicating. */
const PEERS_TOOL_NAME = "mcp__peers_do_thing";
const OFF_TOOL_NAME = "mcp__off_do_thing";

/**
 * Polls `read` until `done` accepts its value or 12s elapse. Deferred discovery is
 * a real child-process handshake with no completion signal, so fake timers cannot drive it.
 */
async function eventually<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
	const deadline = Date.now() + 12_000;
	let value = read();
	while (!done(value) && Date.now() < deadline) {
		await Bun.sleep(10);
		value = read();
	}
	return value;
}

const server = (...args: string[]): MCPStdioServerConfig => ({
	type: "stdio",
	command: process.execPath,
	args: [FIXTURE_PATH, ...args],
});
const promptOf = (session: AgentSession) => session.systemPrompt.join("\n");
const textOf = (result: { content: { type: string; text?: string }[] } | undefined) =>
	result?.content.find(part => part.type === "text")?.text;
/** Every MCP command name `text` mentions, sorted. */
const mcpNamesIn = (text: string) => [...new Set(text.match(/mcp__\w+/g) ?? [])].sort();
/** What the model saw in one provider request: its system prompt and every text part. */
const requestText = (context: Context) =>
	[
		...(context.systemPrompt ?? []),
		...context.messages.flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
		),
	].join("\n");
/** MCP commands the session's bash dispatcher runs. */
const mountedMcpNames = (session: AgentSession) =>
	session
		.getToolCommandEntries()
		.map(entry => entry.name)
		.filter(name => name.startsWith("mcp__"))
		.sort();

/**
 * Runs one user turn whose first model reply calls `bash` once per command
 * `commandsFor` picks from the provider request; returns each command's output.
 */
async function runBash(
	session: AgentSession,
	commandsFor: (context: Context) => string[],
): Promise<Map<string, string | undefined>> {
	const ids = new Map<string, string>();
	const mock = createMockModel({
		responses: [
			context => ({
				content: commandsFor(context).map(command => {
					const id = `bash-${Snowflake.next()}`;
					ids.set(id, command);
					return { type: "toolCall" as const, id, name: "bash", arguments: { command } };
				}),
			}),
			{ content: ["done"] },
		],
	});
	session.agent.streamFn = mock.stream;
	await session.prompt("go");
	const outputs = new Map<string, string | undefined>();
	for (const message of session.agent.state.messages) {
		const command = message.role === "toolResult" ? ids.get(message.toolCallId) : undefined;
		if (command !== undefined && message.role === "toolResult") outputs.set(command, textOf(message));
	}
	return outputs;
}

describe("createAgentSession MCP server instructions (deferred UI)", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	// Discovery resolves user-level MCP config through the process-global agent
	// directory; redirect it and os.homedir() so only the fixture server spawns.
	let originalAgentDir: string;
	let isolatedHome: string;

	beforeAll(async () => {
		isolatedHome = path.join(os.tmpdir(), `pi-sdk-mcp-instr-home-${Snowflake.next()}`);
		const isolatedAgentDir = path.join(isolatedHome, ".omp", "agent");
		fs.mkdirSync(isolatedAgentDir, { recursive: true });
		originalAgentDir = getAgentDir();
		setAgentDir(isolatedAgentDir);
		authStorage = await AuthStorage.create(":memory:");
		// Turns stream from a mock model; prompt preflight still needs a key per provider.
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		// Release `<isolatedAgentDir>/models.db` so Windows can delete the isolated home.
		closeModelCache();
		setAgentDir(originalAgentDir);
		removeSyncWithRetries(isolatedHome);
	});

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-mcp-instr-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		spyOn(os, "homedir").mockReturnValue(isolatedHome);
		writeServers({ instr: server() });
	});

	afterEach(() => {
		removeSyncWithRetries(tempDir);
		mock.restore();
	});

	function writeServers(servers: Record<string, MCPStdioServerConfig & { instructions?: boolean }>) {
		fs.writeFileSync(path.join(tempDir, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
	}

	/**
	 * `settings` defaults to a zero startup window, which (without `hasUI`) waits for the
	 * fixture to connect during creation, so the first prompt already carries its state.
	 */
	async function withSession(
		options: Partial<CreateAgentSessionOptions>,
		run: (session: AgentSession) => Promise<void>,
	): Promise<void> {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(options.hasUI ? {} : { "mcp.startupTimeoutMs": 0 }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			enableMCP: true,
			...options,
		});
		try {
			await run(session);
		} finally {
			await session.dispose();
		}
	}

	/** Opens `sessionManager`'s transcript as an interactive session, collecting SDK event-bus MCP statuses. */
	async function withInteractiveSession(
		sessionManager: SessionManager,
		model: CreateAgentSessionOptions["model"],
		run: (session: AgentSession, mcpManager: MCPManager, events: McpConnectionStatusEvent[]) => Promise<void>,
	): Promise<void> {
		const events: McpConnectionStatusEvent[] = [];
		const eventBus = new EventBus();
		eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event => {
			if (isMcpConnectionStatusEvent(event)) events.push(event);
		});
		const { session, mcpManager } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated({}),
			model,
			enableMCP: true,
			hasUI: true,
			eventBus,
		});
		try {
			await run(session, mcpManager!, events);
		} finally {
			await session.dispose();
		}
	}
	const failuresIn = (events: McpConnectionStatusEvent[]) => events.filter(event => event.type === "failed");

	it("omits an opted-out server's instructions and the empty heading, and keeps its tools", async () => {
		writeServers({ instr: { ...server(), instructions: false } });
		await withSession({}, async session => {
			expect(promptOf(session)).not.toContain(SERVER_INSTRUCTIONS);
			expect(promptOf(session)).not.toContain(INSTRUCTIONS_SECTION);
			expect(textOf(await session.getToolByName(MCP_TOOL_NAME)?.execute("opted-out", {}))).toBe(TOOL_RESULT);
		});
	}, 20_000);

	it("keeps other servers' instructions when one server opts out", async () => {
		writeServers({ instr: { ...server(), instructions: false }, other: server("--other") });
		await withSession({}, async session => {
			const prompt = promptOf(session);
			expect(prompt).toContain(`### other\n${SERVER_INSTRUCTIONS}`);
			expect(prompt).not.toContain("### instr");
			expect(prompt.split(SERVER_INSTRUCTIONS)).toHaveLength(2);
		});
	}, 20_000);

	it("folds server instructions and routes into the prompt once deferred discovery connects", async () => {
		await withSession({ hasUI: true }, async session => {
			expect(promptOf(session)).not.toContain(SERVER_INSTRUCTIONS);
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(SERVER_INSTRUCTIONS) && text.includes(DO_THING_ROUTE),
			);
			expect(prompt).toContain(SERVER_INSTRUCTIONS);
			expect(prompt).toContain(DO_THING_ROUTE);
		});
	}, 20_000);

	it("keeps the user append prompt out of the MCP instructions section", async () => {
		await withSession({ appendSystemPrompt: USER_APPEND_MARKER }, async session => {
			const prompt = promptOf(session);
			const boundary = prompt.indexOf("\n## User Instructions\n\n");
			expect(boundary).toBeGreaterThan(prompt.indexOf(SERVER_INSTRUCTIONS));
			expect(prompt.slice(prompt.indexOf(INSTRUCTIONS_SECTION), boundary)).not.toContain(USER_APPEND_MARKER);
			expect(prompt.slice(boundary)).toContain(USER_APPEND_MARKER);
		});
	}, 20_000);

	it("renders a mounted Context Mode route when initialize omits instructions", async () => {
		writeServers({ "context-mode": server(CONTEXT_MODE_NO_INSTRUCTIONS_MODE) });
		await withSession({ hasUI: true }, async session => {
			expect(promptOf(session)).not.toContain(CONTEXT_MODE_ROUTE);
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(CONTEXT_MODE_ROUTE),
			);
			expect(prompt).toContain(CONTEXT_MODE_ROUTE);
			expect(session.getToolCommandEntries().map(entry => entry.name)).toContain(CONTEXT_MODE_MCP_TOOL_NAME);
			expect(session.getActiveToolNames()).not.toContain(CONTEXT_MODE_MCP_TOOL_NAME);
			expect(prompt.split(MCP_ROUTE_SECTION)).toHaveLength(2);
			expect(prompt).not.toContain(INSTRUCTIONS_SECTION);
		});
	}, 20_000);

	it("bounds mounted route guidance deterministically and lists the live command inventory", async () => {
		writeServers({ instr: server(BOUNDED_GUIDANCE_MODE) });
		await withSession({ hasUI: true }, async session => {
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(SERVER_INSTRUCTIONS) && text.includes(MCP_ROUTE_SECTION),
			);
			const lines = prompt.split("\n");
			const renderedMappings = lines.filter(line => line.startsWith('- "row_'));
			expect(renderedMappings).toHaveLength(64);
			expect(renderedMappings[0]).toBe('- "row_aa" → `mcp__instr_row_aa` — Bounded guidance fixture tool aa.');
			expect(renderedMappings[63]).toBe('- "row_cl" → `mcp__instr_row_cl` — Bounded guidance fixture tool cl.');
			expect(prompt).toContain("omitted");
			// The tool the bound omits still appears once, on its catalog line.
			const omittedLine = lines.find(
				line => line.includes("mcp__instr_row_cm") && line.includes("Bounded guidance fixture tool cm."),
			);
			expect(omittedLine).not.toContain("→");
			const mountedRows = session
				.getToolCommandEntries()
				.map(entry => entry.name)
				.filter(name => name.startsWith("mcp__instr_row_"));
			expect(mountedRows).toHaveLength(BOUNDED_GUIDANCE_TOOL_COUNT);
			const listings = (name: string) => lines.filter(line => line.includes(`\`${name}\``)).length;
			expect(mountedRows.filter(name => listings(name) !== 1)).toEqual([]);
		});
	}, 20_000);

	it.each([
		{ name: "inlined docs keep only the name mapping", mode: [], heading: true, route: DO_THING_ROUTE },
		{
			name: "docs overflowing the cap fall back to one route line with the summary",
			mode: [OVERSIZED_SCHEMA_MODE],
			heading: false,
			route: `${DO_THING_ROUTE} — Fixture tool returning a deterministic sentinel.`,
		},
	])(
		"inline command docs: $name",
		async ({ mode, heading, route }) => {
			writeServers({ instr: server(...mode) });
			const settings = Settings.isolated({ "tools.commandDocs": "inline", "mcp.startupTimeoutMs": 0 });
			await withSession({ settings }, async session => {
				const prompt = promptOf(session);
				expect(prompt.includes("## mcp__instr_do_thing")).toBe(heading);
				expect(prompt.split("\n")).toContain(route);
				if (!heading) expect(prompt.split("\n").filter(line => line.includes(MCP_TOOL_NAME))).toEqual([route]);
			});
		},
		20_000,
	);

	it("keeps deferred MCP tools top-level when the CLI list omits bash", async () => {
		await withSession({ hasUI: true, toolNames: ["read"] }, async session => {
			const activeNames = await eventually(
				() => session.getActiveToolNames(),
				names => names.includes(MCP_TOOL_NAME),
			);
			expect(activeNames).toContain("read");
			expect(activeNames).not.toContain("write");
			expect(activeNames).toContain(MCP_TOOL_NAME);
			expect(session.getToolCommandEntries()).toEqual([]);
			expect(textOf(await session.getToolByName(MCP_TOOL_NAME)?.execute("deferred", {}))).toBe(TOOL_RESULT);
		});
	}, 20_000);

	it("keeps an explicitly requested deferred MCP tool top-level after connection", async () => {
		await withSession({ hasUI: true, toolNames: ["read", MCP_TOOL_NAME] }, async session => {
			const activeNames = await eventually(
				() => session.getActiveToolNames(),
				names => names.includes(MCP_TOOL_NAME),
			);
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(SERVER_INSTRUCTIONS),
			);
			expect(activeNames).toContain(MCP_TOOL_NAME);
			expect(session.getToolCommandEntries().map(entry => entry.name)).not.toContain(MCP_TOOL_NAME);
			expect(prompt).toContain(INSTRUCTIONS_SECTION);
			expect(prompt).toContain(SERVER_INSTRUCTIONS);
			expect(prompt).not.toContain(MCP_ROUTE_SECTION);
		});
	}, 20_000);

	it("mounts deferred tools when an explicit session includes bash", async () => {
		await withSession({ hasUI: true, toolNames: ["bash"] }, async session => {
			const mountedNames = await eventually(
				() => session.getToolCommandEntries().map(entry => entry.name),
				names => names.includes(MCP_TOOL_NAME),
			);
			expect(session.getActiveToolNames()).not.toContain("read");
			expect(session.getActiveToolNames()).not.toContain(MCP_TOOL_NAME);
			expect(mountedNames).toContain(MCP_TOOL_NAME);
		});
	}, 20_000);

	// Regression for #15705: connection order varies; the section must not follow
	// it, or every reorder rewrites the provider prompt cache.
	it("renders server instructions in name order regardless of connection order", async () => {
		const renderSection = async (connectOrder: string[]): Promise<string> => {
			const manager = new MCPManager(tempDir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
			let section = "";
			try {
				for (const name of connectOrder) await manager.connectServers({ [name]: server() }, {}, undefined, 0);
				await withSession({ settings: Settings.isolated({}), mcpManager: manager }, async session => {
					section = promptOf(session).slice(promptOf(session).indexOf(INSTRUCTIONS_SECTION));
				});
			} finally {
				await manager.disconnectAll();
			}
			return section;
		};

		const lateAlpha = await renderSection(["zeta", "alpha"]);
		expect(lateAlpha.indexOf("### alpha\n")).toBeGreaterThan(-1);
		expect(lateAlpha.indexOf("### alpha\n")).toBeLessThan(lateAlpha.indexOf("### zeta\n"));
		expect(await renderSection(["alpha", "zeta"])).toBe(lateAlpha);
	}, 30_000);

	// Regression for #16882: ACP sessions run with `enableMCP: false` and keep client
	// servers in a host-owned manager whose instructions reach the prompt via the host source.
	it("renders instructions from a host-owned manager when the session has no MCP of its own", async () => {
		const manager = new MCPManager(tempDir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		try {
			await withSession({ settings: Settings.isolated({}), enableMCP: false }, async session => {
				session.setMcpServerInstructionsSource(() => manager.getServerInstructions());
				await manager.connectServers({ demo: server() }, {}, undefined, 0);
				await session.refreshMCPTools(manager.getTools());
				expect(promptOf(session)).toContain(INSTRUCTIONS_SECTION);
				expect(promptOf(session)).toContain(`### demo\n${SERVER_INSTRUCTIONS}`);

				await manager.disconnectAll();
				await session.refreshMCPTools([]);
				expect(promptOf(session)).not.toContain(SERVER_INSTRUCTIONS);
			});
		} finally {
			await manager.disconnectAll();
		}
	}, 20_000);

	// A server that cannot mount reports one failure. A filtered server contributes neither a route nor a failure.
	it.each([
		{ label: "openai", model: getBundledModel("openai", "gpt-4o-mini") },
		// Prefix-bound: a resumed transcript keeps its prompt unless a rebuild reproduces it.
		{ label: "anthropic", model: getBundledModel("anthropic", "claude-opus-5-5") },
	])(
		"advertises only dispatchable MCP routes after discovery on resume ($label)",
		async ({ model }) => {
			const sessionDir = path.join(tempDir, "sessions");
			writeServers({ instr: server(), peers: server("--peers"), off: server("--off") });
			let sessionFile: string | undefined;
			await withInteractiveSession(SessionManager.create(tempDir, sessionDir), model, async session => {
				await eventually(
					() => mcpNamesIn(promptOf(session)),
					names => names.length === 3,
				);
				const outputs = await runBash(session, () => [PEERS_TOOL_NAME, OFF_TOOL_NAME]);
				expect(outputs.get(PEERS_TOOL_NAME)).toContain(TOOL_RESULT);
				expect(outputs.get(OFF_TOOL_NAME)).toContain(TOOL_RESULT);
				sessionFile = session.sessionManager.getSessionFile();
			});

			writeServers({
				instr: server(),
				peers: { type: "stdio", command: path.join(tempDir, "missing-mcp-server") },
				off: { ...server("--off"), enabled: false },
			});
			// A resumed CLI is a new process: no cached read of the edited config survives it.
			resetCapabilityCache();
			await withInteractiveSession(
				await SessionManager.open(sessionFile!, sessionDir),
				model,
				async (session, _mcpManager, events) => {
					await eventually(
						() => events,
						() => failuresIn(events).length > 0 && events.some(event => event.type === "connected"),
					);
					let advertised: string[] = [];
					const outputs = await runBash(session, context => {
						advertised = mcpNamesIn(requestText(context));
						return [...advertised, PEERS_TOOL_NAME];
					});
					expect(advertised).toEqual([MCP_TOOL_NAME]);
					expect(mountedMcpNames(session)).toEqual(advertised);
					expect(outputs.get(MCP_TOOL_NAME)).toContain(TOOL_RESULT);
					expect(outputs.get(PEERS_TOOL_NAME)).not.toContain(TOOL_RESULT);
					expect(failuresIn(events)).toEqual([expect.objectContaining({ serverName: "peers" })]);
					expect(events.filter(event => event.type === "connected")).toEqual([
						{ type: "connected", serverName: "instr" },
					]);
					expect(JSON.stringify(events)).not.toContain('"off"');
				},
			);
		},
		30_000,
	);

	// The host can serve a stored catalog without starting the upstream.
	it("withdraws a stored-catalog mount whose server cannot start and remounts it on restart", async () => {
		const sessionDir = path.join(tempDir, "sessions");
		// The config stays the same in both runs; only the program it runs breaks.
		const peersScript = path.join(tempDir, "peers-server.ts");
		fs.copyFileSync(FIXTURE_PATH, peersScript);
		const extra = "mcp__peers_extra";
		writeServers({
			instr: server(),
			peers: { type: "stdio", command: process.execPath, args: [peersScript, "--two-tools"] },
		});
		const model = getBundledModel("openai", "gpt-4o-mini");
		let sessionFile: string | undefined;
		await withInteractiveSession(
			SessionManager.create(tempDir, sessionDir),
			model,
			async (session, mcpManager, events) => {
				await eventually(
					() => mountedMcpNames(session),
					names => names.length === 3,
				);
				expect((await runBash(session, () => [PEERS_TOOL_NAME])).get(PEERS_TOOL_NAME)).toContain(TOOL_RESULT);
				// The server answered, so its exit keeps the mount and the next call starts it again.
				process.kill(mcpManager.getServerRuntime("peers")!.pid!);
				await eventually(
					() => mcpManager.getServerRuntime("peers")?.state,
					state => state === "failed",
				);
				expect((await runBash(session, () => [PEERS_TOOL_NAME])).get(PEERS_TOOL_NAME)).toContain(TOOL_RESULT);
				expect(failuresIn(events)).toEqual([]);
				sessionFile = session.sessionManager.getSessionFile();
			},
		);

		fs.writeFileSync(peersScript, "process.exit(1);\n");
		await withInteractiveSession(
			await SessionManager.open(sessionFile!, sessionDir),
			model,
			async (session, mcpManager, events) => {
				// Until a start fails, the stored catalog's mount stands.
				await eventually(
					() => mountedMcpNames(session),
					names => names.length === 3,
				);
				expect(mountedMcpNames(session)).toContain(extra);
				await session.setActiveToolsByName(session.getEnabledToolNames().filter(name => name !== extra));
				expect(mountedMcpNames(session)).toEqual([MCP_TOOL_NAME, PEERS_TOOL_NAME]);
				expect(failuresIn(events)).toEqual([]);
				expect((await runBash(session, () => [PEERS_TOOL_NAME])).get(PEERS_TOOL_NAME)).not.toContain(TOOL_RESULT);
				await eventually(
					() => mountedMcpNames(session),
					names => names.length === 1,
				);
				expect(mountedMcpNames(session)).toEqual([MCP_TOOL_NAME]);
				expect(mcpManager.getServerInstructions().has("peers")).toBe(false);
				expect(failuresIn(events)).toEqual([
					{
						type: "failed",
						serverName: "peers",
						error: "MCP server failed to start",
						sourcePath: path.join(tempDir, ".mcp.json"),
					},
				]);
				// Retrying reaches no command and reports nothing more; the healthy mount still runs.
				const retried = await runBash(session, () => [PEERS_TOOL_NAME, MCP_TOOL_NAME]);
				expect(retried.get(PEERS_TOOL_NAME)).not.toContain(TOOL_RESULT);
				expect(retried.get(MCP_TOOL_NAME)).toContain(TOOL_RESULT);
				expect(failuresIn(events)).toHaveLength(1);

				// A host move takes a new attachment to the same stored catalog, without a restart.
				const link = mcpManager.getConnection("peers")!.transport;
				if (!(link instanceof HostLink)) throw new Error("Missing host link");
				spyOn(link, "hostMoved").mockResolvedValueOnce(true);
				await expect(mcpManager.restartServer("peers")).rejects.toThrow(/Failed to restart MCP server/);
				expect(mcpManager.getConnectionStatus("peers")).toBe("disconnected");
				expect(mcpManager.getServerInstructions().has("peers")).toBe(false);
				expect(mountedMcpNames(session)).toEqual([MCP_TOOL_NAME]);
				expect(events.at(-1)).toMatchObject({ type: "failed", serverName: "peers" });
				// A restart on the same host must not restore the commands either.
				await expect(mcpManager.restartServer("peers")).rejects.toThrow(/Failed to restart MCP server/);
				expect(mountedMcpNames(session)).toEqual([MCP_TOOL_NAME]);

				fs.copyFileSync(FIXTURE_PATH, peersScript);
				await mcpManager.restartServer("peers");
				expect(events.at(-1)).toEqual({ type: "connected", serverName: "peers" });
				expect(mcpManager.getTools().map(tool => tool.name)).toContain(extra);
				expect(session.getEnabledToolNames()).not.toContain(extra);
				expect(mountedMcpNames(session)).toEqual([MCP_TOOL_NAME, PEERS_TOOL_NAME]);
				expect(mcpManager.getServerInstructions().has("peers")).toBe(true);
				expect((await runBash(session, () => [PEERS_TOOL_NAME])).get(PEERS_TOOL_NAME)).toContain(TOOL_RESULT);
			},
		);
	}, 30_000);
});
