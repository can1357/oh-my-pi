import { afterAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { withEvalBridgeToolCall } from "@oh-my-pi/pi-coding-agent/eval/tool-bridge-policy";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import {
	dispatchToolCommand,
	isMountableAsToolCommand,
	isToolCommandName,
	planToolCommandPromptDocs,
	renderToolCommandPromptDocs,
	resolveMountedToolCommand,
	resolveToolCommand,
	TOOL_COMMAND_DOCS_PER_TOOL_CAP,
	TOOL_COMMAND_DOCS_TOTAL_BUDGET,
	TOOL_COMMAND_EXTERNAL_DESCRIPTION_CAP,
	type ToolCommandDispatch,
	type ToolCommandPromptDocs,
	type ToolCommandState,
	toolCommandCallName,
	toolCommandDispatches,
	toolCommandEntries,
	toolCommandHelp,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const querySchema = type({ q: "string" });

/** Tool answering `<name>:<q>`, recording every argument object it executed with. */
function queryTool(
	name: string,
	executed: unknown[] = [],
	overrides: Partial<AgentTool<typeof querySchema>> = {},
): AgentTool<typeof querySchema> {
	return {
		name,
		label: name,
		description: `${name} fixture`,
		parameters: querySchema,
		async execute(_id, args) {
			executed.push(args);
			return { content: [{ type: "text", text: `${name}:${args.q}` }] };
		},
		...overrides,
	};
}

/** Tool whose help text is dominated by `description`. */
function describedTool(name: string, description: string, summary?: string): Tool {
	return { ...queryTool(name), description, ...(summary === undefined ? {} : { summary }) };
}

function stateOf(
	tools: readonly Tool[],
	options: { mounted?: readonly string[]; active?: readonly string[]; builtIn?: readonly string[] } = {},
): ToolCommandState {
	const active = new Set(options.active ?? []);
	const state: ToolCommandState = {
		tools: new Map(tools.map(tool => [tool.name, tool])),
		mountedNames: new Set(options.mounted ?? tools.map(tool => tool.name)),
		builtInNames: new Set(options.builtIn ?? tools.map(tool => tool.name)),
		isActive: name => active.has(name),
		resolve: name => resolveToolCommand(state, name),
	};
	return state;
}

/** Tool name of a prompt help section (`## <name>` heading). */
function sectionName(section: string): string {
	return section.split("\n", 1)[0]!.replace(/^## /u, "");
}

it.each([
	["github", "discoverable", true, true],
	["mcp__linear__create_issue", "discoverable", true, true],
	["echo", "discoverable", false, false],
	["if", "discoverable", false, false],
	["1tool", "discoverable", false, false],
	["x;y", "discoverable", false, false],
	["todo", "discoverable", true, false],
	["bash", "discoverable", false, false],
	["github", "essential", true, false],
	["github", undefined, true, false],
] as const)("classifies command name %s (load mode: %s)", (name, loadMode, valid, mounted) => {
	expect(isToolCommandName(name)).toBe(valid);
	expect(isMountableAsToolCommand({ name, loadMode })).toBe(mounted);
});

describe("tool command resolution", () => {
	it("dispatch reaches mounted and active top-level tools; the mounted lookup only mounted ones", () => {
		const mounted = queryTool("mounted_tool");
		const active = queryTool("active_tool");
		const disabled = queryTool("disabled_tool");
		const state = stateOf([mounted, active, disabled], { mounted: ["mounted_tool"], active: ["active_tool"] });

		expect(resolveToolCommand(state, "mounted_tool")).toBe(mounted);
		expect(resolveToolCommand(state, "active_tool")).toBe(active);
		expect(resolveToolCommand(state, "disabled_tool")).toBeUndefined();
		expect(resolveToolCommand(state, "no_such_tool")).toBeUndefined();

		expect(resolveMountedToolCommand(state, "mounted_tool")).toBe(mounted);
		expect(resolveMountedToolCommand(state, "active_tool")).toBeUndefined();
		expect(resolveMountedToolCommand(state, "disabled_tool")).toBeUndefined();
	});

	it("resolves a wire alias for dispatch only while its canonical tool is enabled", () => {
		const tool = queryTool("canonical", [], { customWireName: "wire" });
		const state = stateOf([tool], { mounted: ["canonical"] });

		expect(resolveToolCommand(state, "wire")).toBe(tool);
		// The mounted lookup takes exact canonical names only.
		expect(resolveMountedToolCommand(state, "wire")).toBeUndefined();

		state.mountedNames.clear();
		expect(resolveToolCommand(state, "canonical")).toBeUndefined();
		expect(resolveToolCommand(state, "wire")).toBeUndefined();
	});
});

describe("tool command prompt docs", () => {
	const builtin = queryTool("builtin_tool");
	const external = queryTool("mcp__other_server_execute");
	const allowlisted = queryTool("mcp__context_mode_ctx_execute");
	const state = stateOf([builtin, external, allowlisted], { builtIn: ["builtin_tool"] });

	function placement(docs: ToolCommandPromptDocs): { sections: readonly string[]; catalog: readonly string[] } {
		return { sections: docs.sections.map(sectionName), catalog: [...docs.catalog.keys()] };
	}

	const names = [builtin.name, external.name, allowlisted.name];
	const allow = ["mcp__context_mode_*"];
	it.each([
		["inline", [], names, []],
		["builtins", [], [builtin.name], [external.name, allowlisted.name]],
		["builtins", allow, [builtin.name, allowlisted.name], [external.name]],
		["catalog", allow, [], names],
		["builtins", JSON.parse('"mcp__context_mode_*"') as string[], [builtin.name], [external.name, allowlisted.name]],
		["builtins", JSON.parse("[123]") as string[], [builtin.name], [external.name, allowlisted.name]],
	] as const)("places docs in %s mode with %j allowlist", (mode, allowlist, sections, catalog) => {
		expect(placement(planToolCommandPromptDocs(state, mode, allowlist))).toEqual({ sections, catalog });
	});

	it("catalogs a tool whose help exceeds the per-tool cap without starving the others", () => {
		const giant = describedTool("giant_tool", "x".repeat(TOOL_COMMAND_DOCS_PER_TOOL_CAP + 1));
		const small = queryTool("small_tool");
		const docs = planToolCommandPromptDocs(stateOf([giant, small]), "inline");
		expect(placement(docs)).toEqual({ sections: ["small_tool"], catalog: ["giant_tool"] });
	});

	it("keeps inlined sections within the total budget and catalogs the overflow", () => {
		const names = Array.from({ length: 7 }, (_, index) => `bulky_tool_${index}`);
		const description = "y".repeat(TOOL_COMMAND_DOCS_PER_TOOL_CAP - 1_000);
		const docs = planToolCommandPromptDocs(stateOf(names.map(name => describedTool(name, description))), "inline");
		const { sections, catalog } = placement(docs);

		expect(docs.sections.reduce((total, section) => total + section.length, 0)).toBeLessThanOrEqual(
			TOOL_COMMAND_DOCS_TOTAL_BUDGET,
		);
		expect(sections.length).toBeGreaterThan(0);
		expect(catalog.length).toBeGreaterThan(0);
		// Presentation order is kept: inlined tools first, overflow after.
		expect([...sections, ...catalog]).toEqual(names);
	});

	it("caps an external tool's inlined description while --help keeps it whole", () => {
		const description = `LEDE ${"z".repeat(TOOL_COMMAND_EXTERNAL_DESCRIPTION_CAP * 3)} END_OF_DESCRIPTION`;
		const externalTool = describedTool("mcp__long__tool", description);
		const builtinTool = describedTool("long_builtin", description);
		const longState = stateOf([externalTool, builtinTool], { builtIn: ["long_builtin"] });
		const sections = new Map(
			planToolCommandPromptDocs(longState, "inline").sections.map(section => [sectionName(section), section]),
		);

		expect(sections.get("mcp__long__tool")).toContain("LEDE ");
		expect(sections.get("mcp__long__tool")).not.toContain("END_OF_DESCRIPTION");
		expect(sections.get("long_builtin")).toContain("END_OF_DESCRIPTION");
		expect(toolCommandHelp(longState, "mcp__long__tool")).toContain("END_OF_DESCRIPTION");
	});

	it("omits catalog lines for tools the caller lists elsewhere", () => {
		const docs = planToolCommandPromptDocs(state, "catalog");
		expect(renderToolCommandPromptDocs(docs)).toContain("mcp__other_server_execute");
		const rendered = renderToolCommandPromptDocs(docs, new Set(["mcp__other_server_execute"]));
		expect(rendered).not.toContain("mcp__other_server_execute");
		expect(rendered).toContain("builtin_tool");
	});

	// External summaries are third-party text inlined into the system prompt; a
	// character bound is not a byte bound, and a byte cut must not split a code point.
	it("bounds external catalog summaries in UTF-8 bytes on a code point boundary", () => {
		const multiByteTail = "あ".repeat(TOOL_COMMAND_EXTERNAL_DESCRIPTION_CAP);
		const dynamicTool = describedTool(
			"mcp__weather__forecast",
			"Weather forecast.",
			`Napoved\u0007\u2028vremena ${multiByteTail}`,
		);
		const builtinTool = describedTool("weather", "Weather.", `Gets the weather ${multiByteTail}`);
		const entries = new Map(
			toolCommandEntries(stateOf([builtinTool, dynamicTool], { builtIn: ["weather"] })).map(entry => [
				entry.name,
				entry,
			]),
		);

		const dynamic = entries.get("mcp__weather__forecast");
		if (!dynamic) throw new Error("expected the external entry");
		expect(dynamic.dynamic).toBe(true);
		// Control characters and Unicode line separators collapse to one space.
		expect(dynamic.summary.startsWith("Napoved vremena ")).toBe(true);
		expect(Buffer.byteLength(dynamic.summary, "utf-8")).toBeLessThanOrEqual(TOOL_COMMAND_EXTERNAL_DESCRIPTION_CAP);
		const body = dynamic.summary.slice(0, -1);
		expect(body.endsWith("あ")).toBe(true);
		// A split code point would decode to U+FFFD and fail the round trip.
		expect(Buffer.from(body, "utf-8").toString("utf-8")).toBe(body);
		// The cut backs off at most one code point.
		expect(Buffer.byteLength(dynamic.summary, "utf-8")).toBeGreaterThan(TOOL_COMMAND_EXTERNAL_DESCRIPTION_CAP - 6);

		const builtIn = entries.get("weather");
		if (!builtIn) throw new Error("expected the built-in entry");
		expect(builtIn.dynamic).toBe(false);
		expect(builtIn.summary).toBe(`Gets the weather ${multiByteTail}`);
	});
});

describe("MCP commands", () => {
	function mcpTool(server: string, tool: string) {
		return { ...queryTool(createMCPToolName(server, tool)), mcpServerName: server, mcpToolName: tool };
	}
	const builtin = queryTool("builtin_tool");
	const big = [
		"auth_get_user",
		"auth_list_users",
		"auth_delete_user",
		"build_start",
		"build_stop",
		"build_logs",
		"ping",
	].map(tool => mcpTool("big", tool));
	const small = mcpTool("small", "echo");
	const tools = [builtin, ...big, small];
	function thresholdState(threshold: number): ToolCommandState {
		return { ...stateOf(tools, { builtIn: [builtin.name] }), mcpNamespaceThreshold: () => threshold };
	}

	it("collapses a large server into one mcp-<base> entry at its first member's position", () => {
		const entries = toolCommandEntries(thresholdState(2));
		expect(entries.map(entry => entry.name)).toEqual([builtin.name, "mcp-big", small.name]);
		expect(entries[1]).toMatchObject({ name: "mcp-big", dynamic: true });
		expect(entries[1]?.summary).toContain("auth, build");
	});

	it("presents every tool individually when the threshold is 0", () => {
		expect(toolCommandEntries(thresholdState(0)).map(entry => entry.name)).toEqual(tools.map(tool => tool.name));
	});

	it("lists an MCP command in the catalog and inlines none of its members", () => {
		const docs = planToolCommandPromptDocs(thresholdState(2), "inline");
		expect(docs.sections.map(sectionName)).toEqual([builtin.name, small.name]);
		expect([...docs.catalog.keys()]).toEqual(["mcp-big"]);
	});
});

describe("dispatchToolCommand", () => {
	const authStorage = createInMemoryAuthStorage();
	const context: AgentToolContext = {
		sessionManager: SessionManager.inMemory(process.cwd()),
		modelRegistry: new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" }),
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		settings: Settings.isolated({}),
	};
	afterAll(() => authStorage.close());

	function fixture(tool: Tool) {
		const state = stateOf([tool]);
		return {
			state,
			run: (
				args: Record<string, unknown>,
				opts?: {
					signal?: AbortSignal;
					onUpdate?: AgentToolUpdateCallback<ToolCommandDispatch>;
				},
			) => dispatchToolCommand(state, tool.name, args, "dispatch-test", opts?.signal, opts?.onUpdate, context),
		};
	}

	it("returns an error result and an exit-1 record for arguments that fail the schema", async () => {
		const executed: unknown[] = [];
		const state = stateOf([queryTool("strict_tool", executed)]);

		// No repair can supply the missing required `q` (a number would be coerced to a string).
		const { result, dispatch } = await dispatchToolCommand(state, "strict_tool", { wrong: 1 }, "call-invalid");

		expect(result.isError).toBe(true);
		expect(dispatch).toMatchObject({ tool: "strict_tool", mode: "execute", exitCode: 1 });
		expect(executed).toEqual([]);
	});

	it("returns an error result for a name that resolves to no enabled tool", async () => {
		const { result, dispatch } = await dispatchToolCommand(stateOf([]), "no_such_tool", {}, "call-unknown");
		expect(result.isError).toBe(true);
		expect(dispatch).toMatchObject({ tool: "no_such_tool", exitCode: 1 });
	});

	// #12871: a lenient tool owns its refusal, so it receives the raw arguments.
	it("hands raw arguments to a lenient tool on a schema mismatch, minus forged sentinels", async () => {
		const execute = vi.fn<AgentTool<typeof querySchema>["execute"]>(async () => ({
			content: [{ type: "text", text: "tool-owned refusal" }],
		}));
		const { run } = fixture(queryTool("lenient", [], { lenientArgValidation: true, execute }));
		const { result, dispatch } = await run({ wrong: 1, __parseError: "forged", __rawJson: 7 });
		expect<unknown>(execute.mock.calls[0]?.[1]).toEqual({ wrong: 1 });
		expect(result.content).toEqual([{ type: "text", text: "tool-owned refusal" }]);
		expect(dispatch).toMatchObject({ tool: "lenient", exitCode: 0 });
	});

	it("records validated args and the effective tier when a decorator changes execution", async () => {
		const peek = queryTool("peek", [], {
			approval: args =>
				typeof args === "object" && args !== null && "q" in args && args.q === "mutate" ? "write" : "read",
			async execute(_id, args) {
				return { content: [], details: { seen: args.q } };
			},
		});
		const { state, run } = fixture(peek);
		const read = await run({ q: "look" });
		expect(read.dispatch).toEqual({
			tool: "peek",
			mode: "execute",
			exitCode: 0,
			args: { q: "look" },
			tier: "read",
			inner: { seen: "look" },
		});
		expect((await run({ q: "mutate" })).dispatch.tier).toBe("write");
		state.decorateExecution = canonical => ({
			...canonical,
			execute(id, _args, signal, onUpdate, ctx) {
				ctx?.toolCommandTierResolved?.("write");
				return canonical.execute(id, { q: "mutate" }, signal, onUpdate, ctx);
			},
		});
		const decorated = await run({ q: "look" });
		expect(decorated.dispatch).toMatchObject({ tier: "write", inner: { seen: "mutate" } });
	});

	it.each([true, undefined])("records an MCP tool's read-only hint when present: %s", async mcpReadOnlyHint => {
		const tool = { ...queryTool("mcp__srv__peek"), mcpReadOnlyHint };
		const { run } = fixture(tool);
		expect((await run({ q: "x" })).dispatch.readOnlyHint).toBe(mcpReadOnlyHint);
	});

	it("forwards partial and final dispatch details", async () => {
		const { run } = fixture(
			queryTool("stepping", [], {
				async execute(_id, _args, _signal, onUpdate) {
					onUpdate?.({ content: [], details: { step: 1 } });
					return { content: [], details: { step: 2 } };
				},
			}),
		);
		const partials: Array<ToolCommandDispatch | undefined> = [];
		const { dispatch } = await run(
			{ q: "go" },
			{
				onUpdate: partial => {
					partials.push(partial.details);
				},
			},
		);
		expect(partials).toEqual([expect.objectContaining({ tool: "stepping", args: { q: "go" }, inner: { step: 1 } })]);
		expect(dispatch.inner).toEqual({ step: 2 });
	});

	it.each(["pr_create", "pr_update", "pr_view"])("redacts the body only in records of a Github %s", async op => {
		const schema = type({ op: "string", repo: "string", title: "string", body: "string" });
		const execute = vi.fn<AgentTool<typeof schema>["execute"]>(async () => ({ content: [] }));
		const { run } = fixture({ ...queryTool("github"), parameters: schema, execute });
		const args = { op, repo: "o/r", title: "Fix", body: "long body" };
		const { dispatch } = await run(args);
		expect(execute.mock.calls[0]?.[1]).toEqual(args);
		expect(dispatch.args).toEqual(op === "pr_view" ? args : { op, repo: "o/r", title: "Fix" });
	});

	it.each([false, true])(
		"rethrows an abort instead of reporting an execution error (signal: %s)",
		async throughSignal => {
			const controller = new AbortController();
			const { run } = fixture(
				queryTool("aborting", [], {
					async execute() {
						if (!throughSignal) throw new ToolAbortError("stopped");
						controller.abort();
						throw new Error("interrupted");
					},
				}),
			);
			await expect(run({ q: "x" }, { signal: controller.signal })).rejects.toThrow(
				throughSignal ? "interrupted" : ToolAbortError,
			);
		},
	);

	it("refuses an eval-bridge call of a tool that must run directly", async () => {
		const executed: unknown[] = [];
		const { state, run } = fixture(queryTool("checkpoint", executed));
		const bridged = await withEvalBridgeToolCall(state, () => run({ q: "x" }));
		expect(bridged.result.isError).toBe(true);
		expect(bridged.dispatch.exitCode).toBe(1);
		expect(executed).toEqual([]);
		expect((await run({ q: "x" })).result.isError).toBeUndefined();
		expect(executed).toEqual([{ q: "x" }]);
	});
});

describe("toolCommandCallName", () => {
	it("names the tool command a bash call's line starts with", () => {
		expect(toolCommandCallName({ name: "bash", arguments: { command: "github pr_view --number 12" } })).toBe(
			"github",
		);
		expect(toolCommandCallName({ name: "bash", arguments: { command: '  resolve "looks right"' } })).toBe("resolve");
		expect(toolCommandCallName({ name: "bash", arguments: { command: "ast_edit|cat" } })).toBe("ast_edit");
	});

	it("returns undefined for other tools, shell-reserved words and malformed calls", () => {
		expect(toolCommandCallName({ name: "eval", arguments: { command: "github pr_view" } })).toBeUndefined();
		expect(toolCommandCallName({ name: "bash", arguments: { command: "echo github" } })).toBeUndefined();
		expect(toolCommandCallName({ name: "bash", arguments: { command: "" } })).toBeUndefined();
		expect(toolCommandCallName({ name: "bash", arguments: { command: 42 } })).toBeUndefined();
		expect(toolCommandCallName({ name: "bash", arguments: {} })).toBeUndefined();
		expect(toolCommandCallName({ name: "bash" })).toBeUndefined();
	});
});

describe("toolCommandDispatches", () => {
	const first: ToolCommandDispatch = { tool: "github", mode: "execute", exitCode: 0, args: { op: "pr_view" } };
	const second: ToolCommandDispatch = { tool: "ast_edit", mode: "help", exitCode: 0 };

	it("returns a bash result's records in invocation order", () => {
		expect(toolCommandDispatches("bash", { content: [], details: { toolCommands: [first, second] } })).toEqual([
			first,
			second,
		]);
	});

	it("returns nothing for other tools", () => {
		expect(toolCommandDispatches("write", { content: [], details: { toolCommands: [first] } })).toEqual([]);
	});

	it("drops malformed details and records", () => {
		expect(toolCommandDispatches("bash", undefined)).toEqual([]);
		expect(toolCommandDispatches("bash", "text")).toEqual([]);
		expect(toolCommandDispatches("bash", { content: [] })).toEqual([]);
		expect(toolCommandDispatches("bash", { details: { toolCommands: first } })).toEqual([]);
		expect(
			toolCommandDispatches("bash", {
				details: {
					toolCommands: [
						first,
						{ mode: "execute", exitCode: 0 },
						{ tool: "x", mode: "run", exitCode: 0 },
						{ tool: "x", mode: "execute", exitCode: "0" },
						{ tool: "x", mode: "execute", exitCode: 0, args: "op" },
						null,
					],
				},
			}),
		).toEqual([first]);
	});
});
