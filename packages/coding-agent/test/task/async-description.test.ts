import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

afterEach(() => vi.restoreAllMocks());

it("updates async guidance when wait availability changes", async () => {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
	const settings = Settings.isolated();
	let waitActive = true;
	const tool = await TaskTool.create({
		cwd: "/tmp/task-async-description",
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		isToolActive: (name: string) => name !== "wait" || waitActive,
	} as unknown as ToolSession);
	for (const waitTool of [true, false]) {
		waitActive = waitTool;
		const description = tool.description;
		expect(description).toContain("Results auto-deliver");
		expect(description.includes("Call `wait`")).toBe(waitTool);
	}
});
