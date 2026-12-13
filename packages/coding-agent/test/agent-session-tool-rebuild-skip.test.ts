import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	collectMountedMCPToolRoutes,
	projectMountedMCPToolCommandGuidance,
} from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgSkillful } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import {
	cfgToolsCommandDocs,
	cfgToolsCommandInline,
	cfgToolsCommandNotices,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	listToolCommands,
	TOOL_COMMAND_EXTERNAL_DESCRIPTION_CAP,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { logger } from "@oh-my-pi/pi-utils";

// Cache-stability invariant: when MCP servers reconnect with byte-identical tool
// definitions, `refreshMCPTools` must not rebuild the system prompt. A rebuild
// invalidates the Anthropic prompt-cache breakpoint placed on the system block
// and forces a full prefix re-encode on the next request.

const NOTICE = "tool-command-mount-notice";
const FIND_HINT = "Behavior search → `find`.";

function basicTool(name: string, label: string): AgentTool {
	return {
		name,
		label,
		description: `${label} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

const discoverable = (name: string, label: string) => ({
	...basicTool(name, label),
	loadMode: "discoverable" as const,
});

/** MCP tool `mcp__<server>_<tool>` labelled `<server>/<tool>`. */
function mcp(
	tool: string,
	description = `${tool[0]!.toUpperCase()}${tool.slice(1)} nucleus`,
	server = "nucleus",
	name = `mcp__${server}_${tool}`,
): CustomTool {
	return {
		name,
		label: `${server}/${tool}`,
		description,
		parameters: type({ q: "string" }),
		mcpServerName: server,
		mcpToolName: tool,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	} as CustomTool;
}

const SEARCH = mcp("search");
const FETCH = mcp("fetch");

function textOf(content: Message["content"] | CustomMessage["content"]): string {
	return typeof content === "string"
		? content
		: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

/** Rendered mount notices within one provider call's messages. */
function mountNoticesIn(messages: readonly Message[] = []): string[] {
	return messages
		.map(message => textOf(message.content))
		.filter(text => text.includes("Tool command inventory changed."));
}

/** Messages provider call `index` carries beyond the previous call's context. */
function addedIn(contexts: readonly Message[][], index: number): Message[] {
	return contexts[index]!.slice(contexts[index - 1]!.length);
}

/** Rendered MCP instructions notices within one provider call's messages. */
function instructionNoticesIn(messages: readonly Message[] = []): string[] {
	return messages
		.map(message => textOf(message.content))
		.filter(text => text.includes("MCP server instructions changed."));
}

/** Mount-notice custom messages spliced into the session transcript. */
function noticeMessages(session: AgentSession): CustomMessage[] {
	return session.agent.state.messages.filter(
		(message): message is CustomMessage => message.role === "custom" && message.customType === NOTICE,
	);
}

/** Asserts one mount notice in a provider call, containing every `includes` and none of `excludes`. */
function expectOneNotice(messages: readonly Message[] | undefined, includes: string[], excludes: string[] = []): void {
	const notices = mountNoticesIn(messages);
	expect(notices).toHaveLength(1);
	for (const text of includes) expect(notices[0]).toContain(text);
	for (const text of excludes) expect(notices[0]).not.toContain(text);
}

const duringMaintenance = (run: () => Promise<unknown>) =>
	vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async () => {
		await run();
	});

describe("AgentSession refreshMCPTools rebuild skipping", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});

	interface SessionOptions extends Pick<
		AgentSessionConfig,
		"getMcpServerInstructions" | "canInspectMcpServer" | "createVibeTools" | "skills" | "reconcileSettingsGatedTools"
	> {
		/** Rebuild stub; defaults to `tools:<names>`. Every call is counted by `rebuilds()`. */
		rebuild?: (
			toolNames: string[],
			tools: Map<string, AgentTool>,
			toolCommands: ToolCommandState | undefined,
		) => string | Promise<string>;
		/** Creates a tool-command state (and activates `bash` as a built-in). */
		toolCommands?: boolean;
		/** Scripted model responses, or a count of "ok" replies; enables `session.prompt()`. */
		responses?: MockResponseSource | number;
		initialMessages?: AgentMessage[];
		/** Rebuild renders the mounted tool-command catalog and reports it, like `toolCommandDocsAll`. */
		exposeToolCommandCatalog?: boolean;
		/** Per-turn system prompt replacement returned by before_agent_start, or a builder over the prompt it receives. */
		beforeAgentStartSystemPrompt?: string[] | ((systemPrompt: string[]) => string[]);
		/** Inline late tool-command docs for `mcp__nucleus_*` mounts. */
		inlineDocs?: boolean;
		/** A trailing base block, as the append prompt that carries MCP route guidance forms. */
		appendBlock?: string;
		/** Model binds signed thinking to its prompt prefix, so implicit rebuilds freeze once a reply exists. */
		prefixBound?: boolean;
		/** Built-in tools registered and active from the start. */
		extraTools?: AgentTool[];
		/** Rebuild reports a tool catalog of the active tools, projected after `rebuild` resolves, like inline descriptors. */
		toolCatalog?: boolean;
		/** Extra settings overrides for the isolated session. */
		settings?: Record<string, unknown>;
	}

	function newSession(options: SessionOptions = {}) {
		const toolCommands: ToolCommandState | undefined = options.toolCommands
			? {
					tools: new Map(),
					mountedNames: new Set(),
					builtInNames: new Set(["read", "write", "bash"]),
					isActive: () => true,
				}
			: undefined;
		const read = basicTool("read", "Read");
		const bash = basicTool("bash", "Bash");
		const initialMcp = SEARCH as unknown as AgentTool;
		const extraTools = options.extraTools ?? [];
		const toolRegistry = toolCommands?.tools ?? new Map<string, AgentTool>();
		for (const tool of [read, bash, initialMcp, ...extraTools]) toolRegistry.set(tool.name, tool);
		const builtIns = toolCommands ? [read, bash] : [read];
		const responses =
			typeof options.responses === "number"
				? Array.from({ length: options.responses }, () => ({ content: ["ok"] }))
				: options.responses;
		const mock = responses ? createMockModel({ responses }) : undefined;
		const contexts: Message[][] = [];
		const systemPrompts: string[][] = [];
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: options.prefixBound
					? { ...model, thinking: { mode: "anthropic-adaptive", efforts: [Effort.High], prefixBinding: true } }
					: model,
				systemPrompt: ["initial"],
				tools: [...builtIns, ...extraTools, initialMcp],
				messages: options.initialMessages ?? [],
			},
			convertToLlm,
			streamFn: mock
				? (streamModel, context, streamOptions) => {
						contexts.push([...context.messages]);
						systemPrompts.push([...(context.systemPrompt ?? [])]);
						return mock.stream(streamModel, context, streamOptions);
					}
				: undefined,
		});
		const activeToolNames = new Set(agent.state.tools.map(tool => tool.name));
		let rebuildCount = 0;
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
			modelRegistry: { getApiKey: async () => "test-key" } as never,
			toolRegistry,
			createVibeTools: options.createVibeTools,
			builtInToolNames: [...builtIns, ...extraTools].map(tool => tool.name),
			setActiveToolNames: names => {
				activeToolNames.clear();
				for (const name of names) activeToolNames.add(name);
			},
			extensionRunner: options.beforeAgentStartSystemPrompt
				? ({
						emitBeforeAgentStart: async (_prompt: string, _images: unknown, systemPrompt: string[]) => {
							const override = options.beforeAgentStartSystemPrompt;
							return { systemPrompt: typeof override === "function" ? override(systemPrompt) : override };
						},
						emit: async () => undefined,
					} as unknown as ExtensionRunner)
				: undefined,
			rebuildSystemPrompt: async (toolNames, tools, commands) => {
				rebuildCount++;
				const base = await (options.rebuild ?? (names => `tools:${names.join(",")}`))(toolNames, tools, commands);
				const append = options.appendBlock === undefined ? [] : [options.appendBlock];
				if (options.toolCatalog) {
					const rendered = toolNames.flatMap(name => {
						const tool = tools.get(name);
						return tool ? [[name, tool] as const] : [];
					});
					const toolCatalog = {
						text: "catalog",
						tools: new Map(
							rendered.map(([name, tool]) => [
								name,
								{ name, description: tool.description, parameters: tool.parameters, examples: tool.examples },
							]),
						),
					};
					return { systemPrompt: [base, ...append], toolCatalog };
				}
				if (!options.exposeToolCommandCatalog) return { systemPrompt: [base, ...append] };
				const catalog = commands ? [...commands.mountedNames] : [];
				return {
					systemPrompt: [`${base}\ntool commands: ${catalog.join(",")}`, ...append],
					toolCommandCatalogNames: catalog,
				};
			},
			getMcpServerInstructions: options.getMcpServerInstructions,
			canInspectMcpServer: options.canInspectMcpServer,
			toolCommands,
			skills: options.skills,
			reconcileSettingsGatedTools: options.reconcileSettingsGatedTools,
		});
		sessions.push(session);
		if (options.inlineDocs) {
			cfgToolsCommandDocs.set(session.settings, "builtins");
			cfgToolsCommandInline.set(session.settings, ["mcp__nucleus_*"]);
		}
		return {
			session,
			/** Per provider call: LLM-converted messages and system prompt. */
			contexts,
			systemPrompts,
			toolRegistry,
			toolCommands,
			isToolActive: (name: string) => activeToolNames.has(name),
			rebuilds: () => rebuildCount,
		};
	}

	it("rebuilds only when the rendered tool signature changes", async () => {
		const instructions = new Map([["nucleus", "v1 instructions"]]);
		const { session, rebuilds } = newSession({ getMcpServerInstructions: () => instructions });
		const expectRebuilds = async (count: number, run: Promise<void>) => {
			await run;
			expect(rebuilds()).toBe(count);
		};
		const refresh = (...tools: CustomTool[]) => session.refreshMCPTools(tools);
		const wired = (customWireName: string) => ({ ...mcp("search"), customWireName });
		await expectRebuilds(1, refresh(SEARCH));
		await expectRebuilds(1, refresh(mcp("search")));
		await expectRebuilds(2, refresh(mcp("a"), mcp("b")));
		// Non-built-in tools present in name order, so arrival order cannot reach the prompt.
		const prompt = session.systemPrompt;
		await expectRebuilds(2, refresh(mcp("b"), mcp("a")));
		expect(session.systemPrompt).toEqual(prompt);
		await expectRebuilds(3, refresh(mcp("search", "Search v2")));
		// Labels render into the prompt body (`{{label}}: \`{{name}}\``).
		await expectRebuilds(4, refresh({ ...mcp("search", "Search v2"), label: "new label" }));
		// `customWireName` is the model-facing name rendered via `toolPromptNames`.
		await expectRebuilds(5, refresh(wired("wire_v1")));
		await expectRebuilds(5, refresh(wired("wire_v1")));
		await expectRebuilds(6, refresh(wired("wire_v2")));
		await expectRebuilds(7, refresh(mcp("search")));
		// Settings-dependent built-ins (TaskTool, EditTool) expose `description` via getters read on every check.
		let disabled = "none";
		const dynamic = mcp("search");
		Object.defineProperty(dynamic, "description", { get: () => `dynamic disabled=${disabled}`, enumerable: true });
		const explain = mcp("explain");
		await expectRebuilds(8, refresh(dynamic, explain));
		await expectRebuilds(8, refresh(dynamic, explain));
		disabled = "plan,scout";
		await expectRebuilds(9, refresh(dynamic, explain));
		instructions.set("nucleus", "v2 instructions");
		await expectRebuilds(10, refresh(dynamic, explain));
		instructions.set("glean", "glean instructions");
		await expectRebuilds(11, refresh(dynamic, explain));
		await expectRebuilds(12, session.setActiveToolsByName(["read", dynamic.name]));
		await expectRebuilds(12, session.setActiveToolsByName(["read", dynamic.name]));
		await expectRebuilds(13, session.setActiveToolsByName(["read", dynamic.name, explain.name]));
		// Explicit refreshes pick up env-side changes invisible to the signature, then freshen it.
		await expectRebuilds(14, session.refreshBaseSystemPrompt());
		await expectRebuilds(14, refresh(dynamic, explain));
	});

	it("preserves disabled and enabled MCP tools across refreshes while enabling new tools", async () => {
		const { session } = newSession();
		const lookup = mcp("lookup");
		await session.refreshMCPTools([SEARCH, FETCH]);
		await session.setActiveToolsByName(["read", FETCH.name]);
		await session.refreshMCPTools([SEARCH, FETCH]);
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["read", FETCH.name]));
		expect(session.getEnabledToolNames()).not.toContain(SEARCH.name);

		await session.refreshMCPTools([SEARCH, FETCH, lookup]);
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["read", FETCH.name, lookup.name]));
		expect(session.getEnabledToolNames()).not.toContain(SEARCH.name);
	});

	/** Rebuild stub that parks its next call while armed until `release()`, then throws `error` if given. */
	function rebuildGate(armed = true) {
		let started = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let error: Error | undefined;
		return {
			arm(failure?: Error) {
				armed = true;
				error = failure;
				started = Promise.withResolvers();
				release = Promise.withResolvers();
			},
			started: () => started.promise,
			release: () => release.resolve(),
			rebuild: async (toolNames: string[]) => {
				if (armed) {
					armed = false;
					started.resolve();
					await release.promise;
					if (error) throw error;
				}
				return `tools:${toolNames.join(",")}`;
			},
		};
	}

	it.each(["restore snapshot", "preserve active"] as const)(
		"restores MCP tools after a failed vibe exit is retried (%s)",
		async exit => {
			const gate = rebuildGate(false);
			const { session } = newSession({
				rebuild: gate.rebuild,
				createVibeTools: () => [basicTool("vibe_spawn", "Spawn")],
			});
			const beforeVibe = session.getEnabledToolNames();
			await session.activateVibeTools(["read"]);
			await session.refreshMCPTools([FETCH]);
			expect(session.getActiveToolNames()).not.toContain(FETCH.name);

			const leaveVibe = () =>
				exit === "restore snapshot"
					? session.deactivateVibeTools(beforeVibe)
					: session.removeVibeToolsPreservingActive();
			gate.arm(new Error("prompt rebuild failed"));
			gate.release();
			await expect(leaveVibe()).rejects.toThrow("prompt rebuild failed");
			await leaveVibe();
			expect(session.getActiveToolNames()).toContain(FETCH.name);
		},
	);

	it("warns and keeps the stable winner when distinct MCP tools mint the same name", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { session, toolRegistry } = newSession();
		await session.refreshMCPTools([
			mcp("lookup", "Lookup from dotted", "foo.bar", "mcp__foo_bar_lookup"),
			mcp("lookup", "Lookup from underscored", "foo_bar", "mcp__foo_bar_lookup"),
		]);

		expect(toolRegistry.get("mcp__foo_bar_lookup")?.label).toBe("foo.bar/lookup");
		expect(warn).toHaveBeenCalledWith("MCP tool name collision; keeping stable winner", {
			name: "mcp__foo_bar_lookup",
			keptServer: "foo.bar",
			keptTool: "lookup",
			ignoredServer: "foo_bar",
			ignoredTool: "lookup",
		});
	});

	it.each([false, true])(
		"queues MCP refreshes behind an in-flight rebuild (disposed mid-flight: %p)",
		async dispose => {
			const gate = rebuildGate();
			const { session, toolRegistry, rebuilds } = newSession({ rebuild: gate.rebuild });
			const initialPrompt = [...session.systemPrompt];
			const initialToolNames = session.getActiveToolNames();
			const initialSearchTool = toolRegistry.get(SEARCH.name);
			const inFlightRefresh = session.refreshMCPTools([mcp("search")]);
			await gate.started();
			const queuedRefresh = session.refreshMCPTools([mcp("search"), FETCH]);
			// The queued rebuild cannot start until the in-flight refresh commits.
			expect(rebuilds()).toBe(1);
			if (dispose) session.beginDispose();
			gate.release();
			await Promise.all([inFlightRefresh, queuedRefresh]);
			if (!dispose) {
				expect(rebuilds()).toBe(2);
				expect(session.systemPrompt).toEqual(["tools:read,mcp__nucleus_fetch,mcp__nucleus_search"]);
				return;
			}
			// Disposal drops both the queued and the in-flight commit.
			expect(rebuilds()).toBe(1);
			expect(session.systemPrompt).toEqual(initialPrompt);
			expect(session.getActiveToolNames()).toEqual(initialToolNames);
			expect(toolRegistry.get(SEARCH.name)).toBe(initialSearchTool);
			expect(toolRegistry.has(FETCH.name)).toBe(false);
		},
	);

	it("serializes registry mutations and explicit refreshes, skipping aborted waiters", async () => {
		const releaseMutation = Promise.withResolvers<void>();
		const releaseStaleRefresh = Promise.withResolvers<void>();
		const lateTool = basicTool("late_prompt_tool", "Late Prompt Tool");
		const { session, toolRegistry } = newSession({
			rebuild: async toolNames => {
				if (!toolNames.includes(lateTool.name)) await releaseStaleRefresh.promise;
				return `tools:${toolNames.join(",")}`;
			},
		});
		const ran: string[] = [];
		const mutation = session.runToolRegistryMutation(async () => {
			await releaseMutation.promise;
			toolRegistry.set(lateTool.name, lateTool);
			await session.setActiveToolsByName([...session.getEnabledToolNames(), lateTool.name]);
		});
		const explicitRefresh = session.refreshBaseSystemPrompt();
		const controller = new AbortController();
		const abortedMutation = session.runToolRegistryMutation(async () => {
			ran.push("aborted");
		}, controller.signal);
		controller.abort(new Error("cancel queued mutation"));
		await expect(abortedMutation).rejects.toThrow("cancel queued mutation");
		const lastMutation = session.runToolRegistryMutation(async () => {
			ran.push("last");
		});
		await Promise.resolve();
		expect(ran).toEqual([]);

		releaseMutation.resolve();
		await mutation;
		releaseStaleRefresh.resolve();
		await Promise.all([explicitRefresh, lastMutation]);
		expect(ran).toEqual(["last"]);
		expect(session.systemPrompt).toEqual(["tools:read,late_prompt_tool,mcp__nucleus_search"]);
	});

	it("rebuilds generated guidance only when its ordered mounted MCP route projection changes", async () => {
		const { session, rebuilds } = newSession({
			toolCommands: true,
			getMcpServerInstructions: () =>
				new Map(Object.entries({ archive: "Archive instructions", nucleus: "Nucleus instructions" })),
			rebuild: (_toolNames, _tools, toolCommands) => {
				const { mappings } = projectMountedMCPToolCommandGuidance(
					collectMountedMCPToolRoutes(listToolCommands(toolCommands!)),
				);
				return `mounted:${mappings.map(mapping => `${mapping.label}=${mapping.path}`).join(",")}`;
			},
		});
		const ping = mcp("ping", "Ping silently", "silent");
		// Same label throughout; only server, tool name, or mounted name vary.
		const route = (tool: string, name?: string) => ({
			...mcp(tool, "Search nucleus", "archive", name),
			label: "nucleus/search",
		});
		const [S, P, F] = ['"search"=mcp__nucleus_search', '"ping"=mcp__silent_ping', '"fetch"=mcp__nucleus_fetch'];
		const L = '"lookup"=mcp__archive_lookup';
		const steps: [CustomTool[], number, string[]][] = [
			[[SEARCH], 1, [S]],
			// A new object with the same ordered route identity keeps the cached prompt.
			[[mcp("search")], 1, [S]],
			// Route guidance is independent of optional server instructions.
			[[mcp("search"), ping], 2, [S, P]],
			[[mcp("search"), FETCH, ping], 3, [F, S, P]],
			// Mounts present in name order, so a permuted catalog renders the same routes.
			[[FETCH, mcp("search"), ping], 3, [F, S, P]],
			[[mcp("search"), ping], 4, [S, P]],
			// Ownership alone is not rendered in the route projection.
			[[route("search", SEARCH.name), ping], 4, [S, P]],
			[[route("lookup", SEARCH.name), ping], 5, ['"lookup"=mcp__nucleus_search', P]],
			[[route("lookup"), ping], 6, [L, P]],
			[[route("lookup"), ping], 6, [L, P]],
			[[route("lookup")], 7, [L]],
		];
		for (const [tools, count, mappings] of steps) {
			await session.refreshMCPTools(tools);
			expect(rebuilds()).toBe(count);
			expect(session.systemPrompt).toEqual([`mounted:${mappings.join(",")}`]);
		}
	});

	it("skips rebuilds for omitted route mappings but keeps their capped summaries in the notice", async () => {
		const { session, contexts, rebuilds } = newSession({
			toolCommands: true,
			responses: 1,
			settings: { "tools.mcpLazyThreshold": 0 },
		});
		// Route guidance lists at most 64 mappings; zero-padded names keep name order equal to index order.
		const tools = Array.from({ length: 65 }, (_, index) =>
			mcp(
				`t${String(index).padStart(2, "0")}`,
				`Search ${index} ${"x".repeat(TOOL_COMMAND_EXTERNAL_DESCRIPTION_CAP * 3)} TAIL`,
			),
		);
		await session.refreshMCPTools(tools);
		const changedOmittedTool = {
			...mcp("renamed_tail", tools[64]!.description, "nucleus", "mcp__nucleus_t64"),
			label: tools[64]!.label,
		};
		await session.refreshMCPTools([...tools.slice(0, 64), changedOmittedTool]);
		expect(rebuilds()).toBe(1);

		// The overflow tool has no route line, so its capped notice summary is its only inventory.
		await session.prompt("hello");
		expectOneNotice(
			contexts[0],
			["- `mcp__nucleus_t64` —"],
			["TAIL", "- `mcp__nucleus_t00` —", "- `mcp__nucleus_t63` —"],
		);
	});

	it("keeps non-MCP tool-command mounts across MCP refreshes and out of the rebuild signature", async () => {
		const { session, toolRegistry, rebuilds, toolCommands } = newSession({ toolCommands: true });
		const plugin = discoverable("CaseAdd", "Case Add");
		const catalog = discoverable("catalog_lookup", "Catalog Lookup");
		toolRegistry.set(plugin.name, plugin);
		toolRegistry.set(catalog.name, catalog);
		toolCommands!.mountedNames.add(plugin.name);
		await session.refreshMCPTools([SEARCH]);
		// Mixed-case plugin names survive the MCP mount reconciliation.
		expect(session.getMountedToolCommandNames()).toContain(plugin.name);
		expect(session.getToolByName(plugin.name)).toBeDefined();

		// Ordinary mount changes travel through mount notices, not the MCP-route guidance signature.
		await session.setActiveToolPresentation(["read", "bash", SEARCH.name, catalog.name], [SEARCH.name, catalog.name]);
		expect(session.getMountedToolCommandNames()).toContain(catalog.name);
		await session.setActiveToolPresentation(["read", "bash", SEARCH.name], [SEARCH.name]);
		expect(session.getMountedToolCommandNames()).not.toContain(catalog.name);
		expect(rebuilds()).toBe(1);
	});

	const hintSkill: Skill = {
		name: "hint",
		description: "hint",
		filePath: "/s/SKILL.md",
		baseDir: "/s",
		source: "test",
	};

	it("keeps the committed prompt and skill hint when a refresh is declined or descriptor preparation throws", async () => {
		const { session, toolRegistry } = newSession({ skills: [hintSkill], rebuild: () => "uncommitted" });
		expect(session.getSkillHintVisible()).toBe(true);
		// A global pre-commit stage would publish false before the commit is refused.
		cfgSkillful.set(session.settings, false);
		await session.refreshBaseSystemPrompt(() => false);
		expect(session.getSkillHintVisible()).toBe(true);
		expect(session.systemPrompt).toEqual(["initial"]);

		Object.defineProperty(toolRegistry.get("read"), "description", {
			get: () => {
				throw new Error("descriptor unavailable");
			},
		});
		await expect(session.refreshBaseSystemPrompt()).rejects.toThrow("descriptor unavailable");
		expect(session.getSkillHintVisible()).toBe(true);
		expect(session.systemPrompt).toEqual(["initial"]);
	});

	it("renders the prompt from the candidate hint visibility before publishing it", async () => {
		const gate = rebuildGate();
		const { session } = newSession({
			skills: [hintSkill],
			// Inside the render frame getters see the candidate; outside, the committed value.
			rebuild: async toolNames => `${await gate.rebuild(toolNames)}|hint=${session.getSkillHintVisible()}`,
		});
		cfgSkillful.set(session.settings, false);
		const refresh = session.refreshBaseSystemPrompt();
		await gate.started();
		expect(session.getSkillHintVisible()).toBe(true);
		cfgSkillful.set(session.settings, true);
		gate.release();
		await refresh;
		expect(session.systemPrompt).toEqual(["tools:read,mcp__nucleus_search|hint=false"]);
		expect(session.getSkillHintVisible()).toBe(false);
	});

	it("presents the same tool surface whether an extension tool registers before or after MCP connects (#20327)", async () => {
		const snooze = mcp("snooze", "Snooze reminder", "reminders");
		const channel = discoverable("session_channel", "Session Channel");
		const launch = async (steps: ReadonlyArray<"reminders" | "nucleus" | "extension">) => {
			const { session, toolRegistry } = newSession({ toolCommands: true, exposeToolCommandCatalog: true });
			// Startup: no MCP server has answered yet.
			await session.refreshMCPTools([]);
			const connected: CustomTool[] = [];
			for (const step of steps) {
				if (step === "extension") {
					// What a `registerTool` from `session_start` does once it lands.
					toolRegistry.set(channel.name, channel);
					await session.setActiveToolPresentation(
						[...session.getEnabledToolNames(), channel.name],
						[...session.getMountedToolCommandNames(), channel.name],
					);
				} else {
					connected.push(step === "nucleus" ? SEARCH : snooze);
					// The MCP manager hands over its name-sorted snapshot.
					await session.refreshMCPTools([...connected].sort((x, y) => (x.name < y.name ? -1 : 1)));
				}
			}
			await session.refreshBaseSystemPrompt();
			return {
				evalToolNames: session.getAdvertisedEvalToolNames(),
				mounted: session.getMountedToolCommandNames(),
				systemPrompt: session.systemPrompt,
				tools: session.agent.state.tools.map(tool => tool.name),
			};
		};

		const extensionFirst = await launch(["extension", "reminders", "nucleus"]);
		expect(extensionFirst.evalToolNames).toEqual(["read", "bash", SEARCH.name, snooze.name, channel.name]);
		expect(await launch(["reminders", "extension", "nucleus"])).toEqual(extensionFirst);
		expect(await launch(["nucleus", "reminders", "extension"])).toEqual(extensionFirst);
	});

	it("suppresses routed mount notices; mid-conversation mounts and unmounts ride notices", async () => {
		const firstCallStarted = Promise.withResolvers<void>();
		const releaseFirstCall = Promise.withResolvers<void>();
		const { session, contexts, rebuilds } = newSession({
			toolCommands: true,
			responses: [
				async () => {
					firstCallStarted.resolve();
					await releaseFirstCall.promise;
					return { content: ["first answer"] };
				},
				{ content: ["second answer"] },
				{ content: ["third answer"] },
			],
		});

		// Mounting mid-request must not trigger a second, unsolicited provider call.
		const firstPrompt = session.prompt("hello");
		await firstCallStarted.promise;
		// SEARCH leaves the top-level roster (a rebuild); FETCH only adds a route, held out of the prompt.
		await session.refreshMCPTools([SEARCH]);
		await session.refreshMCPTools([SEARCH, FETCH]);
		releaseFirstCall.resolve();
		await firstPrompt;
		expect(rebuilds()).toBe(1);
		expect(contexts).toHaveLength(1);
		expect(mountNoticesIn(contexts[0])).toHaveLength(0);

		// SEARCH is already listed by the rebuilt prompt's route guidance; FETCH is not.
		await session.prompt("again");
		expectOneNotice(contexts[1], [FETCH.name], [`- \`${SEARCH.name}\``]);

		await session.refreshMCPTools([SEARCH]);
		expect(rebuilds()).toBe(1);
		expect(contexts).toHaveLength(2);
		await session.prompt("third");
		expectOneNotice(addedIn(contexts, 2), ["Unavailable; invocations fail:", FETCH.name], ["Available tools."]);
	});

	it("holds mid-conversation instruction changes out of the prompt until a rebuild absorbs them", async () => {
		const instructions = new Map([["nucleus", "nucleus v1"]]);
		const { session, contexts, rebuilds } = newSession({
			getMcpServerInstructions: () => instructions,
			responses: 3,
		});
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("one");

		// A rebuild for another reason renders the live set, so no notice repeats it.
		instructions.set("glean", "glean v1");
		await session.refreshBaseSystemPrompt();
		await session.prompt("two");
		expect(instructionNoticesIn(addedIn(contexts, 1))).toEqual([]);

		const built = rebuilds();
		instructions.set("nucleus", "nucleus v2");
		instructions.delete("glean");
		await session.refreshMCPTools([SEARCH]);
		expect(rebuilds()).toBe(built);
		await session.prompt("three");
		const [notice, ...rest] = instructionNoticesIn(addedIn(contexts, 2));
		expect(rest).toEqual([]);
		expect(notice).toContain("nucleus v2");
		expect(notice).toContain("Withdrawn; those servers' earlier instructions no longer apply:\n- `glean`");
	});

	it("tracks collapsed server instruction revisions across initial point, refetch, withdrawal, and re-expand", async () => {
		const instructions = new Map<string, string>();
		const { session, contexts, rebuilds } = newSession({
			toolCommands: true,
			getMcpServerInstructions: () => instructions,
			canInspectMcpServer: () => true,
			settings: { "tools.mcpLazyThreshold": 3 },
			responses: 8,
		});
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("one");
		const built = rebuilds();

		// A server with spaces in its name connecting mid-conversation lands above the threshold:
		// its tools collapse, and the notice shell-quotes the `o2ctl mcp help` argument.
		const bulkServer = "MaaS Slack";
		const bulkTools = ["a", "b", "c", "d"].map(tool =>
			mcp(tool, `Bulk ${tool}`, bulkServer, `mcp__maas_slack_${tool}`),
		);
		instructions.set(bulkServer, "Bulk v1 instructions.");
		await session.refreshMCPTools([SEARCH, ...bulkTools]);
		expect(rebuilds()).toBe(built);
		await session.prompt("two");
		const [initialNotice, ...initialRest] = instructionNoticesIn(addedIn(contexts, 1));
		expect(initialRest).toEqual([]);
		expect(initialNotice).toContain("run `o2ctl mcp help <server>` for a server's instructions");
		expect(initialNotice).toContain("- `MaaS Slack`: run `o2ctl mcp help 'MaaS Slack'`");
		expect(initialNotice).not.toContain("supersedes");
		expect(initialNotice).not.toContain("Bulk v1 instructions.");

		// Unchanged v1 stays silent.
		await session.prompt("three");
		expect(instructionNoticesIn(addedIn(contexts, 2))).toEqual([]);

		// Reconnect updating v1 -> v2 while still collapsed emits a refetch notice without inlining v2.
		instructions.set(bulkServer, "Bulk v2 instructions.");
		await session.prompt("four");
		const [refetchNotice, ...refetchRest] = instructionNoticesIn(addedIn(contexts, 3));
		expect(refetchRest).toEqual([]);
		expect(refetchNotice).toContain("- `MaaS Slack`: updated; re-run `o2ctl mcp help 'MaaS Slack'`");
		expect(refetchNotice).not.toContain("Bulk v2 instructions.");

		// Unchanged v2 stays silent.
		await session.prompt("five");
		expect(instructionNoticesIn(addedIn(contexts, 4))).toEqual([]);

		// Reconnect withdrawing instructions while still collapsed emits a withdrawal notice.
		instructions.delete(bulkServer);
		await session.prompt("six");
		const [withdrawnNotice, ...withdrawnRest] = instructionNoticesIn(addedIn(contexts, 5));
		expect(withdrawnRest).toEqual([]);
		expect(withdrawnNotice).toContain(
			"Withdrawn; those servers' earlier instructions no longer apply:\n- `MaaS Slack`",
		);

		// Expanding back to inline with v3 inlines instructions and clears pointed state,
		// so re-collapsing later with v4 supersedes cleanly.
		instructions.set(bulkServer, "Bulk v3 instructions.");
		await session.refreshMCPTools([SEARCH, bulkTools[0]!]);
		await session.prompt("seven");
		const [expandedNotice, ...expandedRest] = instructionNoticesIn(addedIn(contexts, 6));
		expect(expandedRest).toEqual([]);
		expect(expandedNotice).toContain("### MaaS Slack\nBulk v3 instructions.");

		instructions.set(bulkServer, "Bulk v4 instructions.");
		await session.refreshMCPTools([SEARCH, ...bulkTools]);
		await session.prompt("eight");
		const [recollapsedNotice, ...recollapsedRest] = instructionNoticesIn(addedIn(contexts, 7));
		expect(recollapsedRest).toEqual([]);
		expect(recollapsedNotice).toContain(
			"- `MaaS Slack`: updated; supersedes its earlier inline instructions — re-run `o2ctl mcp help 'MaaS Slack'`",
		);
		expect(recollapsedNotice).not.toContain("Bulk v4 instructions.");
	});

	it("marks inline instructions superseded when a reconnect collapses their server with updated instructions", async () => {
		const instructions = new Map([["nucleus", "nucleus v1"]]);
		const { session, contexts, rebuilds } = newSession({
			toolCommands: true,
			getMcpServerInstructions: () => instructions,
			canInspectMcpServer: () => true,
			settings: { "tools.mcpLazyThreshold": 3 },
			responses: 3,
		});
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("one");
		const built = rebuilds();

		instructions.set("nucleus", "nucleus v2");
		await session.refreshMCPTools([SEARCH, FETCH, mcp("list"), mcp("read")]);
		expect(rebuilds()).toBe(built);
		await session.prompt("two");
		const [notice, ...rest] = instructionNoticesIn(addedIn(contexts, 1));
		expect(rest).toEqual([]);
		expect(notice).toContain("run `o2ctl mcp help <server>` for a server's instructions");
		expect(notice).toContain("- `nucleus`: updated; supersedes its earlier inline instructions");
		expect(notice).not.toContain("nucleus v2");

		await session.prompt("three");
		expect(instructionNoticesIn(addedIn(contexts, 2))).toEqual([]);
	});

	it("sends no notice when a server collapses with the inline instructions the model already holds", async () => {
		const instructions = new Map([["nucleus", "nucleus v1"]]);
		const { session, contexts } = newSession({
			toolCommands: true,
			getMcpServerInstructions: () => instructions,
			canInspectMcpServer: () => true,
			settings: { "tools.mcpLazyThreshold": 3 },
			responses: 2,
		});
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("one");
		await session.refreshMCPTools([SEARCH, FETCH, mcp("list"), mcp("read")]);
		await session.prompt("two");
		expect(instructionNoticesIn(addedIn(contexts, 1))).toEqual([]);
	});

	it("announces a server mounted by a tool call before the run's next model call", async () => {
		const instructions = new Map<string, string>();
		let mount = async (): Promise<void> => {};
		const probe: AgentTool = {
			...basicTool("mount_probe", "Mount Probe"),
			async execute() {
				await mount();
				return { content: [{ type: "text", text: "mounted" }] };
			},
		};
		const { session, contexts, systemPrompts, rebuilds } = newSession({
			toolCommands: true,
			extraTools: [probe],
			getMcpServerInstructions: () => instructions,
			responses: [
				{ content: [{ type: "toolCall", name: probe.name, arguments: { value: "fetch" } }] },
				{ content: ["done"] },
				{ content: ["again"] },
			],
		});
		await session.refreshMCPTools([SEARCH]);
		const built = rebuilds();
		mount = async () => {
			instructions.set("nucleus", "Fetch URLs with fetch.");
			await session.refreshMCPTools([SEARCH, FETCH]);
		};

		await session.prompt("mount fetch");
		expect(rebuilds()).toBe(built);
		expect(systemPrompts[1]).toEqual(systemPrompts[0]);
		expectOneNotice(contexts[1], [FETCH.name], [`- \`${SEARCH.name}\``]);
		expect(instructionNoticesIn(contexts[1])).toEqual([expect.stringContaining("Fetch URLs with fetch.")]);

		// Delivered once: the next user prompt repeats neither.
		await session.prompt("next");
		expect(mountNoticesIn(addedIn(contexts, 2))).toEqual([]);
		expect(instructionNoticesIn(addedIn(contexts, 2))).toEqual([]);
	});

	it("delivers one coalesced notice with inline docs, matching its pre-prompt estimate", async () => {
		const { session, contexts } = newSession({ toolCommands: true, responses: 1, inlineDocs: true });
		const maintenanceMessages: AgentMessage[][] = [];
		const maintenanceSpy = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementation(async messages => {
				maintenanceMessages.push([...messages]);
			});

		// FETCH mounts and unmounts before the model hears of it, so the notice omits it in both directions.
		await session.refreshMCPTools([SEARCH]);
		await session.refreshMCPTools([SEARCH, FETCH]);
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("hello");
		expect(maintenanceSpy).toHaveBeenCalledTimes(1);
		const estimated = maintenanceMessages[0]!.find(
			(message): message is CustomMessage => message.role === "custom" && message.customType === NOTICE,
		);
		expect(textOf(estimated!.content)).toContain("## mcp__nucleus_search");
		expect(textOf(estimated!.content)).toContain("Usage:");
		expectOneNotice(
			contexts[0],
			["## mcp__nucleus_search", "Usage:"],
			[FETCH.name, "Unavailable; invocations fail:"],
		);
	});

	it.each<[string, CustomTool[], string]>([
		["a new mount", [SEARCH, FETCH], FETCH.name],
		// Same mount set and schema-excluding signature, so the revision never moves; only the docs differ.
		[
			"a same-name schema replacement",
			[mcp("search", "Search nucleus, reconnected with new docs")],
			"reconnected with new docs",
		],
	])("defers a mount notice changed by %s after its pre-prompt preview", async (_change, during, expected) => {
		const { session, contexts } = newSession({ toolCommands: true, responses: 2, inlineDocs: true });
		await session.refreshMCPTools([SEARCH]);

		// The change lands after the only context-size check; delivering it would add unbudgeted docs.
		duringMaintenance(() => session.refreshMCPTools(during));
		await session.prompt("first");
		expect(mountNoticesIn(contexts[0])).toHaveLength(0);

		// The next user turn re-previews the complete coalesced delta and delivers it.
		await session.prompt("second");
		expectOneNotice(contexts[1], [SEARCH.name, expected, "Usage:"]);
	});

	it("never notices catalog tools the rebuild exposes, nor ones unmounted before delivery (#7139)", async () => {
		const { session, contexts } = newSession({ toolCommands: true, responses: 3, exposeToolCommandCatalog: true });
		// The pending add is only marked announced at delivery, so an unmount coalesces it away.
		await session.refreshMCPTools([FETCH]);
		await session.refreshMCPTools([]);
		await session.prompt("hi");
		// A rebuild (here an explicit one) renders the mounted catalog, so a notice would duplicate it verbatim.
		await session.refreshMCPTools([SEARCH]);
		await session.refreshBaseSystemPrompt();
		await session.prompt("again");
		expect(session.systemPrompt.join("\n")).toContain(SEARCH.name);
		await session.refreshMCPTools([SEARCH, FETCH]);
		await session.refreshBaseSystemPrompt();
		await session.prompt("third");
		expect(session.systemPrompt.join("\n")).toContain(FETCH.name);
		expect(contexts.flatMap(messages => mountNoticesIn(messages))).toEqual([]);
		expect(noticeMessages(session)).toHaveLength(0);
	});

	it("keeps a prefix-bound prompt and eval description fixed while a held MCP mount is announced", async () => {
		const { session, contexts, systemPrompts } = newSession({
			toolCommands: true,
			responses: 3,
			prefixBound: true,
			exposeToolCommandCatalog: true,
		});
		const evalTool = new EvalTool({
			cwd: process.cwd(),
			hasUI: false,
			settings: session.settings,
			getSessionFile: () => null,
			getAdvertisedEvalToolNames: () => session.getAdvertisedEvalToolNames(),
		} as ToolSession);
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("hi");
		const boundDescription = evalTool.description;
		const boundPrompt = session.systemPrompt;
		expect(boundDescription).toContain(SEARCH.name);

		await session.refreshMCPTools([SEARCH, FETCH]);
		await session.prompt("again");
		// The cached prefix keeps its bytes; the new tool is callable from cells and announced.
		expect(evalTool.description).toBe(boundDescription);
		expect(session.systemPrompt).toEqual(boundPrompt);
		expect(session.getToolForEvalBridge(FETCH.name)).toBeDefined();
		expect(mountNoticesIn(contexts[1]).join("\n")).toContain(FETCH.name);

		// e.g. a body-only `manage_skill update`: nothing the prompt renders changed.
		await session.refreshBaseSystemPrompt();
		await session.prompt("third");
		expect(evalTool.description).toBe(boundDescription);
		expect(systemPrompts[2]).toEqual(systemPrompts[0]);
	});

	it.each([
		{ prefixBound: true, inFlight: false },
		{ prefixBound: true, inFlight: true },
		{ prefixBound: false, inFlight: false },
	])("withdraws a judge-gated find (%o)", async ({ prefixBound, inFlight }) => {
		let findAllowed = true;
		const reject = async () => {
			findAllowed = false;
			await session.reconcileBuiltinTools({ refreshPrompt: false });
		};
		const { session, systemPrompts, toolRegistry, isToolActive } = newSession({
			// In flight: the rejection lands after the first request captured its prompt, before its reply.
			responses: [
				async () => {
					if (inFlight) await reject();
					return { content: ["ok"] };
				},
				{ content: ["ok"] },
			],
			prefixBound,
			extraTools: [basicTool("find", "Find"), basicTool("glob", "Glob")],
			// What `sdk.ts` does once the judge role rejects the account under `find.enabled: auto`.
			reconcileSettingsGatedTools: async () => {
				const removed = findAllowed || !toolRegistry.delete("find") ? [] : ["find"];
				return { added: [], removed, toolCommands: undefined };
			},
		});
		const glob = new GlobTool({
			cwd: process.cwd(),
			hasUI: false,
			settings: session.settings,
			getSessionFile: () => null,
			isToolActive,
			get findHintVisible() {
				return session.getFindHintVisible();
			},
		} as ToolSession);
		toolRegistry.set("glob", glob as AgentTool);
		await session.setActiveToolsByName(session.getActiveToolNames());
		const boundDescription = glob.description;
		expect(boundDescription).toContain(FIND_HINT);
		await session.prompt("hi");

		if (!inFlight) await reject();
		await session.prompt("again");

		expect(session.getActiveToolNames()).not.toContain("find");
		if (prefixBound) {
			// Bound signed thinking survives only if the prefix keeps its bytes.
			expect(systemPrompts[1]).toEqual(systemPrompts[0]);
			expect(glob.description).toBe(boundDescription);
		} else {
			expect(systemPrompts[1]?.join("\n")).not.toContain("find");
			expect(glob.description).not.toContain(FIND_HINT);
		}
	});

	it("rebuilds the prompt after a first request a model-call gate refused before sending", async () => {
		const { session, systemPrompts, toolRegistry } = newSession({
			responses: 1,
			prefixBound: true,
			extraTools: [basicTool("find", "Find")],
			reconcileSettingsGatedTools: async () => ({
				added: [],
				removed: toolRegistry.delete("find") ? ["find"] : [],
				toolCommands: undefined,
			}),
		});
		await session.setActiveToolsByName(session.getActiveToolNames());
		session.agent.setBeforeModelCall(() => ({ stop: true }));
		await session.prompt("hi");
		session.agent.setBeforeModelCall(undefined);

		await session.reconcileBuiltinTools({ refreshPrompt: false });
		await session.prompt("again");

		// Nothing was sent, so no signed thinking is bound to the prompt that listed `find`.
		expect(systemPrompts.at(-1)?.join("\n")).not.toContain("find");
	});

	it.each([false, true])(
		"delivers a pending mount despite a maintenance rebuild (before_agent_start override: %p)",
		async override => {
			const replacementPrompt = ["extension replacement"];
			const { session, contexts, systemPrompts } = newSession({
				toolCommands: true,
				responses: 2,
				exposeToolCommandCatalog: true,
				beforeAgentStartSystemPrompt: override ? replacementPrompt : undefined,
			});
			await session.refreshMCPTools([SEARCH]);
			// Maintenance rebuilds the catalog after the preview, advancing its revision.
			const maintenance = duringMaintenance(() => session.refreshBaseSystemPrompt());
			await session.prompt("first");
			expect(maintenance).toHaveBeenCalledTimes(1);
			if (override) {
				// The override hides the rebuilt catalog, so the notice is the only channel and must not be deferred (#7139).
				expect(systemPrompts[0]).toEqual(replacementPrompt);
				expectOneNotice(contexts[0], [SEARCH.name]);
				return;
			}
			expect(systemPrompts[0]?.join("\n")).toContain(SEARCH.name);
			expect(mountNoticesIn(contexts[0])).toHaveLength(0);
			// The model learned the tool from the base prompt, so unmounting must announce, not cancel the stale add.
			await session.refreshMCPTools([]);
			await session.prompt("second");
			expectOneNotice(contexts[1], ["Unavailable; invocations fail:", SEARCH.name]);
		},
	);

	it("sends no mount notice for commands a before_agent_start override keeps from the base catalog", async () => {
		const { session, contexts, systemPrompts } = newSession({
			toolCommands: true,
			responses: 1,
			exposeToolCommandCatalog: true,
			beforeAgentStartSystemPrompt: base => [...base, "extension policy"],
		});
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("first");
		// The appended override still ships the catalog; repeating it as a notice doubles its tokens (#21168).
		expect(systemPrompts[0]?.at(-1)).toBe("extension policy");
		expect(systemPrompts[0]?.join("\n")).toContain(SEARCH.name);
		expect(mountNoticesIn(contexts[0])).toHaveLength(0);
	});

	it("sends no mount notice when a before_agent_start override rewrites only blocks after the catalog's", async () => {
		const { session, contexts, systemPrompts } = newSession({
			toolCommands: true,
			responses: 1,
			exposeToolCommandCatalog: true,
			beforeAgentStartSystemPrompt: base => [base[0], ...base.slice(1).map(() => "rewritten"), "extension policy"],
		});
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("first");
		expect(systemPrompts[0]?.[0]).toContain(SEARCH.name);
		expect(mountNoticesIn(contexts[0])).toHaveLength(0);
	});

	it.each([
		["keeps", (base: string[]) => [...base, "extension policy"], 0],
		["rewrites", (base: string[]) => [base[0]!, ...base.slice(1).map(() => "rewritten")], 1],
	])(
		"announces a routed command only when a before_agent_start override %s the route block",
		async (_shape, override, notices) => {
			const { session, contexts } = newSession({
				toolCommands: true,
				responses: 1,
				appendBlock: "mcp routes",
				beforeAgentStartSystemPrompt: override,
			});
			await session.refreshMCPTools([SEARCH]);
			await session.prompt("first");
			expect(mountNoticesIn(contexts[0])).toHaveLength(notices);
		},
	);

	it("seeds announced tool commands from resumed history, resets them on /new, and keeps queued ones across a branch", async () => {
		const prior: AgentMessage = {
			role: "custom",
			customType: NOTICE,
			content: "Tool command inventory changed.\n\n- `mcp__nucleus_search`",
			details: { added: [SEARCH.name], removed: ["mcp__retired"] },
			attribution: "agent",
			display: false,
			timestamp: 1,
		};
		const { session, contexts, toolCommands } = newSession({
			toolCommands: true,
			responses: 4,
			inlineDocs: true,
			initialMessages: [prior],
		});
		const noticeTexts = () => noticeMessages(session).map(notice => textOf(notice.content));
		// Re-splicing a redundant notice after resume busts the provider prompt-cache prefix.
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("hello");
		expect(noticeMessages(session)).toEqual([prior]);
		expect(mountNoticesIn(contexts[0])).toHaveLength(1);
		// A genuinely new tool still announces, and only for itself.
		await session.refreshMCPTools([SEARCH, FETCH]);
		await session.prompt("again");
		expect(noticeTexts()).toHaveLength(2);
		expect(noticeTexts()[1]).toContain(FETCH.name);
		expect(noticeTexts()[1]).not.toContain(SEARCH.name);

		// A resume/reconnect rebuilds the mount set; the announced baseline resets with the transcript.
		await session.newSession();
		toolCommands!.mountedNames.clear();
		await session.refreshMCPTools([SEARCH]);
		await session.prompt("world");
		expect(noticeTexts()).toEqual([expect.stringContaining(SEARCH.name)]);

		// `branch()` does not rebuild the base prompt, so the queued delta is the only channel.
		await session.refreshMCPTools([SEARCH, FETCH]);
		await session.branch(session.getUserMessagesForBranching().at(-1)!.entryId);
		await session.prompt("branched");
		expect(noticeTexts().at(-1)).toContain(FETCH.name);
	});

	function captureToolCommandNotices(session: AgentSession): string[] {
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "toolCommands") notices.push(event.message);
		});
		return notices;
	}

	it.each([
		["quiet startup", cfgStartupQuiet, true],
		["tools.commandNotices off", cfgToolsCommandNotices, false],
	] as const)("keeps mount deltas model-visible without rendering them under %s", async (_label, setting, value) => {
		const { session, contexts } = newSession({ toolCommands: true, responses: 1, inlineDocs: true });
		setting.set(session.settings, value);
		const notices = captureToolCommandNotices(session);

		await session.refreshMCPTools([SEARCH]);
		expect(notices).toEqual([]);
		await session.prompt("hello");
		expectOneNotice(contexts[0], [SEARCH.name]);
	});

	it("keeps a startup MCP server's first mounts model-visible without rendering them", async () => {
		const { session, contexts, toolRegistry } = newSession({ toolCommands: true, responses: 1, inlineDocs: true });
		cfgToolsCommandNotices.set(session.settings, true);
		const notices = captureToolCommandNotices(session);

		// The startup connect's own "MCP finished" line reports the servers, so a mount list is noise.
		let nucleusStarting = true;
		session.setMCPStartupMounts(name => nucleusStarting && name.startsWith("mcp__nucleus_"));
		await session.refreshMCPTools([SEARCH]);
		expect(notices).toEqual([]);
		// Non-MCP tool commands and tools of servers not starting are changes the user sees.
		const catalog = discoverable("catalog_lookup", "Catalog Lookup");
		toolRegistry.set(catalog.name, catalog);
		await session.setActiveToolPresentation(["read", "bash", SEARCH.name, catalog.name], [SEARCH.name, catalog.name]);
		const lookup = mcp("lookup", "Look up atlas", "atlas");
		await session.refreshMCPTools([SEARCH, lookup]);
		expect(notices).toEqual(["Tool commands: added catalog_lookup", "Tool commands: added mcp__atlas_lookup"]);
		await session.prompt("hello");
		expectOneNotice(contexts[0], [SEARCH.name]);

		// Once nucleus is past its startup, its later mounts are changes too.
		nucleusStarting = false;
		await session.refreshMCPTools([SEARCH, lookup, FETCH]);
		expect(notices.at(-1)).toBe("Tool commands: added mcp__nucleus_fetch");
	});

	it("updates live active-tool predicates before rebuilding and restores them when the rebuild fails", async () => {
		const gate = rebuildGate(false);
		const { session, toolRegistry, isToolActive } = newSession({
			toolCommands: true,
			extraTools: [basicTool("grep", "Grep")],
			rebuild: async (toolNames, tools) => `${await gate.rebuild(toolNames)}|${tools.get("bash")?.description}`,
		});
		Object.defineProperty(toolRegistry.get("bash"), "description", {
			get: () => (isToolActive("grep") ? "bash sees grep" : "bash hides grep"),
		});
		await session.setActiveToolsByName(["read", "bash"]);
		expect(session.agent.state.systemPrompt).toEqual(["tools:read,bash|bash hides grep"]);

		gate.arm(new Error("rebuild failed"));
		const deactivation = session.setActiveToolsByName(["read"]);
		try {
			await gate.started();
			expect(isToolActive("bash")).toBe(false);
			expect(session.getActiveToolNames()).toContain("bash");
		} finally {
			gate.release();
		}
		await expect(deactivation).rejects.toThrow("rebuild failed");
		expect(isToolActive("bash")).toBe(true);
		expect(session.getActiveToolNames()).toContain("bash");
	});

	it("rolls back MCP and RPC catalog replacements when the prompt rebuild fails", async () => {
		let failRebuild = false;
		const { session } = newSession({
			toolCommands: true,
			rebuild: toolNames => {
				if (failRebuild) throw new Error("rebuild failed");
				return `tools:${toolNames.join(",")}`;
			},
		});
		// Non-discoverable RPC tools stay active top-level, so the replacement alone changes the signature.
		const replace = async (version: string) => {
			await session.refreshMCPTools([mcp(version)]);
			await session.refreshRpcHostTools([basicTool(`rpc_${version}`, `RPC ${version}`)]);
		};
		const names = ["mcp__nucleus_old", "rpc_old", "mcp__nucleus_new", "rpc_new"];
		const [mcpOld, rpcOld, mcpNew, rpcNew] = names;
		const surface = () => ({
			registered: names.filter(name => session.getToolByName(name)),
			mounted: session.getMountedToolCommandNames().filter(name => names.includes(name)),
			active: session.getActiveToolNames().filter(name => name.startsWith("rpc_")),
		});
		await replace("old");
		failRebuild = true;
		await expect(session.refreshMCPTools([mcp("new")])).rejects.toThrow("rebuild failed");
		await expect(session.refreshRpcHostTools([basicTool(rpcNew!, "RPC new")])).rejects.toThrow("rebuild failed");
		expect(surface()).toEqual({ registered: [mcpOld, rpcOld], mounted: [mcpOld], active: [rpcOld] });

		failRebuild = false;
		await replace("new");
		expect(surface()).toEqual({ registered: [mcpNew, rpcNew], mounted: [mcpNew], active: [rpcNew] });
	});

	it("rebuilds when a direct or mounted RPC reader gains skill URI capability", async () => {
		// `readsSkillUris` drives skill catalog/URI guidance, even for discoverable tools mounted as commands.
		const { session, rebuilds } = newSession({ toolCommands: true });
		for (const plain of [basicTool("rpc_read", "RPC Read"), discoverable("rpc_reader", "RPC Reader")]) {
			await session.refreshRpcHostTools([plain]);
			const before = rebuilds();
			await session.refreshRpcHostTools([{ ...plain, readsSkillUris: true } as AgentTool]);
			expect(rebuilds()).toBeGreaterThan(before);
		}
		expect(session.getMountedToolCommandNames()).toContain("rpc_reader");
	});

	it("skips prompt rebuild on a no-op reconcileBuiltinTools while still rebuilding when live tool metadata changes", async () => {
		let mode = "hashline";
		const editTool = basicTool("edit", "Edit");
		Object.defineProperty(editTool, "description", { get: () => `edit:${mode}` });
		const { session, rebuilds, systemPrompts } = newSession({
			responses: 3,
			prefixBound: true,
			extraTools: [editTool],
			rebuild: (toolNames, tools) => `tools:${toolNames.join(",")}|${tools.get("edit")?.description ?? ""}`,
			reconcileSettingsGatedTools: async () => ({ added: [], removed: [], toolCommands: undefined }),
		});

		await session.setActiveToolsByName(session.getActiveToolNames());
		await session.prompt("turn 1");
		const rebuildsAfterTurn1 = rebuilds();

		// A no-op settings-gated reconcile (e.g. raising task.maxRecursionDepth from 1 to 2 at depth 0)
		// leaves the tool roster and metadata unchanged, so it must not rebuild the cached prompt prefix.
		await session.reconcileBuiltinTools();
		expect(rebuilds()).toBe(rebuildsAfterTurn1);
		await session.prompt("turn 2");
		expect(systemPrompts[1]).toEqual(systemPrompts[0]);

		// Changing live tool metadata (e.g. edit.mode or eval.py) with an empty add/remove delta
		// still rebuilds on an explicit reconcile even when the transcript is prefix-bound.
		mode = "patch";
		await session.reconcileBuiltinTools();
		expect(rebuilds()).toBe(rebuildsAfterTurn1 + 1);
		await session.prompt("turn 3");
		expect(systemPrompts[2]).toEqual([expect.stringContaining("edit:patch")]);
	});

	it("re-renders the catalog against the metadata a rebuild rendered, not what it read before rendering", async () => {
		let timeout = 30;
		const probe = basicTool("probe", "Probe");
		Object.defineProperty(probe, "description", { get: () => `probe timeout=${timeout}` });
		const { session, rebuilds } = newSession({
			extraTools: [probe],
			toolCatalog: true,
			// A setting flips while the prompt renders, as a settings write landing mid-rebuild.
			rebuild: names => {
				timeout = 60;
				return `tools:${names.join(",")}`;
			},
		});
		await session.refreshBaseSystemPrompt();
		expect(rebuilds()).toBe(1);

		// Reverted before the queued catalog check runs: the committed catalog still shows 60.
		timeout = 30;
		await session.refreshToolCatalog();
		expect(rebuilds()).toBe(2);

		// The re-render committed what it rendered; nothing changed since.
		await session.refreshToolCatalog();
		expect(rebuilds()).toBe(2);
	});

	it("preserves prefix-bound freezing for later implicit changes after a startup no-op reconcileBuiltinTools", async () => {
		let findAllowed = true;
		const { session, rebuilds, systemPrompts, toolRegistry } = newSession({
			responses: 2,
			prefixBound: true,
			extraTools: [basicTool("find", "Find")],
			reconcileSettingsGatedTools: async () => {
				const removed = findAllowed || !toolRegistry.delete("find") ? [] : ["find"];
				return { added: [], removed, toolCommands: undefined };
			},
		});

		// No prior apply occurred; a startup no-op reconcile skips rebuilding and adopts the startup signature.
		await session.reconcileBuiltinTools();
		expect(rebuilds()).toBe(0);

		await session.prompt("turn 1");
		expect(rebuilds()).toBe(0);

		// After a prefix-bound reply, an implicit roster change must freeze the prompt rather than rebuilding.
		findAllowed = false;
		await session.reconcileBuiltinTools({ refreshPrompt: false });
		expect(rebuilds()).toBe(0);
		expect(session.getActiveToolNames()).not.toContain("find");

		await session.prompt("turn 2");
		expect(systemPrompts[1]).toEqual(systemPrompts[0]);
	});
});
