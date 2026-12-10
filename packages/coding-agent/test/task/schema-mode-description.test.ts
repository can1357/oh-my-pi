import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";

afterEach(() => vi.restoreAllMocks());

it.each([
	[undefined, "`schemaMode`: default permissive warns after retries; strict fails."],
	["strict", "`schemaMode`: default strict fails after retries; permissive warns."],
] as const)(
	"tells the model that subagents of a %s session default to its schemaMode",
	async (outputSchemaMode, line) => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
		const tool = await TaskTool.create({
			cwd: "/tmp/task-schema-mode-description",
			hasUI: false,
			settings: Settings.isolated({ "task.structured": true }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			outputSchemaMode,
		});
		expect(tool.description).toContain(line);
	},
);
