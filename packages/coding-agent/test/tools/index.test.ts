import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import * as pythonKernel from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { toolCommandNames } from "@oh-my-pi/pi-coding-agent/exec/tool-command-host";
import { cfgLspEnabled } from "@oh-my-pi/pi-coding-agent/lsp/settings";
import { createTools, resolveBuiltinToolPlan, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

Bun.env.PI_PYTHON_SKIP_CHECK = "1";

function createTestSession(overrides: Partial<ToolSession> = {}, settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"dev.autoqa": false,
			"lsp.formatOnWrite": true,
			"bashInterceptor.enabled": true,
			...settings,
		}),
		...overrides,
	};
}

/** Names of the tools created for a fresh session. */
async function toolNames(
	overrides: Partial<ToolSession> = {},
	settings: Record<string, unknown> = {},
	requested?: string[],
): Promise<string[]> {
	return (await createTools(createTestSession(overrides, settings), requested)).map(tool => tool.name);
}

const activeGoal = () => ({
	enabled: true,
	mode: "active" as const,
	goal: {
		id: "goal-1",
		objective: "Ship the release",
		status: "active" as const,
		tokenBudget: 25,
		tokensUsed: 5,
		timeUsedSeconds: 0,
		createdAt: 1,
		updatedAt: 1,
	},
});

describe("createTools", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("creates all builtin tools by default", async () => {
		// Tool-command mounting (default-on) would move discoverables like lsp and web_search into bash commands.
		const names = await toolNames({}, { "tools.commands": false });
		for (const name of [
			"eval",
			"bash",
			"read",
			"edit",
			"write",
			"grep",
			"glob",
			"lsp",
			"task",
			"todo",
			"web_search",
		]) {
			expect(names).toContain(name);
		}
		expect(names).not.toContain("fetch");
		expect(names).not.toContain("vim");
	});

	it.each<[string, Partial<ToolSession>, Record<string, unknown>, string[], string[]]>([
		["normalizes legacy names", {}, { "astGrep.enabled": false }, ["search", "glob", "grep"], ["grep", "glob"]],
		["lowercases a requested subset", {}, {}, ["Read", "Write"], ["read", "write"]],
		["includes hidden tools when requested", {}, {}, ["yield"], ["yield"]],
		[
			"excludes lsp when the session disables LSP",
			{ enableLsp: false },
			{},
			["read", "lsp", "write"],
			["read", "write"],
		],
		["drops ask when ask.enabled is false", { hasUI: true }, { "ask.enabled": false }, ["ask", "read"], ["read"]],
		["drops a requested disabled builtin", {}, { "bash.enabled": false }, ["bash", "read"], ["read"]],
		[
			"auto-includes goal in active goal mode",
			{ getGoalModeState: activeGoal },
			{ "goal.enabled": true },
			["read"],
			["read", "goal"],
		],
		[
			"does not widen a restricted list for an active goal",
			{ restrictToolNames: true, getGoalModeState: activeGoal },
			{ "goal.enabled": true },
			["read", "write"],
			["read", "write"],
		],
	])("%s", async (_name, overrides, settings, requested, expected) => {
		expect(await toolNames(overrides, settings, requested)).toEqual(expected);
	});

	it("keeps the host LSP switch fixed per plan while lsp.enabled stays live", async () => {
		const session = createTestSession({ enableLsp: true }, { "lsp.enabled": true });
		const enabled = await resolveBuiltinToolPlan(session, ["lsp"]);
		session.enableLsp = false;
		expect(enabled.names).toEqual(["lsp"]);
		expect(enabled.isAllowed("lsp")).toBe(true);

		const disabled = await resolveBuiltinToolPlan(session, ["lsp"]);
		session.enableLsp = true;
		expect(disabled.names).toEqual([]);
		expect(disabled.isAllowed("lsp")).toBe(false);

		cfgLspEnabled.override(session.settings, false);
		expect(enabled.isAllowed("lsp")).toBe(false);
	});

	it("keeps edit and its bash fallback consistent with each plan when edit.mode changes", async () => {
		const session = createTestSession({ restrictToolNames: true }, { "edit.mode": "replace", "bash.enabled": false });
		const requested = ["edit", "bash"];
		const editable = await resolveBuiltinToolPlan(session, requested);
		cfgEditMode.override(session.settings, "none");
		expect(editable.names).toEqual(["edit"]);
		expect(requested.filter(name => editable.isAllowed(name))).toEqual(editable.names);

		const fallback = await resolveBuiltinToolPlan(session, requested);
		cfgEditMode.override(session.settings, "replace");
		expect(fallback.names).toEqual(["bash"]);
		expect(requested.filter(name => fallback.isAllowed(name))).toEqual(fallback.names);
	});

	it.each([true, false])("settles auto-find before publishing tools or hints (enabled=%s)", async enabled => {
		const started = Promise.withResolvers<void>();
		const decision = Promise.withResolvers<boolean>();
		const resolveAutoFind = vi.fn(() => {
			started.resolve();
			return decision.promise;
		});
		const published: string[][] = [];
		const session = createTestSession(
			{
				restrictToolNames: true,
				setActiveToolNames: names => {
					published.push([...names]);
				},
				isToolActive: name => published.at(-1)?.includes(name) ?? false,
			},
			{ "find.enabled": "auto" },
		);
		const pending = createTools(session, ["glob", "grep", "Find"], { resolveAutoFind });
		try {
			const first = await Promise.race([started.promise.then(() => "judge"), pending.then(() => "roster")]);
			expect(first).toBe("judge");
			expect(published).toEqual([]);
		} finally {
			decision.resolve(enabled);
		}

		const tools = await pending;
		const names = enabled ? ["glob", "grep", "find"] : ["glob", "grep"];
		expect(published).toEqual([names]);
		expect(tools.map(tool => tool.name)).toEqual(names);
		expect(tools.slice(0, 2).map(tool => tool.description.includes("`find`"))).toEqual([enabled, enabled]);
		expect(resolveAutoFind).toHaveBeenCalledTimes(1);

		// A live re-plan checks the current judge instead of keeping the startup decision.
		const livePlan = await resolveBuiltinToolPlan(session, ["Find"]);
		expect(livePlan.names).toEqual([]);
		expect(livePlan.isAllowed("find")).toBe(false);
	});

	it.each([
		{ mode: "on", toolNames: ["glob", "find"], expectedNames: ["glob", "find"] },
		{ mode: "off", toolNames: ["glob", "find"], expectedNames: ["glob"] },
		{ mode: "auto", toolNames: ["glob"], expectedNames: ["glob"] },
		{ mode: "auto", toolNames: undefined, expectedNames: [] },
	])(
		"does not probe auto-find for $mode with a restricted request of $toolNames",
		async ({ mode, toolNames, expectedNames }) => {
			const session = createTestSession({ restrictToolNames: true }, { "find.enabled": mode });
			const resolveAutoFind = vi.fn(async () => false);
			const tools = await createTools(session, toolNames && [...toolNames], { resolveAutoFind });
			expect(tools.map(tool => tool.name)).toEqual([...expectedNames]);
			expect(resolveAutoFind).not.toHaveBeenCalled();
		},
	);

	it("still exposes eval when only the js backend is allowed or the python kernel is unavailable", async () => {
		expect(await toolNames({}, { "eval.py": false, "eval.js": true })).toContain("eval");
		vi.spyOn(pythonKernel, "checkPythonKernelAvailability").mockResolvedValue({
			ok: false,
			reason: "missing python",
		});
		expect(await toolNames({}, {}, ["eval"])).toEqual(["eval"]);
	});

	it("keeps an explicit tool list top-level when it omits bash", async () => {
		const session = createTestSession();
		const tools = await createTools(session, ["read", "lsp", "write"]);
		expect(session.toolCommands).toBeUndefined();
		expect(tools.map(tool => tool.name)).toEqual(["read", "lsp", "write"]);
	});

	it("gives yield sessions yield but not todo, unless prewalk claims it", async () => {
		// The prewalk plan nudge + todo gate need the child to commit its own todo list before the model hand-off.
		const subagent = await toolNames({ requireYieldTool: true });
		expect(subagent).toContain("yield");
		expect(subagent).not.toContain("todo");
		expect(await toolNames({ requireYieldTool: true, prewalkOwnsTodo: true })).toContain("todo");
	});

	it("offers todo to a prewalk even when todo.enabled is off", async () => {
		const disabled = { "todo.enabled": false };
		expect(await toolNames({}, disabled)).not.toContain("todo");
		expect(await toolNames({ prewalkOwnsTodo: true }, disabled)).toContain("todo");
		expect(await toolNames({ requireYieldTool: true, prewalkOwnsTodo: true }, disabled)).toContain("todo");
	});

	it("offers ask only with a UI and ask.enabled", async () => {
		expect(await toolNames({ hasUI: false })).not.toContain("ask");
		expect(await toolNames({ hasUI: true })).toContain("ask");
		expect(await toolNames({ hasUI: true }, { "ask.enabled": false })).not.toContain("ask");
	});

	it("filters disabled builtin tools by settings", async () => {
		const disabled = ["glob", "grep", "astGrep", "astEdit", "bash", "launch", "web_search", "browser"];
		const names = await toolNames({}, Object.fromEntries(disabled.map(name => [`${name}.enabled`, false])));
		for (const name of ["bash", "launch", "glob", "grep", "ast_grep", "ast_edit", "web_search", "browser"]) {
			expect(names).not.toContain(name);
		}
	});

	it("presents report_issue top-level without bash and as a command with it when Auto-QA is on", async () => {
		const topLevel = createTestSession({}, { "dev.autoqa": true });
		expect((await createTools(topLevel, ["read"])).map(tool => tool.name)).toEqual(["read", "report_issue"]);
		expect(topLevel.toolCommands).toBeUndefined();

		const withBash = createTestSession({}, { "dev.autoqa": true });
		expect((await createTools(withBash, ["bash", "read"])).map(tool => tool.name)).not.toContain("report_issue");
		expect(toolCommandNames(withBash)).toContain("report_issue");
	});

	it("records active tools on the original session object", async () => {
		const session = createTestSession();
		await createTools(session, ["bash"]);
		expect(session.isToolActive?.("bash")).toBe(true);
		expect(session.isToolActive?.("read")).toBe(false);
	});

	it("grants wait to subagents when explicitly requested", async () => {
		const settings = {};
		expect(await toolNames({}, settings, ["read", "wait"])).toContain("wait");
		expect(await toolNames({ taskDepth: 1 }, settings, ["read", "wait"])).toContain("wait");
	});

	it.each<[string, Partial<ToolSession>, boolean, string[] | undefined, boolean]>([
		["top level, requested", {}, true, ["checkpoint", "rewind"], true],
		["subagent, requested", { taskDepth: 1 }, true, ["checkpoint", "rewind"], true],
		["subagent, not requested", { taskDepth: 1 }, true, undefined, false],
		["subagent, disabled", { taskDepth: 1 }, false, ["checkpoint", "rewind"], false],
		["subagent, only checkpoint requested", { taskDepth: 1 }, true, ["checkpoint"], true],
		["subagent, only rewind requested", { taskDepth: 1 }, true, ["rewind"], true],
		["subagent, neither requested", { taskDepth: 1 }, true, ["read"], false],
		[
			"restricted subagent, one side requested",
			{ taskDepth: 1, restrictToolNames: true },
			true,
			["checkpoint"],
			true,
		],
	])("pairs checkpoint/rewind: %s", async (_name, overrides, enabled, requested, present) => {
		const names = await toolNames(overrides, { "checkpoint.enabled": enabled }, requested);
		expect([names.includes("checkpoint"), names.includes("rewind")]).toEqual([present, present]);
	});
});
