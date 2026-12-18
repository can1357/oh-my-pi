import { afterEach, expect, it, vi } from "bun:test";
import { TaskTool } from "../../src/task/index";
import { isScoutSpawnable, resolveSpawnPolicy } from "../../src/task/spawn-policy";
import { getTaskSchema } from "../../src/task/types";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";

afterEach(() => vi.restoreAllMocks());

const settings = { "task.batch": true, "task.isolation.enabled": false };

it("uses the first allowed spawn as the schema default", () => {
	const schema = getTaskSchema({ isolationEnabled: false, batchEnabled: false, defaultAgent: "fact-finder" });
	expect(schema({ task: "check", solutionSpace: "c" })).toEqual({
		agent: "fact-finder",
		task: "check",
		solutionSpace: "c",
	});
});

it("keeps a required `agent` apart from a default agent named `null`", () => {
	const named = getTaskSchema({ isolationEnabled: false, batchEnabled: false, defaultAgent: "null" });
	const required = getTaskSchema({ isolationEnabled: false, batchEnabled: false, defaultAgent: null });
	expect(named({ task: "check", solutionSpace: "c" })).toMatchObject({ agent: "null" });
	expect(String(required({ task: "check", solutionSpace: "c" }))).toContain("agent");
});

it.each([
	{ spawns: "*", disabled: [], expected: "task" },
	{ spawns: "*", disabled: ["task"], expected: null },
	{ spawns: "task,reviewer", disabled: ["task"], expected: "reviewer" },
	{ spawns: "task", disabled: ["task"], expected: null },
])("never defaults to a disabled agent (spawns=$spawns, disabled=$disabled)", ({ spawns, disabled, expected }) => {
	expect(resolveSpawnPolicy(spawns, disabled).defaultAgent).toBe(expected);
});

it("requires `agent` when the default agent is disabled", async () => {
	mockDiscovery([testAgent("task"), { ...testAgent("builder"), description: "Builds." }]);
	const tool = await TaskTool.create(taskSession({ ...settings, "task.disabledAgents": ["task"] }));
	const schema = tool.parameters as (input: unknown) => unknown;
	expect(String(schema({ tasks: [{ task: "check", solutionSpace: "c" }], context: "x" }))).toContain("agent");
	expect(schema({ tasks: [{ agent: "builder", task: "check", solutionSpace: "c" }], context: "x" })).toMatchObject({
		tasks: [{ agent: "builder" }],
	});
});

it("filters agent descriptions to the allowed spawn list", async () => {
	mockDiscovery([{ ...testAgent("fact-finder"), description: "Find facts." }, testAgent("oracle")]);
	const tool = await TaskTool.create(taskSession(settings, { getSessionSpawns: () => "fact-finder" }));
	expect(tool.description).toContain("- `fact-finder`: Find facts.");
	expect(tool.description).not.toContain("- `oracle`:");
});

it.each([
	{ disabled: undefined, spawns: "*", expected: true },
	{ disabled: ["scout"], spawns: "*", expected: false },
	{ disabled: undefined, spawns: false, expected: false },
	{ disabled: undefined, spawns: "", expected: false },
	{ disabled: undefined, spawns: "reviewer", expected: false },
	{ disabled: ["reviewer"], spawns: "scout,reviewer", expected: true },
])("applies scout policy with disabled=$disabled and spawns=$spawns", ({ disabled, spawns, expected }) => {
	expect(isScoutSpawnable(disabled, spawns)).toBe(expected);
});

it.each([false, true])("omits scout from the task description only when disabled=%s", async disabled => {
	mockDiscovery([testAgent("scout"), { ...testAgent("reviewer"), description: "Reviewer." }]);
	const tool = await TaskTool.create(taskSession({ ...settings, "task.disabledAgents": disabled ? ["scout"] : [] }));
	expect(tool.description).toContain("- `reviewer`: Reviewer.");
	if (disabled) expect(tool.description).not.toContain("scout");
	else expect(tool.description).toContain("- `scout`:");
});
