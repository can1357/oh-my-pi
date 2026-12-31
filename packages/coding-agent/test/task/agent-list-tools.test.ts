import { afterEach, describe, expect, it, vi } from "bun:test";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgFindEnabled, cfgGrepEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { bundledModel, fakeModelRegistry, selectorOf, taskAgent } from "../helpers/ucodingagen9";

function createSession(cwd: string, settings: Settings): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
}

function agentLines(tool: TaskTool): (name: string) => string {
	const lines = tool.description.split("\n");
	// The agent list follows the input descriptions, which also include a `task` entry.
	return name => lines.findLast(entry => entry.startsWith(`- \`${name}\``)) ?? "";
}

describe("task description agent tool grants", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("lists each restricted agent's tools so the spawner can see a missing shell", async () => {
		const agent = (name: string, tools?: string[]) => ({
			name,
			description: name,
			systemPrompt: "",
			tools,
			source: "bundled" as const,
		});
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [agent("task"), agent("lookout", ["read", "grep", "yield"])],
			projectAgentsDir: null,
		});
		const line = agentLines(await TaskTool.create(createSession("/tmp/omp-agent-list-tools", Settings.isolated())));

		expect(line("lookout")).toContain("read, grep");
		expect(line("lookout")).not.toContain("yield");
		expect(line("lookout")).not.toContain("bash");
		// Unrestricted agents get the full toolset; no grant is advertised.
		expect(line("task")).toStartWith("- `task`");
		expect(line("task")).not.toContain("tools:");
	});

	it("filters disabled grants and restores them when settings change without rediscovering the agent", () => {
		const settings = Settings.isolated({
			"find.enabled": "off",
			"grep.enabled": false,
			"glob.enabled": false,
			"astGrep.enabled": false,
			"web_search.enabled": true,
			"lsp.enabled": false,
		});
		const session = createSession("/tmp/omp-agent-disabled-tools", settings);
		session.isToolActive = name => name === "task";
		const tool = TaskTool.withAgents(session, [
			{
				name: "lookout",
				description: "Search",
				systemPrompt: "",
				source: "project",
				tools: ["read", "find", "grep", "glob", "ast_grep", "lsp", "web_search", "yield"],
			},
		]);
		expect(tool.description).toContain("(tools: read, web_search)");

		cfgFindEnabled.override(settings, "on");
		cfgGrepEnabled.override(settings, true);
		expect(tool.description).toContain("(tools: read, find, grep, web_search)");
	});

	it("advertises the enabled plan-mode grants instead of each agent's normal tools", () => {
		const settings = Settings.isolated({
			"find.enabled": "on",
			"grep.enabled": false,
			"glob.enabled": true,
			"web_search.enabled": true,
			"astGrep.enabled": true,
		});
		const session = createSession("/tmp/omp-agent-plan-tools", settings);
		session.getPlanModeState = () => ({ enabled: true, planFilePath: "local://PLAN.md" });
		const tool = TaskTool.withAgents(session, [
			taskAgent,
			{ ...taskAgent, name: "reviewer", tools: ["read", "find", "bash", "lsp", "ast_grep"] },
		]);
		const line = agentLines(tool);
		expect(line("reviewer")).toContain("(tools: read, glob, web_search, ast_grep)");
		expect(line("task")).toContain("(tools: read, glob, web_search)");

		session.getPlanModeState = () => undefined;
		const normal = agentLines(tool);
		expect(normal("reviewer")).toContain("find");
		expect(normal("task")).not.toContain("tools:");
	});

	it("checks the native judge for auto-find even when the parent only exposes task", () => {
		const judge = bundledModel("opencode-go", "jev-1.13-free");
		const settings = Settings.isolated({ "find.enabled": "auto", modelRoles: { judge: selectorOf(judge) } });
		const session = createSession("/tmp/omp-agent-auto-find", settings);
		session.isToolActive = name => name === "task";
		session.findHintVisible = false;
		session.modelRegistry = fakeModelRegistry(judge);
		const tool = TaskTool.withAgents(session, [{ ...taskAgent, tools: ["read", "find"] }]);
		expect(tool.description).toContain("(tools: read, find)");

		session.modelRegistry = fakeModelRegistry([]);
		expect(tool.description).toContain("(tools: read)");
	});

	it("advertises auto-find per child provider when judgments cannot cross providers", () => {
		const parent = bundledModel("anthropic", "claude-sonnet-4-5");
		const child = bundledModel("opencode-go", "deepseek-v4.1-flash");
		const judge = bundledModel("opencode-go", "jev-1.13-free");
		const settings = Settings.isolated({
			"find.enabled": "auto",
			"models.noJudge": true,
			modelRoles: { judge: selectorOf(judge), slow: selectorOf(child) },
			"task.agentModelOverrides": { reviewer: "@slow" },
		});
		const session = createSession("/tmp/omp-agent-provider-find", settings);
		session.modelRegistry = fakeModelRegistry([parent, child, judge]);
		session.getActiveModel = () => parent;
		const agent = { ...taskAgent, tools: ["read", "find"] };
		const tool = TaskTool.withAgents(session, [
			{ ...agent, name: "inherited" },
			{ ...agent, name: "reviewer", model: [selectorOf(parent)] },
			{ ...agent, name: "other", model: [selectorOf(parent)] },
		]);
		const fromParent = agentLines(tool);
		expect(fromParent("inherited")).toContain("(tools: read)");
		expect(fromParent("reviewer")).toContain("(tools: read, find)");

		session.getActiveModel = () => child;
		const fromChild = agentLines(tool);
		expect(fromChild("inherited")).toContain("(tools: read, find)");
		expect(fromChild("other")).toContain("(tools: read)");

		// Offline mode also restricts the spawn itself to the parent's provider.
		cfgOffline.override(settings, true);
		expect(agentLines(tool)("other")).toContain("(tools: read, find)");
	});

	it("names the ordered model candidates each agent runs on, through its override or role", async () => {
		const agent = (name: string, model?: string) => ({
			name,
			description: name,
			systemPrompt: "",
			...(model ? { model: [model] } : {}),
			source: "bundled" as const,
		});
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [agent("task"), agent("reviewer", "@slow"), agent("auditor", "@slow"), agent("mixer", "@slow")],
			projectAgentsDir: null,
		});
		const settings = Settings.isolated({
			modelRoles: { slow: "vendor-a/deep-model:high,vendor-c/backup", plan: "vendor-b/planner" },
			"task.agentModelOverrides": { auditor: "@plan", mixer: "@plan,vendor-d/direct" },
		});
		const line = agentLines(await TaskTool.create(createSession("/tmp/omp-agent-list-models", settings)));

		// Every configured candidate in spawn order: a later one runs when an earlier one is unavailable,
		// and the caller's own model when none of them is.
		expect(line("reviewer")).toContain(
			"(configured models: `@slow` = `vendor-a/deep-model:high`, else `vendor-c/backup`; your model if none is usable)",
		);
		expect(line("auditor")).toContain("(configured models: `@plan` = `vendor-b/planner`;");
		// A selector list is not one role, so no alias label.
		expect(line("mixer")).toContain("(configured models: `vendor-b/planner`, else `vendor-d/direct`;");
		// The list does not advertise a `model` override the preflight may reject.
		expect(line("reviewer")).not.toContain("unless");
		// An agent without a configured model follows the caller's model: nothing to name.
		expect(line("task")).not.toContain("configured models");
	});
});
