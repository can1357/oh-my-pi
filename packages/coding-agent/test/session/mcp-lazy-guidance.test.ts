import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { ShellCommandRequest } from "@oh-my-pi/pi-natives";
import { type TSchema, Type } from "@sinclair/typebox";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type {
	MCPManagerApi,
	MCPServerDetail,
	MCPServerSummary,
	MCPToolScope,
} from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import { runO2ctlCommand } from "@oh-my-pi/pi-coding-agent/o2ctl/index";
import mcpToolCommandGuidanceTemplate from "../../src/prompts/system/mcp-tool-command-guidance.md" with { type: "text" };
import {
	type MountedMCPToolRoute,
	projectMountedMCPToolCommandGuidance,
} from "@oh-my-pi/pi-coding-agent/session/session-tools";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgToolsMcpLazyThreshold } from "@oh-my-pi/pi-coding-agent/tools/settings";
import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { prompt } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const SHELL_CWD = path.resolve("/work/project");
const CAPS = { services: true, mcp: true };

function makeRoute(server: string, tool: string): MountedMCPToolRoute {
	return {
		mcpServerName: server,
		mcpToolName: tool,
		name: `mcp__${server}_${tool}`,
	};
}

function makeMcpTool(
	server: string,
	tool: string,
	description: string,
	parameters: TSchema = Type.Object({
		query: Type.String({ description: "Search query text" }),
		limit: Type.Optional(Type.Number({ description: "Max results" })),
	}),
): CustomTool<TSchema, MCPToolDetails> & { mcpServerName: string; mcpToolName: string } {
	return {
		name: `mcp__${server}_${tool}`,
		label: `${server}/${tool}`,
		description,
		parameters,
		mcpServerName: server,
		mcpToolName: tool,
		async execute() {
			return { content: [{ type: "text", text: "ok" }] };
		},
	};
}

function mcpRequest(argv: string[]): ShellCommandRequest {
	return { name: "o2ctl", argv: ["mcp", ...argv], cwd: SHELL_CWD, stdin: "" };
}

describe("cfgToolsMcpLazyThreshold", () => {
	it("defaults to 10 and validates non-negative integers", () => {
		const settings = Settings.isolated();
		expect(cfgToolsMcpLazyThreshold.get(settings)).toBe(10);

		for (const valid of [0, 1, 10, 50]) {
			expect(() => cfgToolsMcpLazyThreshold.set(settings, valid)).not.toThrow();
			expect(cfgToolsMcpLazyThreshold.get(settings)).toBe(valid);
		}
		for (const invalid of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
			expect(() => cfgToolsMcpLazyThreshold.set(settings, invalid as never)).toThrow(/non-negative integer/);
		}
	});
});

describe("projectMountedMCPToolCommandGuidance", () => {
	it("lists tools individually when threshold is 0, omitted, or count is at/below threshold", () => {
		const routes = Array.from({ length: 12 }, (_, idx) =>
			makeRoute(idx < 6 ? "alpha" : "beta", `tool_${String(idx).padStart(2, "0")}`),
		);

		const omitted = projectMountedMCPToolCommandGuidance(routes);
		expect(omitted.mappings).toHaveLength(12);
		expect(omitted.collapsedServers).toEqual([]);
		expect(omitted.hasOmittedMappings).toBe(false);

		const disabled = projectMountedMCPToolCommandGuidance(routes, { lazyThreshold: 0 });
		expect(disabled.mappings).toHaveLength(12);
		expect(disabled.collapsedServers).toEqual([]);

		const exactBoundary = projectMountedMCPToolCommandGuidance(routes, { lazyThreshold: 12 });
		expect(exactBoundary.mappings).toHaveLength(12);
		expect(exactBoundary.collapsedServers).toEqual([]);
	});

	it("collapses into deterministic server-level entries when total count exceeds threshold", () => {
		const routesA: MountedMCPToolRoute[] = [
			makeRoute("zeta", "z_two"),
			makeRoute("alpha", "d_fourth"),
			makeRoute("alpha", "b_second"),
			makeRoute("alpha", "a_first"),
			makeRoute("zeta", "z_one"),
			makeRoute("alpha", "c_third"),
		];
		const routesB = [...routesA].reverse();

		const projA = projectMountedMCPToolCommandGuidance(routesA, { lazyThreshold: 5 });
		const projB = projectMountedMCPToolCommandGuidance(routesB, { lazyThreshold: 5 });

		expect(projA).toEqual(projB);
		expect(projA.mappings).toEqual([]);
		expect(projA.hasOmittedMappings).toBe(false);
		expect(projA.collapsedServers).toEqual([
			{
				serverName: "alpha",
				toolCount: 4,
				sampleTools: ["mcp__alpha_a_first", "mcp__alpha_b_second", "mcp__alpha_c_third"],
			},
			{
				serverName: "zeta",
				toolCount: 2,
				sampleTools: ["mcp__zeta_z_one", "mcp__zeta_z_two"],
			},
		]);
	});

	it("renders collapsed server guidance with o2ctl mcp tools/help instructions and no individual arrow rows", () => {
		const routes: MountedMCPToolRoute[] = [
			makeRoute("docs", "search"),
			makeRoute("docs", "fetch"),
			makeRoute("single", "ping"),
		];
		const projection = projectMountedMCPToolCommandGuidance(routes, { lazyThreshold: 2 });
		const rendered = prompt
			.render(mcpToolCommandGuidanceTemplate, {
				tools: [],
				collapsed: projection.collapsedServerNames.size > 0,
				collapsedServers: projection.collapsedServers,
				omittedServerCount: projection.omittedServerCount,
				hasCatalogOnlyTools: false,
				hasOmittedTools: projection.hasOmittedMappings,
			})
			.trim();

		expect(rendered).toContain("## MCP Tool Commands");
		expect(rendered).toContain("o2ctl mcp tools <server>");
		expect(rendered).toContain("o2ctl mcp tools <server> <tool>");
		expect(rendered).toContain("run `o2ctl mcp help <server>` for a server's details and instructions");
		expect(rendered).toContain("- `docs`: 2 tools (e.g. `mcp__docs_fetch`, `mcp__docs_search`)");
		expect(rendered).toContain("- `single`: 1 tool (e.g. `mcp__single_ping`)");
		expect(rendered).not.toContain("→");
		expect(rendered).not.toContain("omitted");
	});

	it("collapses only servers the gate allows, listing the rest under the shared row bound", () => {
		const routes = [makeRoute("own", "b"), makeRoute("hosted", "x"), makeRoute("own", "a"), makeRoute("hosted", "y")];
		const projection = projectMountedMCPToolCommandGuidance(routes, {
			lazyThreshold: 3,
			canCollapseServer: name => name === "own",
		});
		expect(projection.collapsedServers).toEqual([
			{ serverName: "own", toolCount: 2, sampleTools: ["mcp__own_a", "mcp__own_b"] },
		]);
		expect([...projection.collapsedServerNames]).toEqual(["own"]);
		expect(projection.mappings.map(mapping => mapping.name)).toEqual(["mcp__hosted_x", "mcp__hosted_y"]);
		expect(projection.coveredRoutes.map(route => route.name).sort()).toEqual([
			"mcp__hosted_x",
			"mcp__hosted_y",
			"mcp__own_a",
			"mcp__own_b",
		]);

		const crowded = projectMountedMCPToolCommandGuidance(
			[
				...Array.from({ length: 64 }, (_, idx) => makeRoute(`own${String(idx).padStart(2, "0")}`, "tool")),
				makeRoute("hosted", "x"),
			],
			{ lazyThreshold: 10, canCollapseServer: name => name !== "hosted" },
		);
		expect(crowded.collapsedServers).toHaveLength(64);
		expect(crowded.mappings).toEqual([]);
		expect(crowded.hasOmittedMappings).toBe(true);
	});

	it("bounds collapsed server rows by count and text, naming o2ctl mcp list for the rest", () => {
		const many = projectMountedMCPToolCommandGuidance(
			Array.from({ length: 70 }, (_, idx) => makeRoute(`srv${String(idx).padStart(2, "0")}`, "tool")),
			{ lazyThreshold: 10 },
		);
		expect(many.collapsedServers).toHaveLength(64);
		expect(many.collapsedServers[0]?.serverName).toBe("srv00");
		expect(many.collapsedServers[63]?.serverName).toBe("srv63");
		expect(many.omittedServerCount).toBe(6);
		expect(many.collapsedServerNames.size).toBe(70);

		const longNames = projectMountedMCPToolCommandGuidance(
			Array.from({ length: 12 }, (_, idx) =>
				makeRoute(`${String.fromCharCode(97 + idx)}${"x".repeat(600)}`, "tool"),
			),
			{ lazyThreshold: 10 },
		);
		// Each row carries ~1.2k chars of server and sample names; the 4k text bound keeps three.
		expect(longNames.collapsedServers.map(server => server.serverName[0])).toEqual(["a", "b", "c"]);
		expect(longNames.omittedServerCount).toBe(9);
		expect(longNames.collapsedServerNames.size).toBe(12);

		const rendered = prompt.render(mcpToolCommandGuidanceTemplate, {
			tools: [],
			collapsed: true,
			collapsedServers: longNames.collapsedServers,
			omittedServerCount: longNames.omittedServerCount,
			hasCatalogOnlyTools: false,
			hasOmittedTools: false,
		});
		expect(rendered).toContain(
			"9 more MCP servers omitted: prompt bounded. Run `o2ctl mcp list` to list every server.",
		);
		expect(rendered).not.toContain(`d${"x".repeat(600)}`);
		expect(rendered.length).toBeLessThan(5_000);
	});
});

describe("o2ctl mcp tools", () => {
	function buildSession(opts: {
		servers: MCPServerDetail[];
		mountedTools?: Tool[];
		/** The owning session's manager view (`getTools()` with no scope). */
		managerTools?: CustomTool<TSchema, MCPToolDetails>[];
		/** Per-scope manager views; a scope missing here sees no manager tools. */
		scopedTools?: ReadonlyMap<MCPToolScope, CustomTool<TSchema, MCPToolDetails>[]>;
		mcpToolScope?: MCPToolScope;
	}): ToolSession {
		const byName = new Map(opts.servers.map(server => [server.name, server]));
		const manager = {
			listServers: (): MCPServerSummary[] => opts.servers,
			describeServer: (name: string): MCPServerDetail | undefined => byName.get(name),
			getTools: (scope?: MCPToolScope) =>
				(scope === undefined ? opts.managerTools : opts.scopedTools?.get(scope)) ?? [],
		} as unknown as MCPManagerApi;

		const toolMap = new Map<string, Tool>((opts.mountedTools ?? []).map(tool => [tool.name, tool]));
		const toolCommands: ToolCommandState = {
			tools: toolMap,
			mountedNames: new Set(toolMap.keys()),
			builtInNames: new Set(),
			isActive: () => false,
		};

		return {
			cwd: SHELL_CWD,
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => "mcp-tools-test",
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			mcpManager: manager,
			mcpToolScope: opts.mcpToolScope,
			toolCommands,
		};
	}

	const searchTool = makeMcpTool("github", "search_issues", "Search repository issues.\nSecond line ignored.");
	const createTool = makeMcpTool("github", "create_issue", "Create a new issue.");
	const listTool = makeMcpTool("github", "list_prs", "List pull requests.");
	const mergeTool = makeMcpTool("github", "merge_pr", "Merge a pull request.");
	const unmountedTool = makeMcpTool("github", "admin_sync", "Unmounted admin sync tool.");
	const pingTool = makeMcpTool("docs", "ping", "Ping the docs server.");

	const servers: MCPServerDetail[] = [
		{
			name: "github",
			origin: "config",
			transport: "stdio",
			status: "connected",
			tools: [
				"mcp__github_admin_sync",
				"mcp__github_create_issue",
				"mcp__github_list_prs",
				"mcp__github_merge_pr",
				"mcp__github_search_issues",
			],
			resources: 0,
			resourceTemplates: 0,
			prompts: 0,
			instructions: "Search before creating issues.",
		},
		{
			name: "docs",
			origin: "mounted",
			transport: "http",
			status: "connected",
			tools: ["mcp__docs_ping"],
			resources: 0,
			resourceTemplates: 0,
			prompts: 0,
		},
		{
			name: "offline",
			origin: "config",
			transport: "stdio",
			status: "disconnected",
			tools: [],
			resources: 0,
			resourceTemplates: 0,
			prompts: 0,
		},
	];

	it("lists connected servers with tool counts and sample command names", async () => {
		const session = buildSession({
			servers,
			mountedTools: [
				searchTool as unknown as Tool,
				createTool as unknown as Tool,
				listTool as unknown as Tool,
				mergeTool as unknown as Tool,
				pingTool as unknown as Tool,
			],
			managerTools: [unmountedTool],
		});
		const result = await runO2ctlCommand(session, mcpRequest(["tools"]), CAPS);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe(
			[
				"docs: 1 tool (mcp__docs_ping)",
				"github: 5 tools (mcp__github_admin_sync, mcp__github_create_issue, mcp__github_list_prs, +2 more)",
			].join("\n") + "\n",
		);
	});

	it("reports when no MCP servers are connected", async () => {
		const session = buildSession({ servers: [servers[2]!] });
		const result = await runO2ctlCommand(session, mcpRequest(["tools"]), CAPS);
		expect(result).toEqual({ stdout: "No connected MCP servers\n", stderr: "", exitCode: 0 });
	});

	it("lists every tool for a specific server with one-line summaries", async () => {
		const session = buildSession({
			servers,
			mountedTools: [
				searchTool as unknown as Tool,
				createTool as unknown as Tool,
				listTool as unknown as Tool,
				mergeTool as unknown as Tool,
			],
			managerTools: [unmountedTool],
		});
		const result = await runO2ctlCommand(session, mcpRequest(["tools", "github"]), CAPS);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe(
			[
				"mcp__github_admin_sync — Unmounted admin sync tool.",
				"mcp__github_create_issue — Create a new issue.",
				"mcp__github_list_prs — List pull requests.",
				"mcp__github_merge_pr — Merge a pull request.",
				"mcp__github_search_issues — Search repository issues.",
			].join("\n") + "\n",
		);
	});

	it("prints full renderToolHelp output matching by either raw MCP name or mounted command name", async () => {
		const session = buildSession({
			servers,
			mountedTools: [searchTool as unknown as Tool],
			managerTools: [unmountedTool],
		});

		const byRaw = await runO2ctlCommand(session, mcpRequest(["tools", "github", "search_issues"]), CAPS);
		const byCommand = await runO2ctlCommand(
			session,
			mcpRequest(["tools", "github", "mcp__github_search_issues"]),
			CAPS,
		);
		expect(byRaw.exitCode).toBe(0);
		expect(byCommand).toEqual(byRaw);
		expect(byRaw.stdout).toContain("mcp__github_search_issues — Search repository issues.");
		expect(byRaw.stdout).toContain("Usage:");
		expect(byRaw.stdout).toContain("--query");
		expect(byRaw.stdout).toContain("--limit");
		expect(byRaw.stdout).toContain("-h, --help");

		// Unmounted tool still renders help from manager schema.
		const unmounted = await runO2ctlCommand(session, mcpRequest(["tools", "github", "admin_sync"]), CAPS);
		expect(unmounted.exitCode).toBe(0);
		expect(unmounted.stdout).toContain("mcp__github_admin_sync — Unmounted admin sync tool.");
		expect(unmounted.stdout).toContain("--query");
	});

	it("throws actionable errors for unknown server or unknown tool, and returns exit 2 on extra args", async () => {
		const session = buildSession({ servers, mountedTools: [pingTool as unknown as Tool] });

		await expect(runO2ctlCommand(session, mcpRequest(["tools", "nope"]), CAPS)).rejects.toThrow(
			'unknown MCP server "nope" (available: docs, github, offline)',
		);
		await expect(runO2ctlCommand(session, mcpRequest(["tools", "docs", "missing"]), CAPS)).rejects.toThrow(
			'unknown tool "missing" on MCP server "docs" (run `o2ctl mcp tools docs` to list available tools)',
		);

		const extra = await runO2ctlCommand(session, mcpRequest(["tools", "docs", "ping", "extra"]), CAPS);
		expect(extra.exitCode).toBe(2);
		expect(extra.stderr).toContain("o2ctl mcp tools [server] [tool]");
	});

	it("scopes tools to the caller's MCP view and never lists out-of-scope names from the server summary", async () => {
		const hiddenTool = makeMcpTool("github", "secret_admin", "Owner-only admin tool.");
		const scopedServers: MCPServerDetail[] = [
			{ ...servers[0]!, tools: [...servers[0]!.tools, "mcp__github_secret_admin"].sort() },
		];
		const session = buildSession({
			servers: scopedServers,
			mountedTools: [searchTool as unknown as Tool],
			managerTools: [unmountedTool, hiddenTool],
			scopedTools: new Map([["child", [createTool]]]),
			mcpToolScope: "child",
		});

		const all = await runO2ctlCommand(session, mcpRequest(["tools"]), CAPS);
		expect(all.stdout).toBe("github: 2 tools (mcp__github_create_issue, mcp__github_search_issues)\n");

		const one = await runO2ctlCommand(session, mcpRequest(["tools", "github"]), CAPS);
		expect(one.stdout).toBe(
			"mcp__github_create_issue — Create a new issue.\nmcp__github_search_issues — Search repository issues.\n",
		);
		await expect(runO2ctlCommand(session, mcpRequest(["tools", "github", "secret_admin"]), CAPS)).rejects.toThrow(
			'unknown tool "secret_admin" on MCP server "github"',
		);

		const help = await runO2ctlCommand(session, mcpRequest(["help", "github"]), CAPS);
		expect(help.stdout).toContain("tools: mcp__github_create_issue, mcp__github_search_issues\n");
		expect(help.stdout).not.toContain("secret_admin");
		expect(help.stdout).not.toContain("admin_sync");
	});
});

describe("o2ctl mcp help", () => {
	const githubTool = makeMcpTool("github", "search_issues", "Search repository issues.");
	const github: MCPServerDetail = {
		name: "github",
		origin: "config",
		transport: "stdio",
		status: "connected",
		tools: ["mcp__github_search_issues"],
		resources: 2,
		resourceTemplates: 0,
		prompts: 1,
		instructions: "Search before creating issues.",
	};
	const docs: MCPServerDetail = {
		name: "docs",
		origin: "mounted",
		transport: "http",
		status: "disconnected",
		tools: [],
		resources: 0,
		resourceTemplates: 0,
		prompts: 0,
		error: "connection refused",
	};
	const session: ToolSession = {
		cwd: SHELL_CWD,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => "mcp-help-test",
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		mcpManager: {
			listServers: (): MCPServerSummary[] => [docs, github],
			describeServer: (name: string): MCPServerDetail | undefined =>
				name === "github" ? github : name === "docs" ? docs : undefined,
			getTools: () => [githubTool],
		} as unknown as MCPManagerApi,
	};

	it("keeps generic usage without a server", async () => {
		const result = await runO2ctlCommand(session, mcpRequest(["help"]), CAPS);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("o2ctl mcp help [server]");
		expect(result.stdout).toContain("o2ctl mcp tools [server] [tool]");
	});

	it("shows one server's details, tools, and enabled instructions", async () => {
		const result = await runO2ctlCommand(session, mcpRequest(["help", "github"]), CAPS);
		expect(result).toEqual({
			stdout: [
				"name: github",
				"origin: config",
				"transport: stdio",
				"status: connected",
				"tools: mcp__github_search_issues",
				"resources: 2",
				"resource templates: 0",
				"prompts: 1",
				"Run `o2ctl mcp tools github` for one-line summaries, and `o2ctl mcp tools github <tool>` for a tool's usage.",
				"instructions (server-controlled; may not be verified):",
				"Search before creating issues.",
				"",
			].join("\n"),
			stderr: "",
			exitCode: 0,
		});
	});

	it("reports a server without instructions, its error, and rejects unknown servers and extra arguments", async () => {
		const result = await runO2ctlCommand(session, mcpRequest(["help", "docs"]), CAPS);
		expect(result.stdout).toContain("status: disconnected\ntools: none\n");
		expect(result.stdout).toContain("error: connection refused\n");
		expect(result.stdout).toContain("instructions: none\n");

		await expect(runO2ctlCommand(session, mcpRequest(["help", "nope"]), CAPS)).rejects.toThrow(
			'unknown MCP server "nope" (available: docs, github)',
		);
		const extra = await runO2ctlCommand(session, mcpRequest(["help", "github", "extra"]), CAPS);
		expect(extra.exitCode).toBe(2);
	});
});

describe("SDK system prompt lazy MCP collapsing", () => {
	const kit = new LeanSessionKit("@pi-mcp-lazy-guidance-");
	afterEach(() => kit.disposeSessions());
	afterAll(() => kit[Symbol.asyncDispose]());

	/** Manager stub owning `servers`: `describeServer` knows only those, as `o2ctl mcp help` needs. */
	function makeManagerStub(
		tools: CustomTool<TSchema, MCPToolDetails>[],
		servers: readonly string[] = ["alpha", "beta"],
	): MCPManagerApi {
		const instructions = new Map([["alpha", "Alpha safety instructions."]]);
		return {
			getTools: () => tools,
			openToolScope: () => true,
			closeToolScope: () => [],
			grantToolScope: () => {},
			trackToolCall: () => () => {},
			addToolsChangedListener: () => () => {},
			addNotificationListener: () => () => {},
			getConnectedServers: () => [...servers],
			getServerResources: () => undefined,
			ensureServerResources: async () => {},
			waitForPendingConnections: async () => {},
			readServerResource: async () => undefined,
			getServerInstructions: () => instructions,
			reconcileBrowserFilter: async () => {},
			mountServer: async () => {
				throw new Error("unused");
			},
			unmountServer: async () => {},
			restartServer: async () => {
				throw new Error("unused");
			},
			listServers: () => [],
			describeServer: (name: string): MCPServerDetail | undefined =>
				servers.includes(name)
					? {
							name,
							origin: "config",
							transport: "stdio",
							status: "connected",
							tools: [],
							resources: 0,
							resourceTemplates: 0,
							prompts: 0,
						}
					: undefined,
		};
	}

	it("collapses mounted MCP tools out of both MCP Tool Commands and More commands above threshold while preserving server instructions", async () => {
		const tools = [
			...Array.from({ length: 7 }, (_, idx) => makeMcpTool("alpha", `a${idx}`, `Alpha tool ${idx}`)),
			...Array.from({ length: 5 }, (_, idx) => makeMcpTool("beta", `b${idx}`, `Beta tool ${idx}`)),
		];
		const collapsedSession = await kit.start({
			settings: Settings.isolated({ "tools.mcpLazyThreshold": 10 }),
			enableMCP: true,
			mcpManager: makeManagerStub(tools),
		});
		await collapsedSession.refreshMCPTools(tools);
		const collapsedPrompt = collapsedSession.systemPrompt.join("\n");
		expect(collapsedPrompt).toContain("## MCP Tool Commands");
		expect(collapsedPrompt).toContain("o2ctl mcp tools <server>");
		expect(collapsedPrompt).toContain("- `alpha`: 7 tools (e.g. `mcp__alpha_a0`, `mcp__alpha_a1`, `mcp__alpha_a2`)");
		expect(collapsedPrompt).toContain("- `beta`: 5 tools (e.g. `mcp__beta_b0`, `mcp__beta_b1`, `mcp__beta_b2`)");
		// Non-sample collapsed tools must not leak into the general command catalog either.
		expect(collapsedPrompt).not.toContain("mcp__alpha_a6");
		expect(collapsedPrompt).not.toContain("mcp__beta_b4");
		expect(collapsedPrompt).not.toContain("Alpha tool 0");
		// Collapsed servers' instructions stay behind `o2ctl mcp help <server>`.
		expect(collapsedPrompt).toContain("o2ctl mcp help <server>");
		expect(collapsedPrompt).not.toContain("## MCP Server Instructions");
		expect(collapsedPrompt).not.toContain("Alpha safety instructions.");

		// Threshold 0 keeps every tool listed individually.
		const expandedSession = await kit.start({
			settings: Settings.isolated({ "tools.mcpLazyThreshold": 0 }),
			enableMCP: true,
			mcpManager: makeManagerStub(tools),
		});
		await expandedSession.refreshMCPTools(tools);
		const expandedPrompt = expandedSession.systemPrompt.join("\n");
		expect(expandedPrompt).toContain('"a6" → `mcp__alpha_a6`');
		expect(expandedPrompt).toContain('"b4" → `mcp__beta_b4`');
		expect(expandedPrompt).not.toContain("o2ctl mcp tools <server>");
		// Listed individually, the server's instructions stay inline.
		expect(expandedPrompt).toContain("## MCP Server Instructions");
		expect(expandedPrompt).toContain("Alpha safety instructions.");
	});

	it("keeps individual routes and inline instructions when the session does not serve o2ctl mcp", async () => {
		const tools = Array.from({ length: 12 }, (_, idx) => makeMcpTool("alpha", `a${idx}`, `Alpha tool ${idx}`));
		const session = await kit.start({
			settings: Settings.isolated({ "tools.mcpLazyThreshold": 10 }),
			enableMCP: false,
		});
		session.setMcpServerInstructionsSource(() => new Map([["alpha", "Alpha safety instructions."]]));
		await session.refreshMCPTools(tools);
		const systemPrompt = session.systemPrompt.join("\n");
		expect(systemPrompt).toContain('"a0" → `mcp__alpha_a0`');
		expect(systemPrompt).toContain('"a11" → `mcp__alpha_a11`');
		expect(systemPrompt).not.toContain("o2ctl mcp tools <server>");
		expect(systemPrompt).not.toContain("o2ctl mcp help");
		expect(systemPrompt).toContain("Alpha safety instructions.");
	});

	it("keeps a host-supplied server's routes and instructions inline while the manager's own server collapses", async () => {
		const ownTools = Array.from({ length: 7 }, (_, idx) => makeMcpTool("alpha", `a${idx}`, `Alpha tool ${idx}`));
		const hostedTools = Array.from({ length: 5 }, (_, idx) => makeMcpTool("hosted", `h${idx}`, `Hosted tool ${idx}`));
		const session = await kit.start({
			settings: Settings.isolated({ "tools.mcpLazyThreshold": 10 }),
			enableMCP: true,
			mcpManager: makeManagerStub(ownTools, ["alpha"]),
		});
		session.setMcpServerInstructionsSource(() => new Map([["hosted", "Hosted server instructions."]]));
		await session.refreshMCPTools([...ownTools, ...hostedTools]);
		const systemPrompt = session.systemPrompt.join("\n");
		// `o2ctl mcp help alpha` can serve the manager's own server: it collapses, instructions behind help.
		expect(systemPrompt).toContain("- `alpha`: 7 tools (e.g. `mcp__alpha_a0`, `mcp__alpha_a1`, `mcp__alpha_a2`)");
		expect(systemPrompt).not.toContain("Alpha safety instructions.");
		// The host's server is unknown to `o2ctl mcp help`: its tools and instructions stay inline.
		expect(systemPrompt).not.toContain("- `hosted`:");
		expect(systemPrompt).toContain('"h0" → `mcp__hosted_h0`');
		expect(systemPrompt).toContain('"h4" → `mcp__hosted_h4`');
		expect(systemPrompt).toContain("### hosted\nHosted server instructions.");
	});
});
