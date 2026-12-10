import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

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
		const session = {
			cwd: "/tmp/omp-agent-list-tools",
			hasUI: false,
			settings: Settings.isolated(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		const { description } = await TaskTool.create(session as unknown as ToolSession);
		const line = (name: string) => description.split("\n").find(entry => entry.startsWith(`- \`${name}\``)) ?? "";

		expect(line("lookout")).toContain("read, grep");
		expect(line("lookout")).not.toContain("yield");
		expect(line("lookout")).not.toContain("bash");
		// Unrestricted agents get the full toolset; no grant is advertised.
		expect(line("task")).toStartWith("- `task`");
		expect(line("task")).not.toContain("tools:");
	});

	it("names the model each agent runs on, through its override or role", async () => {
		const agent = (name: string, model?: string) => ({
			name,
			description: name,
			systemPrompt: "",
			...(model ? { model: [model] } : {}),
			source: "bundled" as const,
		});
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [agent("task"), agent("reviewer", "@slow"), agent("auditor", "@slow")],
			projectAgentsDir: null,
		});
		const settings = Settings.isolated({
			modelRoles: { slow: "vendor-a/deep-model:high", plan: "vendor-b/planner" },
			"task.agentModelOverrides": { auditor: "@plan" },
		});
		const session = {
			cwd: "/tmp/omp-agent-list-models",
			hasUI: false,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		const { description } = await TaskTool.create(session as unknown as ToolSession);
		const line = (name: string) => description.split("\n").find(entry => entry.startsWith(`- \`${name}\``)) ?? "";

		expect(line("reviewer")).toContain("`@slow = vendor-a/deep-model:high`");
		expect(line("auditor")).toContain("`@plan = vendor-b/planner`");
		// An agent without a configured model follows the caller's model: nothing to name.
		expect(line("task")).not.toContain("runs on");
	});
});
