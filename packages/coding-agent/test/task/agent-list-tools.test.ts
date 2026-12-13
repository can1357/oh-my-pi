import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

function createSession(cwd: string, settings: Settings): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
}

async function agentLines(session: ToolSession): Promise<(name: string) => string> {
	const { description } = await TaskTool.create(session);
	return name => description.split("\n").find(entry => entry.startsWith(`- \`${name}\``)) ?? "";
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
		const line = await agentLines(createSession("/tmp/omp-agent-list-tools", Settings.isolated()));

		expect(line("lookout")).toContain("read, grep");
		expect(line("lookout")).not.toContain("yield");
		expect(line("lookout")).not.toContain("bash");
		// Unrestricted agents get the full toolset; no grant is advertised.
		expect(line("task")).toStartWith("- `task`");
		expect(line("task")).not.toContain("tools:");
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
		const line = await agentLines(createSession("/tmp/omp-agent-list-models", settings));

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
