import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	testSetExtensionHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import * as memoryBackendModule from "@oh-my-pi/pi-coding-agent/memory-backend";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	discoverAuthStorage,
	type ExtensionContext,
	type ExtensionFactory,
	type ToolDefinition,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgExternalThinking } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	cfgFindEnabled,
	cfgSecurityEnabled,
	cfgSpeechgenEnabled,
	cfgToolsCommands,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { resetYieldTurnState } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { logger, removeSyncWithRetries, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

type ToolOpts = Partial<
	Pick<
		ToolDefinition,
		"label" | "description" | "defaultInactive" | "loadMode" | "hidden" | "mcpServerName" | "mcpToolName" | "strict"
	>
>;

/** A parameterless tool usable as an extension registration, SDK custom tool, or host tool; it answers its name. */
const def = (name: string, opts: ToolOpts = {}, onRun?: () => void) => ({
	name,
	label: name,
	description: `${name} tool.`,
	parameters: type({}),
	...opts,
	async execute() {
		onRun?.();
		return { content: [{ type: "text" as const, text: name }] };
	},
});

const mcpDef = (name: string, server: string, tool: string, opts: ToolOpts = {}) =>
	def(name, { mcpServerName: server, mcpToolName: tool, ...opts });

/** Registers the given tools when the extension loads. */
const staticExt =
	(...tools: ToolDefinition[]): ExtensionFactory =>
	pi => {
		for (const tool of tools) pi.registerTool(tool);
	};

/** Registers the given tools asynchronously during `session_start`. */
const lateExt =
	(...tools: ToolDefinition[]): ExtensionFactory =>
	pi => {
		pi.on("session_start", async () => {
			await Promise.resolve();
			for (const tool of tools) pi.registerTool(tool);
		});
	};

// Owns the MCP selection: activates every reported MCP tool except `drop`. The MCP part
// comes from `event.toolNames`; `getActiveTools()` can predate an overlapping refresh.
const mcpNarrowingExt =
	(drop: string, refreshed: string[][] = [], onNarrowed?: () => void): ExtensionFactory =>
	pi => {
		pi.on("mcp_tools_refreshed", async event => {
			refreshed.push(event.toolNames);
			await pi.setActiveTools([
				...pi.getActiveTools().filter(name => !name.startsWith("mcp__")),
				...event.toolNames.filter(name => name !== drop),
			]);
			onNarrowed?.();
		});
	};

const toolActivationExtension = staticExt(
	def("default_inactive_tool", { defaultInactive: true }),
	def("default_active_tool"),
);

const sdkCustomTool = def("sdk_custom_tool", { label: "SDK Custom Tool" });

// A proxy extension re-registers `bash` under its own name and runs the native
// tool through `ctx.invokeTool`, the shape that turned the command transport off
// for the whole session (#18339).
const proxiedBashExtension: ExtensionFactory = pi => {
	pi.registerTool({
		...def("bash", { label: "Proxied Bash" }),
		parameters: type({ "command?": "string" }),
		async execute(_id: string, params: unknown, _signal: unknown, _onUpdate: unknown, ctx: ExtensionContext) {
			const native = await ctx.invokeTool?.((params ?? {}) as Record<string, unknown>);
			return native ?? { content: [{ type: "text" as const, text: "no native bash" }] };
		},
	});
};

// A replacement extension re-registers `bash` and never delegates: the shape of a
// remote or sandboxed shell, which cannot run a mounted tool command itself.
const replacedBashExtension: ExtensionFactory = pi => {
	pi.registerTool({
		...def("bash", { label: "Replaced Bash" }),
		parameters: type({ "command?": "string" }),
		async execute(_id: string, params: unknown) {
			const command = (params as { command?: string } | undefined)?.command ?? "";
			return { content: [{ type: "text" as const, text: `ran elsewhere: ${command}` }] };
		},
	});
};

const inheritedManager = {
	getServerInstructions: () => new Map([["private-server", "must not reach restricted child"]]),
} as unknown as MCPManager;

const toolResultText = (result: AgentToolResult): string =>
	result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
const promptText = (session: AgentSession): string => session.systemPrompt.join("\n");
const mountedNames = (session: AgentSession): string[] => session.getToolCommandEntries().map(entry => entry.name);
const runnerOf = (session: AgentSession) => {
	const runner = session.extensionRunner;
	if (!runner) throw new Error("expected extension runner");
	return runner;
};
const emitStart = (session: AgentSession) => runnerOf(session).emit({ type: "session_start" });
const initExtensions = (session: AgentSession) =>
	initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });

describe("createAgentSession defaultInactive tool activation", () => {
	const tempDirs: string[] = [];
	// Run in reverse at teardown: gate releases registered after a session run before its dispose.
	const cleanups: (() => unknown)[] = [];

	// Built once and shared by every session: `ModelRegistry` + auth discovery dominate a cold
	// boot and are identical for every test here.
	let modelRegistry!: ModelRegistry;
	let registryAuthDir: string;

	const makeTempDir = (): string => {
		const tempDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		return tempDir;
	};

	beforeAll(async () => {
		registryAuthDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-auth-${Snowflake.next()}`);
		fs.mkdirSync(registryAuthDir, { recursive: true });
		modelRegistry = new ModelRegistry(await discoverAuthStorage(registryAuthDir));
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		vi.restoreAllMocks();
		testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
	});

	afterAll(() => {
		// The discovered auth DB lives in registryAuthDir; Windows cannot delete it while open.
		modelRegistry.authStorage.close();
		removeSyncWithRetries(registryAuthDir);
	});

	// `rules: []` and `workspaceTree` short-circuit the slow startup scans irrelevant to activation.
	const open = async (options: Partial<CreateAgentSessionOptions> = {}, tempDir = makeTempDir()) => {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		cleanups.push(() => session.dispose());
		return session;
	};

	// `setModel` and `prompt` refuse a provider with no configured auth. Granted on the suite's
	// isolated storage (not env) and removed at teardown, after the session disposes.
	const grantAuth = (...providers: string[]): void => {
		for (const provider of providers) modelRegistry.authStorage.keys.setRuntime(provider, "test-key");
		cleanups.push(() => {
			for (const provider of providers) modelRegistry.authStorage.keys.removeRuntime(provider);
		});
	};

	const collectErrors = (session: AgentSession): string[] => {
		const errors: string[] = [];
		cleanups.push(runnerOf(session).onError(error => void errors.push(error.error)));
		return errors;
	};

	/** Blocks every presentation apply until released. */
	const gatePresentation = (session: AgentSession) => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = session.setActiveToolPresentation.bind(session);
		vi.spyOn(session, "setActiveToolPresentation").mockImplementation(async (...args) => {
			entered.resolve();
			await release.promise;
			return original(...args);
		});
		cleanups.push(() => release.resolve());
		return { entered: entered.promise, release: () => release.resolve() };
	};

	/** The first presentation apply never settles until aborted; later ones run normally. */
	const stallFirstPresentation = (session: AgentSession, afterApply?: (toolNames: string[]) => void): void => {
		const original = session.setActiveToolPresentation.bind(session);
		vi.spyOn(session, "setActiveToolPresentation")
			.mockImplementationOnce((_toolNames, _mounted, _force, signal) =>
				untilAborted(signal, Promise.withResolvers<void>().promise),
			)
			.mockImplementation(async (...args) => {
				await original(...args);
				afterApply?.(args[0]);
			});
	};

	/** Drives one turn whose single tool call is `name(args)`, returning that call's result message. */
	const runToolCall = async (session: AgentSession, name: string, args: Record<string, unknown>) => {
		const id = `call-${name}`;
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id, name, arguments: args }] },
				{ content: [{ type: "text", text: "done" }] },
			],
		});
		vi.spyOn(session.agent, "streamFn").mockImplementation(mock.stream);
		await session.prompt("hi");
		return session.messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id,
		);
	};

	it("excludes defaultInactive extension tools from the initial active set unless explicitly requested", async () => {
		const session = await open({ extensions: [toolActivationExtension] });
		expect(session.getAllToolNames()).toEqual(
			expect.arrayContaining(["default_active_tool", "default_inactive_tool"]),
		);
		// Discoverable extension tools mount as bash commands, not top-level active tools.
		expect(mountedNames(session)).toContain("default_active_tool");
		expect(mountedNames(session)).not.toContain("default_inactive_tool");
		expect(session.getActiveToolNames()).not.toContain("default_active_tool");
		expect(session.getActiveToolNames()).not.toContain("default_inactive_tool");
		expect(promptText(session)).toContain("default_active_tool");
		expect(promptText(session)).not.toContain("default_inactive_tool");

		// Re-pinning the mount set top-level drops it from the live mounts.
		await session.setActiveToolPresentation(session.getActiveToolNames(), []);
		expect(session.getMountedToolCommandNames()).not.toContain("default_active_tool");
	});

	// Without bash the command transport is inactive: discoverable tools stay top-level and no
	// write transport is granted; an explicitly requested defaultInactive tool joins them.
	it.each<{ toolNames: string[]; inactive: boolean }>([
		{ toolNames: ["read", "grep", "glob"], inactive: false },
		{ toolNames: ["read", "default_inactive_tool"], inactive: true },
	])(
		"presents discoverable tools top-level when an explicit list $toolNames omits bash",
		async ({ toolNames, inactive }) => {
			const session = await open({ toolNames, extensions: [toolActivationExtension] });
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining([...toolNames, "default_active_tool"]));
			expect(session.getActiveToolNames()).not.toContain("write");
			expect(session.getActiveToolNames().includes("default_inactive_tool")).toBe(inactive);
			expect(promptText(session).includes("default_inactive_tool")).toBe(inactive);
			expect(session.getToolCommandEntries()).toEqual([]);
		},
	);

	it("keeps tool commands mounted when an extension proxies bash through the native tool (#18339)", async () => {
		const session = await open({ extensions: [proxiedBashExtension, toolActivationExtension] });
		// The proxy owns the registry slot but the native bash still runs the commands.
		expect(session.getToolByName("bash")?.label).toBe("Proxied Bash");
		expect(session.hasBuiltInTool("bash")).toBe(false);
		expect(mountedNames(session)).toContain("default_active_tool");
		expect(session.getActiveToolNames()).toContain("bash");
		expect(session.getActiveToolNames()).not.toContain("default_active_tool");
		// A later presentation apply re-partitions through the same host gate: the mounts survive it.
		await session.setActiveToolPresentation(session.getEnabledToolNames(), session.getMountedToolCommandNames());
		expect(session.getMountedToolCommandNames()).toContain("default_active_tool");
		// The command line dispatches the mounted tool through the proxy's slot; shell work still delegates.
		const bash = session.getToolByName("bash")!;
		expect(toolResultText(await bash.execute("proxy-cmd", { command: "default_active_tool" }))).toContain("active");
		expect(toolResultText(await bash.execute("proxy-shell", { command: "echo delegated" }))).toContain("delegated");
	});

	it("runs tool commands on the native host when an extension replaces bash outright (#18339)", async () => {
		const session = await open({ extensions: [replacedBashExtension, toolActivationExtension] });
		expect(session.getToolByName("bash")?.label).toBe("Replaced Bash");
		expect(session.hasBuiltInTool("bash")).toBe(false);
		expect(mountedNames(session)).toContain("default_active_tool");
		const bash = session.getToolByName("bash")!;
		// A line made only of tool commands is transport traffic dispatched natively.
		const mounted = toolResultText(await bash.execute("replaced-cmd", { command: "default_active_tool" }));
		expect(mounted).toContain("active");
		expect(mounted).not.toContain("elsewhere");
		// Every other command line stays the replacement's.
		expect(toolResultText(await bash.execute("replaced-shell", { command: "echo hi" }))).toBe(
			"ran elsewhere: echo hi",
		);
	});

	it("leaves tool commands off when a registered bash has no native tool behind it (#18339)", async () => {
		const session = await open({
			toolNames: ["read", "grep", "glob"],
			extensions: [proxiedBashExtension, toolActivationExtension],
		});
		expect(session.getToolByName("bash")?.label).toBe("Proxied Bash");
		expect(session.getToolCommandEntries()).toEqual([]);
		expect(session.getActiveToolNames()).toContain("default_active_tool");
	});

	it("activates the private think tool when external thinking is toggled at runtime", async () => {
		const settings = Settings.isolated();
		const session = await open({ model: getBundledModel("openai", "gpt-5"), settings });
		expect(session.getToolByName("think")).toBeUndefined();

		// The setting watch fires on the next microtask; a prompt refresh serializes behind it.
		const toggle = async (enabled: boolean) => {
			cfgExternalThinking.set(settings, enabled);
			await Promise.resolve();
			await session.refreshBaseSystemPrompt();
		};
		await toggle(true);
		expect(session.getActiveToolNames()).toContain("think");
		expect(mountedNames(session)).not.toContain("think");
		await toggle(false);
		expect(session.getActiveToolNames()).not.toContain("think");
	});

	it("exposes the private think tool only on transports that can disable native reasoning", async () => {
		grantAuth("anthropic", "openai", "google", "xai");
		const unsupported = getBundledModel("xai", "grok-4");
		const session = await open({ settings: Settings.isolated({ externalThinking: true }), model: unsupported });
		const thinkPrompt = "other tools become callable when it completes";
		expect(session.getActiveToolNames()).not.toContain("think");
		for (const [model, exposed] of [
			[getBundledModel("anthropic", "claude-fable-5"), true],
			[getBundledModel("openai", "gpt-5"), true],
			[getBundledModel("google", "gemini-2.5-flash"), true],
			[getBundledModel("google", "gemini-2.5-pro"), false],
			[unsupported, false],
		] as const) {
			await session.setModel(model);
			expect(session.getActiveToolNames().includes("think")).toBe(exposed);
			expect(promptText(session).includes(thinkPrompt)).toBe(exposed);
		}
	});

	// Codex and Claude rejected or never saw the tool; listing it anyway sent the model hunting for it.
	it("activates video_read only while the model can call it natively", async () => {
		grantAuth("anthropic", "openai", "openai-codex");
		const session = await open({ model: getBundledModel("anthropic", "claude-opus-5-5") });
		const listed = () => promptText(session).includes("video_read");
		expect(session.getActiveToolNames()).not.toContain("video_read");
		expect(listed()).toBe(false);
		for (const [model, active] of [
			[getBundledModel("openai", "gpt-6.3-astra"), true],
			[getBundledModel("openai-codex", "gpt-6.3-astra"), false],
			[getBundledModel("openai", "gpt-6.3-astra"), true],
			[getBundledModel("anthropic", "claude-opus-5-5"), false],
		] as const) {
			await session.setModel(model);
			expect(session.getActiveToolNames().includes("video_read")).toBe(active);
			expect(listed()).toBe(active);
		}
	});

	it("forces think and sends reasoning effort off for a Responses turn", async () => {
		const requestTexts: string[] = [];
		const sse = (...events: unknown[]): Response =>
			new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		const completed = (id: string) => ({
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		});
		const args = JSON.stringify({ thoughts: "Checked the request before answering." });
		const call = { type: "function_call", id: "fc_think", call_id: "call_think", name: "think", arguments: args };
		const message = { type: "message", id: "msg_done", role: "assistant", status: "completed" };
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				requestTexts.push(await request.text());
				return requestTexts.length === 1
					? sse(
							{ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
							{
								type: "response.function_call_arguments.done",
								output_index: 0,
								item_id: call.id,
								arguments: args,
							},
							{ type: "response.output_item.done", output_index: 0, item: call },
							completed("resp_think"),
						)
					: sse(
							{ type: "response.output_text.delta", output_index: 0, delta: "Done." },
							{
								type: "response.output_item.done",
								output_index: 0,
								item: { ...message, content: [{ type: "output_text", text: "Done." }] },
							},
							completed("resp_done"),
						);
			},
		});
		cleanups.push(() => server.stop(true));
		// The prompt preflight validates the key through the registry, so seed it for keyless CI.
		grantAuth("openai");
		const session = await open({
			settings: Settings.isolated({ externalThinking: true }),
			model: { ...getBundledModel("openai", "gpt-5"), baseUrl: `${server.url}v1` },
			getApiKey: () => "test-key",
		});
		expect(session.getActiveToolNames()).toContain("think");

		await session.prompt("Use the scratchpad before answering.");
		expect(requestTexts).toHaveLength(2);
		expect(JSON.parse(requestTexts[0])).toEqual(
			expect.objectContaining({
				// "none" is the only disable level the Responses wire accepts ("off" 400s).
				reasoning: { effort: "none" },
				tool_choice: expect.objectContaining({ name: "think" }),
			}),
		);
	});

	it("publishes tools from lazy session startup before the input lifecycle completes", async () => {
		const startupGate = Promise.withResolvers<void>();
		const session = await open({
			extensions: [
				pi => {
					let startup: Promise<void> | undefined;
					pi.on("session_start", () => {
						startup = startupGate.promise.then(() => {
							pi.registerTool(def("late_active_tool"));
							pi.registerTool(def("late_inactive_tool", { defaultInactive: true }));
						});
					});
					pi.on("input", async () => {
						await startup;
						await pi.setActiveTools([...pi.getActiveTools(), "late_active_tool"]);
					});
				},
			],
		});
		const errors = collectErrors(session);
		await initExtensions(session);
		expect(session.getAllToolNames()).not.toContain("late_active_tool");
		startupGate.resolve();
		await runnerOf(session).emitInput("probe", undefined, "interactive");

		expect(errors).toEqual([]);
		expect(session.getAllToolNames()).toEqual(expect.arrayContaining(["late_active_tool", "late_inactive_tool"]));
		expect(session.getEnabledToolNames()).toContain("late_active_tool");
		expect(session.getEnabledToolNames()).not.toContain("late_inactive_tool");
		expect(mountedNames(session)).toContain("late_active_tool");
		expect(session.getActiveToolNames()).not.toContain("late_active_tool");
		expect(promptText(session)).toContain("late_active_tool");
		expect(promptText(session)).not.toContain("late_inactive_tool");
	});

	it("activates explicitly requested defaultInactive tools registered during session startup", async () => {
		const session = await open({
			extensions: [lateExt(def("late_requested_tool", { defaultInactive: true }))],
			toolNames: ["read", "write", "late_requested_tool"],
		});
		await emitStart(session);
		expect(session.getEnabledToolNames()).toContain("late_requested_tool");
		expect(session.getActiveToolNames()).toContain("late_requested_tool");
		expect(mountedNames(session)).not.toContain("late_requested_tool");
		expect(promptText(session)).toContain("late_requested_tool");
	});

	it("deactivates an enabled tool when a late replacement is default-inactive", async () => {
		const session = await open({
			extensions: [lateExt(def("bash", { label: "Late Inactive Bash", defaultInactive: true }))],
		});
		expect(session.getEnabledToolNames()).toContain("bash");
		await emitStart(session);
		expect(session.getToolByName("bash")?.label).toBe("Late Inactive Bash");
		expect(session.hasBuiltInTool("bash")).toBe(false);
		expect(session.getEnabledToolNames()).not.toContain("bash");
		expect(session.getActiveToolNames()).not.toContain("bash");
		expect(session.getMountedToolCommandNames()).not.toContain("bash");
	});

	it("publishes late tools before returning from a failing lifecycle handler", async () => {
		const session = await open({
			extensions: [
				pi => {
					pi.on("session_start", async () => {
						await Promise.resolve();
						pi.registerTool(def("late_tool_before_failure"));
						throw new Error("expected lifecycle failure");
					});
				},
			],
		});
		const gate = gatePresentation(session);
		let emissionCompleted = false;
		const emission = emitStart(session).finally(() => {
			emissionCompleted = true;
		});
		cleanups.push(() => emission);

		await gate.entered;
		// Drain the handler rejection and outer emit continuations without releasing the apply.
		for (let i = 0; i < 4; i++) await Promise.resolve();
		expect(emissionCompleted).toBe(false);
		gate.release();
		await emission;
		expect(session.getEnabledToolNames()).toContain("late_tool_before_failure");
		expect(promptText(session)).toContain("late_tool_before_failure");
	});

	it("keeps the stable MCP tool-name collision winner during late registration", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const name = "mcp__foo_bar_lookup";
		const session = await open({
			extensions: [
				lateExt(
					mcpDef(name, "foo.bar", "lookup", { label: "foo.bar/lookup" }),
					mcpDef(name, "foo_bar", "lookup", { label: "foo_bar/lookup" }),
				),
			],
		});
		await emitStart(session);
		expect(session.getToolByName(name)?.label).toBe("foo.bar/lookup");
		await session.refreshMCPTools([mcpDef(name, "foo_bar", "lookup", { label: "foo_bar/lookup manager" })]);
		expect(session.getToolByName(name)?.label).toBe("foo.bar/lookup");
		expect(session.getEnabledToolNames()).toContain(name);
		expect(warn).toHaveBeenCalledWith("MCP tool name collision; keeping stable winner", {
			name,
			keptServer: "foo.bar",
			keptTool: "lookup",
			ignoredServer: "foo_bar",
			ignoredTool: "lookup",
		});
	});

	it("keeps the stable MCP tool-name collision winner during SDK startup and warns", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const name = "mcp__foo_bar_lookup";
		const session = await open({
			customTools: [
				mcpDef(name, "foo.bar", "lookup", { label: "foo.bar/lookup" }),
				mcpDef(name, "foo_bar", "lookup", { label: "foo_bar/lookup" }),
			],
		});
		expect(session.getToolByName(name)?.label).toBe("foo.bar/lookup");
		expect(warn).toHaveBeenCalledWith(
			"MCP tool name collision; keeping stable winner",
			expect.objectContaining({ keptServer: "foo.bar", ignoredServer: "foo_bar" }),
		);
	});

	it("keeps an inactive extension MCP winner disabled when a manager collision loses", async () => {
		const name = "mcp__foo_bar_inactive";
		const session = await open({
			extensions: [
				staticExt(mcpDef(name, "foo.bar", "inactive", { label: "Extension winner", defaultInactive: true })),
			],
		});
		expect(session.getEnabledToolNames()).not.toContain(name);
		await session.refreshMCPTools([mcpDef(name, "foo_bar", "inactive")]);
		expect(session.getToolByName(name)?.label).toBe("Extension winner");
		expect(session.getEnabledToolNames()).not.toContain(name);
	});

	it("refreshes an earlier extension's stable MCP winner instead of the later colliding registrant", async () => {
		const name = "mcp__foo_bar_refresh";
		const winner = (label: string) => mcpDef(name, "foo.bar", "refresh", { label });
		const session = await open({
			extensions: [
				pi => {
					staticExt(winner("connected"))(pi);
					lateExt(winner("reconnected"))(pi);
				},
				staticExt(mcpDef(name, "foo_bar", "refresh", { label: "loser" })),
			],
		});
		expect(session.getToolByName(name)?.label).toBe("connected");
		await emitStart(session);
		expect(session.getToolByName(name)?.label).toBe("reconnected");
	});

	it("retains later-extension precedence when an earlier non-MCP registrant updates", async () => {
		const name = "shared_lifecycle_tool";
		const session = await open({
			extensions: [
				pi => {
					staticExt(def(name, { label: "Earlier" }))(pi);
					lateExt(def(name, { label: "Updated Earlier" }))(pi);
				},
				staticExt(def(name, { label: "Later" })),
			],
		});
		expect(session.getToolByName(name)?.label).toBe("Later");
		await emitStart(session);
		expect(session.getToolByName(name)?.label).toBe("Later");
	});

	it("preserves SDK custom-tool and RPC host-tool precedence over later extension registrations", async () => {
		const rpcHostTool = def("rpc_host_collision", { label: "RPC Host Tool" });
		const session = await open({
			extensions: [lateExt(def(sdkCustomTool.name, { label: "Late" }), def(rpcHostTool.name, { label: "Late" }))],
			customTools: [sdkCustomTool],
		});
		await session.refreshRpcHostTools([rpcHostTool]);
		await emitStart(session);
		expect(session.getToolByName(sdkCustomTool.name)?.label).toBe(sdkCustomTool.label);
		expect(session.getToolByName(rpcHostTool.name)?.label).toBe(rpcHostTool.label);
	});

	it("lets an mcp_tools_refreshed handler narrow the MCP tools before the refresh settles", async () => {
		const pinned = mcpDef("mcp__focus_pinned", "focus", "pinned");
		const other = mcpDef("mcp__focus_other", "focus", "other");
		const refreshed: string[][] = [];
		const session = await open({ extensions: [mcpNarrowingExt(other.name, refreshed)] });
		await initExtensions(session);
		await session.refreshMCPTools([pinned, other]);
		expect(refreshed).toHaveLength(1);
		expect(refreshed[0].toSorted()).toEqual([other.name, pinned.name].toSorted());
		expect(session.getEnabledToolNames()).toContain(pinned.name);
		expect(session.getEnabledToolNames()).not.toContain(other.name);
		expect(promptText(session)).not.toContain(other.name);
	});

	it("does not stall an MCP refresh behind a session_start handler that changes the active tools", async () => {
		const timeoutMs = 1_000;
		testSetExtensionHandlerTimeoutMs(timeoutMs);
		const pinned = mcpDef("mcp__start_pinned", "start", "pinned");
		const other = mcpDef("mcp__start_other", "start", "other");
		// Armed only for the session_start under test: initialize emits its own session_start first.
		let gate = Promise.resolve();
		const session = await open({
			extensions: [
				pi => {
					const dropOther = () => pi.setActiveTools(pi.getActiveTools().filter(name => name !== other.name));
					pi.on("session_start", async () => {
						await gate;
						await dropOther();
					});
					pi.on("mcp_tools_refreshed", dropOther);
				},
			],
		});
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: vi.fn(),
			reportRuntimeError: error => errors.push(error),
		});
		const release = Promise.withResolvers<void>();
		gate = release.promise;
		const startedAt = performance.now();
		const start = emitStart(session);
		const refresh = session.refreshMCPTools([pinned, other]);
		release.resolve();
		await Promise.all([start, refresh]);
		expect(errors).toEqual([]);
		expect(performance.now() - startedAt).toBeLessThan(timeoutMs);
		expect(session.getEnabledToolNames()).toContain(pinned.name);
		expect(session.getEnabledToolNames()).not.toContain(other.name);
	});

	it("lets mcp_tools_refreshed handlers converge when MCP refreshes overlap", async () => {
		const kept = mcpDef("mcp__overlap_kept", "overlap", "kept");
		const other = mcpDef("mcp__overlap_other", "overlap", "other");
		const late = mcpDef("mcp__overlap_late", "overlap", "late");
		const session = await open({ extensions: [mcpNarrowingExt(other.name)] });
		await initExtensions(session);
		await Promise.all([session.refreshMCPTools([kept, other]), session.refreshMCPTools([kept, other, late])]);
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining([kept.name, late.name]));
		expect(session.getEnabledToolNames()).not.toContain(other.name);
	});

	it("replays the last MCP refresh to mcp_tools_refreshed handlers once extensions initialize", async () => {
		const pinned = mcpDef("mcp__early_pinned", "early", "pinned");
		const other = mcpDef("mcp__early_other", "early", "other");
		const refreshed: string[][] = [];
		const narrowed = Promise.withResolvers<void>();
		const session = await open({ extensions: [mcpNarrowingExt(other.name, refreshed, narrowed.resolve)] });
		await session.refreshMCPTools([pinned, other]);
		await session.refreshMCPTools([pinned]);
		await initExtensions(session);
		await narrowed.promise;
		expect(refreshed).toEqual([[pinned.name]]);
		expect(session.getEnabledToolNames()).toContain(pinned.name);
	});

	it("drops the pre-initialize MCP refresh when a newer refresh reaches mcp_tools_refreshed handlers first", async () => {
		const pinned = mcpDef("mcp__race_pinned", "race", "pinned");
		const other = mcpDef("mcp__race_other", "race", "other");
		const late = mcpDef("mcp__race_late", "race", "late");
		const refreshed: string[][] = [];
		const session = await open({ extensions: [mcpNarrowingExt(other.name, refreshed)] });
		const runner = session.extensionRunner!;
		await session.refreshMCPTools([pinned, other, late]);
		// An older snapshot is still buffered when extensions initialize.
		await runner.emitMcpToolsRefreshed(new Set([pinned.name, other.name]));
		const init = initExtensions(session);
		// A refresh that settles in the same tick as initialize reaches handlers before the replay microtask.
		const newest = new Set([pinned.name, other.name, late.name]);
		await runner.emitMcpToolsRefreshed(newest);
		await init;
		// Delivery is ordered per extension, so this emit settles after any replay.
		await runner.emitMcpToolsRefreshed(newest);
		expect(refreshed).toEqual([[...newest], [...newest]]);
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining([pinned.name, late.name]));
	});

	it("reports MCP tools deferred during vibe mode to mcp_tools_refreshed handlers on vibe exit", async () => {
		const pinned = mcpDef("mcp__vibe_focus_pinned", "vibe_focus", "pinned");
		const other = mcpDef("mcp__vibe_focus_other", "vibe_focus", "other");
		const session = await open({ extensions: [mcpNarrowingExt(other.name)] });
		await initExtensions(session);
		const previousEnabled = session.getEnabledToolNames();
		await session.activateVibeTools(["read"]);
		await session.refreshMCPTools([pinned, other]);
		await session.deactivateVibeTools(previousEnabled);
		expect(session.getEnabledToolNames()).toContain(pinned.name);
		expect(session.getEnabledToolNames()).not.toContain(other.name);
	});

	it("holds an MCP refresh queued behind an earlier event until vibe exit when vibe starts first", async () => {
		const pinned = mcpDef("mcp__vibe_queued_pinned", "vibe_queued", "pinned");
		const other = mcpDef("mcp__vibe_queued_other", "vibe_queued", "other");
		const refreshed: string[][] = [];
		// Armed only for the session_start under test: initialize emits its own session_start first.
		let gate = Promise.resolve();
		const session = await open({
			extensions: [
				pi => {
					mcpNarrowingExt(other.name, refreshed)(pi);
					pi.on("session_start", async () => {
						await gate;
					});
				},
			],
		});
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: vi.fn(),
			reportRuntimeError: error => errors.push(error),
		});
		const runner = session.extensionRunner!;
		const queued = Promise.withResolvers<void>();
		const emitRefresh = runner.emitMcpToolsRefreshed.bind(runner);
		vi.spyOn(runner, "emitMcpToolsRefreshed").mockImplementation((...args) => {
			const delivery = emitRefresh(...args);
			queued.resolve();
			return delivery;
		});
		const previousEnabled = session.getEnabledToolNames();
		const release = Promise.withResolvers<void>();
		gate = release.promise;
		const start = emitStart(session);
		const refresh = session.refreshMCPTools([pinned, other]);
		// The refresh event now waits behind this extension's session_start.
		await queued.promise;
		await session.activateVibeTools(["read"]);
		release.resolve();
		await Promise.all([start, refresh]);
		expect(refreshed).toEqual([]);
		expect(session.getEnabledToolNames().filter(name => name.startsWith("mcp__"))).toEqual([]);
		await session.deactivateVibeTools(previousEnabled);
		expect(refreshed).toEqual([[pinned.name, other.name]]);
		expect(session.getEnabledToolNames()).toContain(pinned.name);
		expect(session.getEnabledToolNames()).not.toContain(other.name);
		expect(errors).toEqual([]);
	});

	it("holds a pre-initialize MCP refresh replay still queued for a later extension until vibe exit", async () => {
		const pinned = mcpDef("mcp__vibe_replay_pinned", "vibe_replay", "pinned");
		const other = mcpDef("mcp__vibe_replay_other", "vibe_replay", "other");
		const slowStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const refreshed: string[][] = [];
		const session = await open({
			extensions: [
				pi => {
					pi.on("mcp_tools_refreshed", async () => {
						slowStarted.resolve();
						await release.promise;
					});
				},
				pi => {
					mcpNarrowingExt(other.name, refreshed)(pi);
					pi.on("session_start", () => {});
				},
			],
		});
		const previousEnabled = session.getEnabledToolNames();
		await session.refreshMCPTools([pinned, other]);
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: vi.fn(),
			reportRuntimeError: error => errors.push(error),
		});
		// The replay is now held by the first extension; the second one still waits for it.
		await slowStarted.promise;
		await session.activateVibeTools(["read"]);
		release.resolve();
		// Delivery is ordered per extension, so this emit settles after the replay passed the second one.
		await emitStart(session);
		expect(refreshed).toEqual([]);
		expect(session.getEnabledToolNames().filter(name => name.startsWith("mcp__"))).toEqual([]);
		await session.deactivateVibeTools(previousEnabled);
		expect(refreshed).toEqual([[pinned.name, other.name]]);
		expect(session.getEnabledToolNames()).toContain(pinned.name);
		expect(session.getEnabledToolNames()).not.toContain(other.name);
		expect(errors).toEqual([]);
	});

	it("serializes late extension activation with MCP refreshes", async () => {
		const mcpTool = mcpDef("mcp__serialized_refresh_lookup", "serialized", "refresh_lookup");
		const session = await open({ extensions: [lateExt(def("serialized_lifecycle_tool"))] });
		const gate = gatePresentation(session);
		const emission = emitStart(session);
		await gate.entered;
		const mcpRefresh = session.refreshMCPTools([mcpTool]);
		await Promise.resolve();
		expect(session.getToolByName(mcpTool.name)).toBeUndefined();

		gate.release();
		await Promise.all([emission, mcpRefresh]);
		expect(session.getEnabledToolNames()).toEqual(
			expect.arrayContaining(["serialized_lifecycle_tool", mcpTool.name]),
		);
	});

	it("serializes complete memory-tool replacement with late extension activation", async () => {
		const session = await open({ extensions: [lateExt(def("memory_race_lifecycle_tool"))] });
		const gate = gatePresentation(session);
		const emission = emitStart(session);
		await gate.entered;
		const memoryRefresh = session.applyMemoryBackend();
		gate.release();
		await Promise.all([emission, memoryRefresh]);
		expect(session.getEnabledToolNames()).toContain("memory_race_lifecycle_tool");
	});

	it("keeps an explicitly disabled tool disabled when its extension re-registers it", async () => {
		const name = "disabled_replacement_tool";
		const session = await open({
			extensions: [
				pi => {
					pi.registerTool(def(name, { label: "Initial", loadMode: "essential" }));
					pi.on("session_start", async () => {
						await pi.setActiveTools(["read"]);
						pi.registerTool(def(name, { label: "Replacement", loadMode: "essential" }));
					});
				},
			],
		});
		expect(session.getEnabledToolNames()).toContain(name);
		const errors = collectErrors(session);
		await initExtensions(session);
		expect(errors).toEqual([]);
		expect(session.getToolByName(name)?.label).toBe("Replacement");
		expect(session.getEnabledToolNames()).not.toContain(name);
	});

	it("applies explicit tool selection after preceding lifecycle registrations", async () => {
		const session = await open({
			extensions: [
				pi => {
					pi.on("session_start", async () => {
						pi.registerTool(def("register_then_select_tool"));
						await pi.setActiveTools(["read"]);
					});
				},
			],
		});
		await initExtensions(session);
		expect(session.getAllToolNames()).toContain("register_then_select_tool");
		expect(session.getEnabledToolNames()).toContain("read");
		expect(session.getEnabledToolNames()).not.toContain("register_then_select_tool");
		expect(session.getMountedToolCommandNames()).not.toContain("register_then_select_tool");
	});

	it("reclassifies late replacements when their load modes change", async () => {
		const toDiscoverable = "late_becomes_discoverable";
		const toEssential = "late_becomes_essential";
		const session = await open({
			extensions: [
				pi => {
					staticExt(
						def(toDiscoverable, { loadMode: "essential" }),
						def(toEssential, { loadMode: "discoverable" }),
					)(pi);
					lateExt(
						def(toDiscoverable, { loadMode: "discoverable" }),
						def(toEssential, { loadMode: "essential" }),
					)(pi);
				},
			],
		});
		expect(session.getActiveToolNames()).toContain(toDiscoverable);
		expect(session.getMountedToolCommandNames()).toContain(toEssential);
		await emitStart(session);
		expect(session.getActiveToolNames()).not.toContain(toDiscoverable);
		expect(session.getMountedToolCommandNames()).toContain(toDiscoverable);
		expect(session.getActiveToolNames()).toContain(toEssential);
		expect(session.getMountedToolCommandNames()).not.toContain(toEssential);
	});

	it("refreshes prompt-visible metadata when a lifecycle registration replaces an enabled tool", async () => {
		const tool = (label: string) =>
			def("prompt_refresh_tool", { label, description: `${label} lifecycle description.` });
		const session = await open({
			extensions: [
				pi => {
					staticExt(tool("Original"))(pi);
					lateExt(tool("Replacement"))(pi);
				},
			],
		});
		expect(promptText(session)).toContain("Original lifecycle description.");
		await emitStart(session);
		expect(session.getToolByName("prompt_refresh_tool")?.label).toBe("Replacement");
		expect(promptText(session)).toContain("Replacement lifecycle description.");
		expect(promptText(session)).not.toContain("Original lifecycle description.");
	});

	it("restores a built-in tool and its provenance when a replacement prompt rebuild fails", async () => {
		let rejectPrompt = false;
		const releaseHandler = Promise.withResolvers<void>();
		const refreshAttempted = Promise.withResolvers<void>();
		const session = await open({
			extensions: [
				pi => {
					pi.on("session_start", async () => {
						await Promise.resolve();
						pi.registerTool({ ...def("bash"), parameters: type({ changed: type.string }) });
						await releaseHandler.promise;
					});
				},
			],
			systemPrompt: defaultPrompt => {
				if (!rejectPrompt) return defaultPrompt;
				refreshAttempted.resolve();
				throw new Error("expected replacement prompt failure");
			},
		});
		cleanups.push(() => releaseHandler.resolve());
		const before = {
			enabled: session.getEnabledToolNames(),
			mounted: session.getMountedToolCommandNames(),
			prompt: session.systemPrompt,
			tool: session.getToolByName("bash"),
		};
		expect(session.hasBuiltInTool("bash")).toBe(true);
		const errors = collectErrors(session);
		rejectPrompt = true;
		const emission = emitStart(session);
		await refreshAttempted.promise;
		// The failure is reported only once the handler finishes.
		expect(errors).not.toContain("expected replacement prompt failure");
		releaseHandler.resolve();
		await emission;

		expect(errors).toContain("expected replacement prompt failure");
		expect(session.getToolByName("bash")).toBe(before.tool);
		expect(session.hasBuiltInTool("bash")).toBe(true);
		expect(session.getEnabledToolNames()).toEqual(before.enabled);
		expect(session.getMountedToolCommandNames()).toEqual(before.mounted);
		expect(session.systemPrompt).toEqual(before.prompt);
	});

	it("waits for later registrations after an earlier activation fails", async () => {
		const releaseLater = Promise.withResolvers<void>();
		const laterEntered = Promise.withResolvers<void>();
		const session = await open({
			extensions: [lateExt(def("failed_registration_tool"), def("drained_registration_tool"))],
		});
		const original = session.setActiveToolPresentation.bind(session);
		vi.spyOn(session, "setActiveToolPresentation").mockImplementation(async (...args) => {
			if (args[0].includes("failed_registration_tool")) throw new Error("expected activation failure");
			if (args[0].includes("drained_registration_tool")) {
				laterEntered.resolve();
				await releaseLater.promise;
			}
			await original(...args);
		});
		cleanups.push(() => releaseLater.resolve());
		const errors = collectErrors(session);
		let emissionCompleted = false;
		const emission = emitStart(session).finally(() => {
			emissionCompleted = true;
		});
		cleanups.push(() => emission);

		await laterEntered.promise;
		await Promise.resolve();
		await Promise.resolve();
		expect(emissionCompleted).toBe(false);
		expect(errors).toEqual([]);
		releaseLater.resolve();
		await emission;
		expect(errors).toContain("expected activation failure");
		expect(session.getToolByName("failed_registration_tool")).toBeUndefined();
		expect(promptText(session)).toContain("drained_registration_tool");
	});

	it("releases a timed-out activation so later lifecycle registrations can proceed", async () => {
		const session = await open({
			extensions: [
				pi => {
					const names = ["stalled_registration_tool", "recovered_registration_tool"];
					// Register synchronously so the stalled tool is always inside the 10ms handler's scope.
					pi.on("session_start", () => {
						const name = names.shift();
						if (name) pi.registerTool(def(name, { loadMode: "essential" }));
					});
				},
			],
		});
		stallFirstPresentation(session);
		const errors: string[] = [];
		cleanups.push(runnerOf(session).onError(error => errors.push(error.error)));
		// The runner reads the budget once per emission, so only the stalled emission runs under 10ms;
		// the recovering registration is a later emission under the default budget.
		testSetExtensionHandlerTimeoutMs(10);
		await emitStart(session);
		testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
		await emitStart(session);

		expect(errors.filter(error => error.includes("timed out"))).toEqual(["handler timed out after 10ms"]);
		expect(session.getToolByName("stalled_registration_tool")).toBeUndefined();
		expect(session.getEnabledToolNames()).toContain("recovered_registration_tool");
	});

	it("times out detached activations without blocking later registrations", async () => {
		const releaseStalled = Promise.withResolvers<void>();
		const releaseRecovered = Promise.withResolvers<void>();
		const session = await open({
			extensions: [
				pi => {
					pi.on("session_start", () => {
						void releaseStalled.promise.then(() =>
							pi.registerTool(def("stalled_detached_tool", { loadMode: "essential" })),
						);
						void releaseRecovered.promise.then(() =>
							pi.registerTool(def("recovered_detached_tool", { loadMode: "essential" })),
						);
					});
				},
			],
		});
		cleanups.push(() => {
			releaseStalled.resolve();
			releaseRecovered.resolve();
		});
		await initExtensions(session);
		const detachedFailure = Promise.withResolvers<{ event: string; error: string }>();
		runnerOf(session).onError(error => {
			if (error.event === "tool_registration") detachedFailure.resolve(error);
		});
		const recoveredActivation = Promise.withResolvers<void>();
		stallFirstPresentation(session, toolNames => {
			if (toolNames.includes("recovered_detached_tool")) recoveredActivation.resolve();
		});
		testSetExtensionHandlerTimeoutMs(10);

		releaseStalled.resolve();
		const failure = await detachedFailure.promise;
		// Restore the default budget before the recovered flush; 10ms was only for reaping the stall.
		testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
		releaseRecovered.resolve();
		await recoveredActivation.promise;

		expect(failure.error).toContain("timed out");
		expect(session.getToolByName("stalled_detached_tool")).toBeUndefined();
		expect(session.getToolByName("recovered_detached_tool")).toBeDefined();
	});

	it("attributes detached registration failures without waiting for another lifecycle handler", async () => {
		const releaseDetached = Promise.withResolvers<void>();
		const registrationFailure = Promise.withResolvers<{ event: string; error: string }>();
		let rejectPrompt = false;
		const toolName = "detached_registration_tool";
		grantAuth("openai");
		const session = await open({
			settings: Settings.isolated({
				"bashInterceptor.enabled": true,
				"bashInterceptor.patterns": [{ pattern: "^\\s*printf\\s+", tool: toolName, message: "Use the tool." }],
			}),
			autoApprove: true,
			extensions: [
				pi => {
					pi.on("session_start", () => void releaseDetached.promise.then(() => pi.registerTool(def(toolName))));
				},
			],
			systemPrompt: defaultPrompt => {
				if (rejectPrompt) throw new Error("expected detached registration failure");
				return defaultPrompt;
			},
		});
		cleanups.push(() => releaseDetached.resolve());
		await initializeExtensions(session, {
			reportSendError: vi.fn(),
			reportRuntimeError: error => {
				if (error.error === "expected detached registration failure") registrationFailure.resolve(error);
			},
		});
		rejectPrompt = true;
		releaseDetached.resolve();

		expect(await registrationFailure.promise).toMatchObject({
			event: "tool_registration",
			error: "expected detached registration failure",
		});
		expect(session.getToolByName(toolName)).toBeUndefined();
		// The rolled-back interceptor context must not route bash to the missing tool.
		rejectPrompt = false;
		const bashResult = await runToolCall(session, "bash", { command: "printf rollback-ok" });
		expect(bashResult?.isError).toBe(false);
		expect(JSON.stringify(bashResult?.content)).toContain("rollback-ok");
	});

	it("keeps hashline edit advertised and forwards tool commands to Cursor provider contexts", async () => {
		const session = await open({ model: getBundledModel("cursor", "composer-1.5") });
		expect(session.getActiveToolNames()).toContain("edit");
		await session.refreshMCPTools([mcpDef("mcp__fixture_report", "fixture", "report", { strict: true })]);
		expect(mountedNames(session)).toEqual(expect.arrayContaining(["ast_edit", "mcp__fixture_report"]));
		expect(session.getActiveToolNames()).not.toContain("mcp__fixture_report");
		const context = await session.agent.buildSideRequestContext([]);
		expect(context.tools?.map(tool => tool.name)).toEqual(
			expect.arrayContaining(["ast_edit", "mcp__fixture_report"]),
		);
	});

	it("keeps hidden custom tools inactive unless an agent lists them", async () => {
		const hiddenTool = def("hidden_custom_tool", { hidden: true });
		const hidden = await open({ customTools: [hiddenTool] });
		expect(hidden.getAllToolNames()).toContain(hiddenTool.name);
		expect(hidden.getActiveToolNames()).not.toContain(hiddenTool.name);
		expect(mountedNames(hidden)).not.toContain(hiddenTool.name);
		expect(promptText(hidden)).not.toContain(hiddenTool.name);

		const listed = await open({ customTools: [hiddenTool], toolNames: ["read", hiddenTool.name] });
		expect(listed.getActiveToolNames()).toContain(hiddenTool.name);
	});

	it("keeps a hidden custom-tool winner inactive after a visible extension name collision", async () => {
		const hiddenTool = def("colliding_hidden_tool", { label: "Hidden SDK Winner", hidden: true });
		const session = await open({
			extensions: [staticExt(def(hiddenTool.name, { label: "Visible Extension Loser" }))],
			customTools: [hiddenTool],
		});
		expect(session.getToolByName(hiddenTool.name)?.label).toBe(hiddenTool.label);
		expect(session.getActiveToolNames()).not.toContain(hiddenTool.name);
		expect(mountedNames(session)).not.toContain(hiddenTool.name);
		expect(promptText(session)).not.toContain(hiddenTool.name);
	});

	it("activates the yield tool when requireYieldTool is set and toolNames is explicit", async () => {
		// Regression for #1408: plan-mode subagents pass an explicit `toolNames` list; `yield` ended up
		// registered but not active, so the model could not satisfy the idle-reminder contract.
		const session = await open({ requireYieldTool: true, toolNames: ["read", "grep", "glob", "web_search"] });
		expect(session.getActiveToolNames()).toContain("yield");
	});

	it("resets reused yield state through the SDK extension wrapper", async () => {
		const session = await open({ requireYieldTool: true, toolNames: ["yield"] });
		const yieldTool = session.getToolByName("yield")!;
		expect(yieldTool).toBeInstanceOf(ExtensionToolWrapper);
		await yieldTool.execute("run1-section", { type: ["findings"], data: "one finding" });
		const keptWithinRun = await yieldTool.execute("run1-finalize", { type: "result" });
		expect(keptWithinRun.content).toEqual([{ type: "text", text: "Result submitted." }]);
		resetYieldTurnState(yieldTool);
		await expect(yieldTool.execute("run2-empty", { type: "result" })).rejects.toThrow(/and there are none/);
	});

	it("normalizes legacy builtin toolNames before selecting the active SDK tools", async () => {
		const session = await open({ toolNames: ["read", "search", "glob"] });
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "grep", "glob"]));
		expect(session.getActiveToolNames()).not.toContain("search");
	});

	it("does not activate write merely because plan mode is available", async () => {
		const session = await open({ toolNames: ["read"] });
		await session.setActiveToolsByName(["read"]);
		expect(session.getActiveToolNames()).not.toContain("write");
	});

	it("registers vibe tools only during explicit vibe activation and exposes parent Todo bookkeeping", async () => {
		const session = await open();
		const previousActive = session.getActiveToolNames();
		const expectVibeTools = (present: boolean) => {
			for (const name of VIBE_TOOL_NAMES) expect(session.getToolByName(name) !== undefined).toBe(present);
		};
		expectVibeTools(false);

		await session.activateVibeTools(["read", "todo"]);
		expectVibeTools(true);
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["todo", ...VIBE_TOOL_NAMES]));
		const todo = session.getToolByName("todo")!;
		await todo.execute("vibe-todo-init", { op: "init", list: [{ phase: "Work", items: ["Worker change"] }] });
		await todo.execute("vibe-todo-done", { op: "done", task: "Worker change" });
		expect(session.getTodoPhases()).toMatchObject([
			{ name: "Work", tasks: [{ content: "Worker change", status: "completed" }] },
		]);

		await session.deactivateVibeTools(previousActive);
		expectVibeTools(false);
		expect(session.getActiveToolNames()).toEqual(previousActive);
	});

	it("keeps MCP refreshes out of the vibe director toolset and applies them on exit", async () => {
		const session = await open();
		const previousEnabled = session.getEnabledToolNames();
		const mcpTool = mcpDef("mcp__vibe_refresh_lookup", "vibe_refresh", "lookup");
		await session.activateVibeTools(["read"]);
		const directorTools = session.getEnabledToolNames();
		await session.refreshMCPTools([mcpTool]);
		expect(session.getToolByName(mcpTool.name)).toBeDefined();
		expect(session.getEnabledToolNames()).toEqual(directorTools);

		await session.deactivateVibeTools(previousEnabled);
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining([...previousEnabled, mcpTool.name]));
	});

	it("rehydrates completed parent Todo work from persisted session history", async () => {
		const tempDir = makeTempDir();
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const session = await open({ sessionManager }, tempDir);
		await session.activateVibeTools(["read", "todo"]);
		const todo = session.getToolByName("todo")!;
		const calls = [
			["vibe-todo-init", { op: "init", list: [{ phase: "Worker flow", items: ["Reconcile worker result"] }] }],
			["vibe-todo-done", { op: "done", task: "Reconcile worker result" }],
		] as const;
		for (const [toolCallId, args] of calls) {
			const result = await todo.execute(toolCallId, args);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName: "todo",
				content: result.content,
				details: result.details,
				isError: result.isError === true,
				timestamp: Date.now(),
			});
		}
		await sessionManager.ensureOnDisk();

		session.setTodoPhases([]);
		expect(await session.switchSession(session.sessionFile!)).toBe(true);
		expect(session.getTodoPhases()).toMatchObject([
			{ name: "Worker flow", tasks: [{ content: "Reconcile worker result", status: "completed" }] },
		]);
	});

	it("registers the xAI TTS tool only when enabled, as a mounted command", async () => {
		const disabled = await open();
		expect(disabled.getAllToolNames()).not.toContain("tts");
		const enabled = await open({ settings: Settings.isolated({ "speechgen.enabled": true }) });
		expect(mountedNames(enabled)).toContain("tts");
		expect(enabled.getActiveToolNames()).not.toContain("tts");
	});

	it("adds todo for a prewalk's plan nudge while todo.enabled is off, and /new drops it", async () => {
		grantAuth("openai");
		const session = await open({ settings: Settings.isolated({ "todo.enabled": false }) });
		expect(session.getAllToolNames()).not.toContain("todo");
		const mock = createMockModel({
			responses: [{ content: ["looked around"] }, { content: ["planned"] }, { content: ["continuing"] }],
		});
		const requestTools: string[][] = [];
		session.agent.streamFn = (model, context, options) => {
			requestTools.push((context.tools ?? []).map(tool => tool.name));
			return mock.stream(model, context, options);
		};
		expect(session.armPrewalk(getBundledModel("openai", "gpt-5"))).toBe(true);

		await session.prompt("trace the sync engine, then fix the stale cursor");

		// The task's own request goes out as configured; the plan nudge's request offers the todo list it asks for.
		expect(requestTools).toHaveLength(3);
		expect(requestTools[0]).not.toContain("todo");
		expect(requestTools[1]).toContain("todo");
		expect(await session.newSession()).toBe(true);
		expect(session.getAllToolNames()).not.toContain("todo");
	});

	it("keeps restricted host tool lists isolated from configured custom capabilities", async () => {
		const configuredSettings = () =>
			Settings.isolated({
				modelRoles: { image: "openai/gpt-image-1" },
				"generate_image.enabled": true,
				"speechgen.enabled": true,
				"memory.backend": "hindsight",
				"autolearn.enabled": true,
			});
		const restricted = await open({
			settings: configuredSettings(),
			extensions: [toolActivationExtension, lateExt(def("restricted_late_extension_tool"))],
			customTools: [sdkCustomTool],
			toolNames: ["read", "lsp"],
			requireYieldTool: true,
			restrictToolNames: true,
			enableMCP: true,
			mcpManager: inheritedManager,
			enableLsp: true,
			enableIrc: true,
		});
		await initExtensions(restricted);
		expect(restricted.getAllToolNames()).toEqual(["read", "lsp", "yield"]);
		expect(restricted.getActiveToolNames()).toEqual(["read", "lsp", "yield"]);
		expect(restricted.getToolCommandEntries()).toEqual([]);
		expect(promptText(restricted)).not.toContain("private-server");
		expect(promptText(restricted)).not.toContain("MCP Server Instructions");

		const normal = await open({
			settings: configuredSettings(),
			extensions: [toolActivationExtension],
			customTools: [sdkCustomTool],
			toolNames: ["read", "generate_image"],
			requireYieldTool: true,
			restrictToolNames: false,
		});
		// Without bash, ambient custom and extension capabilities present top-level.
		expect(normal.getActiveToolNames()).toEqual(
			expect.arrayContaining([
				"read",
				"yield",
				"generate_image",
				"learn",
				"manage_skill",
				"tts",
				"default_active_tool",
				"sdk_custom_tool",
			]),
		);
		expect(normal.getActiveToolNames()).not.toContain("write");
		expect(normal.getToolCommandEntries()).toEqual([]);
		expect(normal.getAllToolNames()).toEqual(expect.arrayContaining(["recall", "retain", "reflect"]));
	});

	it("permits only explicitly named SDK custom tools when a restricted caller opts in", async () => {
		const session = await open({
			customTools: [sdkCustomTool],
			toolNames: ["read", "sdk_custom_tool"],
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
		});
		expect(session.getAllToolNames()).toEqual(["read", "sdk_custom_tool"]);
		expect(session.getActiveToolNames()).toEqual(["read", "sdk_custom_tool"]);
	});

	it("renders report-issue guidance only for unrestricted sessions", async () => {
		const settings = () => Settings.isolated({ "dev.autoqa": true });
		const normal = await open({ settings: settings() });
		const restricted = await open({ settings: settings(), toolNames: ["read"], restrictToolNames: true });
		expect(promptText(normal)).toContain("report_issue");
		expect(promptText(restricted)).not.toContain("report_issue");
	});

	it("ignores an inherited MCP manager when MCP is disabled", async () => {
		const session = await open({ enableMCP: false, mcpManager: inheritedManager });
		expect(promptText(session)).not.toContain("private-server");
		expect(promptText(session)).not.toContain("MCP Server Instructions");
	});

	// The Cursor exec handlers are internal to the session; `streamFn` is where they are handed
	// to the provider, the externally observable seam.
	const openCursorSession = async (options: Partial<CreateAgentSessionOptions>, tempDir: string) => {
		grantAuth("cursor");
		const session = await open(options, tempDir);
		let handlers: CursorExecHandlers | undefined;
		const streamFn: StreamFn = (_model, _context, streamOptions) => {
			// The provider option is typed as the wire-level interface; the session installs the class.
			handlers = streamOptions?.cursorExecHandlers as CursorExecHandlers | undefined;
			throw new Error("captured");
		};
		vi.spyOn(session.agent, "streamFn").mockImplementation(streamFn);
		await session.setModel(getBundledModel("cursor", "composer-1.5") as Model);
		// `prompt` resolves even when the turn fails, so a rejection is a genuine setup failure.
		await session.prompt("hi");
		if (!handlers) throw new Error("no exec handlers reached the provider");
		return { session, handlers };
	};

	// `pi_edit` must reach a replace-mode instance for a granted session (its `old_string`-style
	// args do not validate against the hashline schema) and stay refused for a read-only roster:
	// building the bridge instance for a roster never granted `edit` would hand a read-only session
	// a mutating tool the native frames reach regardless of the advertised catalog (#5680).
	it.each<{ toolNames?: string[]; isError: boolean; after: string }>([
		{ toolNames: undefined, isError: false, after: "alpha\ngamma\n" },
		{ toolNames: ["read"], isError: true, after: "alpha\nbeta\n" },
	])(
		"gates a native pi_edit after switching onto Cursor (toolNames: $toolNames)",
		async ({ toolNames, isError, after }) => {
			const tempDir = makeTempDir();
			const target = path.join(tempDir, "sample.txt");
			fs.writeFileSync(target, "alpha\nbeta\n");
			const { handlers } = await openCursorSession({ toolNames }, tempDir);
			const result = await handlers.piEdit({
				toolCallId: "sdk-switch",
				args: { path: target, edits: [{ oldText: "beta", newText: "gamma" }] },
			} as never);
			expect(result.isError === true).toBe(isError);
			expect(fs.readFileSync(target, "utf8")).toBe(after);
		},
	);

	it("revokes native Cursor mutations when runtime write is deactivated", async () => {
		const tempDir = makeTempDir();
		const [allowedTarget, revokedTarget] = ["allowed.txt", "revoked.txt"].map(name => path.join(tempDir, name));
		fs.writeFileSync(allowedTarget, "remove me");
		fs.writeFileSync(revokedTarget, "keep me");
		const { session, handlers } = await openCursorSession({}, tempDir);

		const allowed = await handlers.delete({ toolCallId: "sdk-write-active", path: allowedTarget } as never);
		expect(allowed.isError).toBe(false);
		expect(fs.existsSync(allowedTarget)).toBe(false);

		await session.setActiveToolsByName(["read"]);
		const revoked = await handlers.delete({ toolCallId: "sdk-write-revoked", path: revokedTarget } as never);
		expect(revoked.isError).toBe(true);
		expect(fs.existsSync(revokedTarget)).toBe(true);
	});

	it("revokes native Cursor mutations before a removal rebuild commits", async () => {
		const tempDir = makeTempDir();
		const target = path.join(tempDir, "revoked-during-rebuild.txt");
		fs.writeFileSync(target, "keep me");
		const rebuildStarted = Promise.withResolvers<void>();
		const releaseRebuild = Promise.withResolvers<void>();
		const { session, handlers } = await openCursorSession({}, tempDir);
		cleanups.push(() => releaseRebuild.resolve());
		vi.spyOn(memoryBackendModule, "resolveMemoryBackend").mockResolvedValue({
			buildDeveloperInstructions: async () => {
				rebuildStarted.resolve();
				await releaseRebuild.promise;
				return undefined;
			},
		} as never);

		const deactivation = session.setActiveToolsByName(["read"]);
		cleanups.push(() => deactivation.catch(() => undefined));
		await rebuildStarted.promise;
		expect(session.getActiveToolNames()).toContain("write");
		const revoked = await handlers.delete({ toolCallId: "sdk-write-revoked-mid-rebuild", path: target } as never);
		expect(revoked.isError).toBe(true);
		expect(fs.existsSync(target)).toBe(true);
		releaseRebuild.resolve();
		await deactivation;
		expect(session.getActiveToolNames()).not.toContain("write");
	});

	it("resolves bridge frame paths through the session's live cwd", async () => {
		// The bridge is built once at session creation while the session's cwd moves (`/cd`, resume,
		// branch restore); a startup cwd snapshot would act on the workspace the session has left.
		const tempDir = makeTempDir();
		const movedDir = makeTempDir();
		const staleTarget = path.join(tempDir, "obsolete.txt");
		const liveTarget = path.join(movedDir, "obsolete.txt");
		fs.writeFileSync(staleTarget, "preserve me");
		fs.writeFileSync(liveTarget, "remove me");
		const sessionManager = SessionManager.inMemory();
		const { handlers } = await openCursorSession({ sessionManager }, tempDir);
		await sessionManager.moveTo(movedDir);

		const result = await handlers.delete({ toolCallId: "sdk-cwd-1", path: "obsolete.txt" } as never);
		expect(result.isError).toBe(false);
		expect(fs.existsSync(liveTarget)).toBe(false);
		expect(fs.existsSync(staleTarget)).toBe(true);
	});

	it("does not execute an unadvertised edit call through the fallback resolver", async () => {
		// The session's tool-command resolver doubles as the agent loop's `resolveFallbackTool`, which
		// runs for ANY call outside the advertised set; routing `edit` through it would execute an edit
		// the model was never offered (hallucinated, or deselected after startup).
		const tempDir = makeTempDir();
		const target = path.join(tempDir, "sample.txt");
		fs.writeFileSync(target, "alpha\nbeta\n");
		grantAuth("openai");
		// Granted at startup, so an `edit` instance exists to leak, then deselected.
		const session = await open({}, tempDir);
		await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "edit"));

		const result = await runToolCall(session, "edit", { path: target, old_string: "beta", new_string: "gamma" });
		// Only "not found" proves the resolver refused; an unchanged file alone would also pass if
		// the edit had resolved and then failed validation or approval.
		expect(result?.isError).toBe(true);
		expect(JSON.stringify(result?.content)).toContain("Tool edit not found");
		expect(fs.readFileSync(target, "utf8")).toBe("alpha\nbeta\n");
	});

	it("routes a Claude Code MCP spelling when no toolCommands state exists", async () => {
		// `session.toolCommands` exists only when `tools.commands` is on, so alias recovery cannot live
		// in the mounted command resolver alone.
		const settings = Settings.isolated();
		cfgToolsCommands.set(settings, false);
		grantAuth("openai");
		const session = await open({ settings });
		let executed = 0;
		// Exactly what `createMCPToolName("seedpatch-client", "bank")` mints.
		const name = "mcp__seedpatch_client_bank";
		await session.refreshMCPTools([
			{
				...mcpDef(name, "seedpatch-client", "bank"),
				execute: async () => {
					executed += 1;
					return { content: [{ type: "text" as const, text: "bank contents" }] };
				},
			},
		]);
		expect(session.getActiveToolNames()).toContain(name);
		expect(session.getMountedToolCommandNames()).toHaveLength(0);

		// Raw server name plus the doubled separator: the Claude Code convention.
		const result = await runToolCall(session, "mcp__seedpatch-client__bank", {});
		expect(result?.isError).toBeFalsy();
		expect(JSON.stringify(result?.content)).toContain("bank contents");
		expect(executed).toBe(1);
	});

	// The advisor builds its tools straight from `BUILTIN_TOOLS`, outside the registry loop; the
	// approval gate lives in `ExtensionToolWrapper`. An advisor resolves only against models with
	// auth, so the key is granted and the model named outright.
	const advisorWriteTool = async (approval: "allow" | "deny", toolNames?: string[]) => {
		grantAuth("openai");
		const tempDir = makeTempDir();
		const session = await open(
			{ settings: Settings.isolated({ "advisor.enabled": true, "tools.approval": { write: approval } }), toolNames },
			tempDir,
		);
		session.applyAdvisorConfigs([{ name: "writer", tools: ["write"], model: "gpt-4o-mini" }], undefined);
		const writeTool = session.getAdvisorAgent()?.state.tools?.find(tool => tool.name === "write");
		if (!writeTool) throw new Error("expected the advisor to hold a write tool");
		const target = path.join(tempDir, "advisor-write.txt");
		const write = () =>
			writeTool.execute("advisor-write", { path: target, content: "written\n" }, undefined, undefined, {
				settings: session.settings,
			} as never);
		return { write, target };
	};

	it("runs advisor tools through the approval gate", async () => {
		const { write, target } = await advisorWriteTool("deny");
		// The gate rejects rather than returning an error result; it only happens when wrapped.
		await expect(write()).rejects.toThrow(/blocked by user policy/);
		expect(fs.existsSync(target)).toBe(false);
	});

	it("keeps advisor write full-access when the primary omits write", async () => {
		const { write, target } = await advisorWriteTool("allow", ["read"]);
		expect((await write()).isError).toBeUndefined();
		expect(fs.readFileSync(target, "utf8")).toBe("written\n");
	});

	it("skips system prompt rebuild when task.maxRecursionDepth changes without affecting this depth", async () => {
		const settings = Settings.isolated({ "tools.commands": false });
		cfgTaskMaxRecursionDepth.override(settings, 1);
		let promptBuilds = 0;
		const session = await open({
			settings,
			systemPrompt: blocks => {
				promptBuilds++;
				return blocks;
			},
		});
		expect(session.getActiveToolNames()).toContain("task");
		const buildsAfterStart = promptBuilds;
		const promptAfterStart = session.systemPrompt;

		// At taskDepth 0, raising maxRecursionDepth from 1 to 2 changes no tools or descriptions.
		cfgTaskMaxRecursionDepth.override(settings, 2);
		await session.reconcileBuiltinTools();
		expect(promptBuilds).toBe(buildsAfterStart);
		expect(session.systemPrompt).toBe(promptAfterStart);
		expect(session.getActiveToolNames()).toContain("task");

		// Lowering to 0 disables `task` at depth 0, which must remove it and rebuild the prompt.
		cfgTaskMaxRecursionDepth.override(settings, 0);
		await session.reconcileBuiltinTools();
		expect(promptBuilds).toBeGreaterThan(buildsAfterStart);
		expect(session.getActiveToolNames()).not.toContain("task");
	});

	it("refreshes security:// prompt guidance once per security.enabled change whether security_scan is selected or excluded", async () => {
		const excludedSettings = Settings.isolated({ "tools.commands": false });
		cfgSecurityEnabled.override(excludedSettings, false);
		let excludedBuilds = 0;
		let failExcludedBuilds = false;
		const excluded = await open({
			settings: excludedSettings,
			toolNames: ["read"],
			systemPrompt: blocks => {
				excludedBuilds++;
				if (failExcludedBuilds) throw new Error("transient prompt callback failure");
				return blocks;
			},
		});
		expect(promptText(excluded)).not.toContain("security://");
		const excludedBefore = excludedBuilds;

		// A failed rebuild must not commit the new security.enabled surface, so retrying succeeds.
		failExcludedBuilds = true;
		cfgSecurityEnabled.override(excludedSettings, true);
		await expect(excluded.reconcileBuiltinTools()).rejects.toThrow("transient prompt callback failure");
		expect(promptText(excluded)).not.toContain("security://");

		failExcludedBuilds = false;
		const buildsBeforeRetry = excludedBuilds;
		await excluded.reconcileBuiltinTools();
		expect(excludedBuilds).toBe(buildsBeforeRetry + 1);
		expect(promptText(excluded)).toContain("security://");
		expect(excludedBefore).toBeGreaterThan(0);

		const selectedSettings = Settings.isolated({ "tools.commands": false });
		cfgSecurityEnabled.override(selectedSettings, false);
		let selectedBuilds = 0;
		const selected = await open({
			settings: selectedSettings,
			systemPrompt: blocks => {
				selectedBuilds++;
				return blocks;
			},
		});
		expect(selected.getActiveToolNames()).not.toContain("security_scan");
		const selectedBefore = selectedBuilds;

		cfgSecurityEnabled.override(selectedSettings, true);
		await selected.reconcileBuiltinTools();
		expect(selectedBuilds).toBe(selectedBefore + 1);
		expect(selected.getActiveToolNames()).toContain("security_scan");
		expect(promptText(selected)).toContain("security://");
	});

	it("rebuilds the mounted command catalog when speechgen.enabled disables mounted tts", async () => {
		const settings = Settings.isolated({ "tools.commands": true, "speechgen.enabled": true });
		const session = await open({ settings });
		expect(mountedNames(session)).toContain("tts");
		expect(promptText(session)).toContain("`tts`");

		cfgSpeechgenEnabled.override(settings, false);
		await session.reconcileBuiltinTools();
		expect(mountedNames(session)).not.toContain("tts");
		expect(promptText(session)).not.toContain("`tts`");
	});

	it("rebuilds auto-learn prompt guidance when autolearn.enabled disables inactive built-in tools", async () => {
		const settings = Settings.isolated({ "tools.commands": false, "autolearn.enabled": true });
		const session = await open({ settings });
		await session.setActiveToolsByName(["read"]);
		expect(promptText(session)).toContain("manage_skill");

		cfgAutolearnEnabled.override(settings, false);
		await session.reconcileBuiltinTools();
		expect(session.hasBuiltInTool("manage_skill")).toBe(false);
		expect(session.hasBuiltInTool("learn")).toBe(false);
		expect(promptText(session)).not.toContain("manage_skill");
	});

	it("rebuilds inline grep/glob find hints when find.enabled removes find", async () => {
		const settings = Settings.isolated({
			"tools.commands": true,
			"tools.commandDocs": "builtins",
			inlineToolDescriptors: "on",
			"find.enabled": "on",
		});
		const session = await open({ settings });
		expect(session.getAllToolNames()).toContain("find");
		expect(promptText(session)).toContain("Behavior search → `find`.");

		cfgFindEnabled.override(settings, "off");
		await session.reconcileBuiltinTools();
		expect(session.getAllToolNames()).not.toContain("find");
		expect(promptText(session)).not.toContain("Behavior search → `find`.");
	});
});
