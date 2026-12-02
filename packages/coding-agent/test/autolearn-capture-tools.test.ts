import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { cfgAutolearnCaptureTools } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveAutoLearnCaptureTools } from "@oh-my-pi/pi-coding-agent/sdk";

function stubTool(name: string): AgentTool {
	return { name } as AgentTool;
}

const session = new Map(
	["manage_skill", "learn", "read", "grep", "bash", "mcp__srv__read"].map(name => [name, stubTool(name)]),
);
const lookup = (name: string) => session.get(name);

describe("autolearn.captureTools", () => {
	it("defaults to manage_skill and learn", () => {
		expect(cfgAutolearnCaptureTools.get(Settings.isolated())).toEqual(["manage_skill", "learn"]);
	});

	it("resolves the default pair in order", () => {
		const names = resolveAutoLearnCaptureTools(["manage_skill", "learn"], lookup).map(t => t.name);
		expect(names).toEqual(["manage_skill", "learn"]);
	});

	it("adds read-only built-ins the session has", () => {
		const names = resolveAutoLearnCaptureTools(["manage_skill", "learn", "read", "grep"], lookup).map(t => t.name);
		expect(names).toEqual(["manage_skill", "learn", "read", "grep"]);
	});

	it("drops write-capable, MCP, unknown, duplicate and missing tools", () => {
		const names = resolveAutoLearnCaptureTools(
			["read", "bash", "mcp__srv__read", "nope", "read", "find", "learn"],
			lookup,
		).map(t => t.name);
		expect(names).toEqual(["read", "learn"]);
	});

	it("an empty list leaves the capture turn nothing to run", () => {
		expect(resolveAutoLearnCaptureTools([], lookup)).toEqual([]);
	});
});
