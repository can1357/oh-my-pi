import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isReadOnlyAgent, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { repairDoubleEncodedJsonString, repairTaskParams } from "@oh-my-pi/pi-coding-agent/task/repair-args";
import { parseFindingDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { toolSession } from "../helpers/tcodingagen12";

const ENC = "one\\ntwo\\nthree";
const DEC = "one\ntwo\nthree";

describe("repairDoubleEncodedJsonString", () => {
	it("decodes a uniformly double-encoded value (one decode already applied by the provider)", () => {
		expect(repairDoubleEncodedJsonString(ENC)).toBe(DEC);
		expect(repairDoubleEncodedJsonString('a \\"judge\\" \\u2014')).toBe('a "judge" —');
	});

	it("preserves values without a uniform double-encode signature", () => {
		// A Windows path (bare backslashes are not valid escapes), a bare quote, a lone literal `\\n`, and a
		// partially-decoded value whose real newline breaks the JSON round-trip.
		const values = ["C:\\Users\\me", 'say "hi" loudly', "split on \\n then count", "real\nnewline \\t tab"];
		for (const value of values) expect(repairDoubleEncodedJsonString(value)).toBe(value);
	});
});

it("repairTaskParams repairs prose fields (task, context, batch tasks) and never identifiers", () => {
	// `name` carries the double-encode signature: a prose field with this value WOULD be repaired.
	expect(repairTaskParams({ agent: "task", name: ENC, context: ENC, task: ENC })).toEqual({
		agent: "task",
		name: ENC,
		context: DEC,
		task: DEC,
	});
	const untouched = { name: "Beta", task: "plain instructions" };
	const batch = repairTaskParams({ context: ENC, tasks: [{ name: ENC, agent: "task", task: ENC }, untouched] });
	expect(batch).toEqual({ context: DEC, tasks: [{ name: ENC, agent: "task", task: DEC }, untouched] });
	expect(batch.tasks?.[1]).toBe(untouched);
});

describe("task review findings and agents", () => {
	afterEach(() => vi.restoreAllMocks());

	it("parseFindingDetails parses a complete finding, coercing numeric priority, and rejects malformed ones", () => {
		const finding = { title: "[P1] Example", body: "Body", confidence: 0.9, line_start: 10, line_end: 12 };
		const parsed = parseFindingDetails({ ...finding, priority: 1, file_path: "/tmp/x.ts" });
		expect(parsed).toEqual({ ...finding, priority: "P1", file_path: "/tmp/x.ts" });
		expect(parseFindingDetails({})).toBeUndefined();
		expect(parseFindingDetails({ ...finding, priority: "P1" })).toBeUndefined();
	});

	it("isReadOnlyAgent: bundled scout is the only read-only agent; `wait` keeps it, any exec-tier tool loses it", () => {
		const agents = loadBundledAgents();
		const scout = agents.find(agent => agent.name === "scout")!;
		expect(isReadOnlyAgent(scout)).toBe(true);
		for (const name of ["task", "sonic", "reviewer"]) {
			expect(isReadOnlyAgent(agents.find(agent => agent.name === name)!)).toBe(false);
		}
		expect(isReadOnlyAgent({ ...scout, tools: ["read", "grep", "wait", "yield"] })).toBe(true);
		expect(isReadOnlyAgent({ ...scout, tools: ["read", "grep", "wait", "bash"] })).toBe(false);
	});

	// Only the sync path re-discovers agents (async uses the create-time snapshot and returns a job stub),
	// so an empty second discovery surfacing "Unknown agent" proves the missing job manager forced sync.
	it("TaskTool falls back to sync execution when the session has no job manager", async () => {
		const discoverSpy = vi.spyOn(discoveryModule, "discoverAgents");
		const task = {
			name: "task",
			description: "General",
			systemPrompt: "You are a task agent.",
			source: "bundled" as const,
		};
		discoverSpy.mockResolvedValueOnce({ agents: [task], projectAgentsDir: null });
		discoverSpy.mockResolvedValue({ agents: [], projectAgentsDir: null });
		const tool = await TaskTool.create(toolSession({ settings: Settings.isolated({ "async.enabled": true }) }));

		const result = await tool.execute("tool-1", { agent: "task", name: "One", task: "Do the thing." });
		const text = result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		expect(text).toContain('Unknown agent "task"');
		expect(text).toContain("Available: none");
		expect(discoverSpy).toHaveBeenCalledTimes(2);
	});
});
