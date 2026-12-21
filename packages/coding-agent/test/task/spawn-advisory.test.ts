import { describe, expect, it, vi } from "bun:test";
import { buildSpecializationAdvisory, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

describe("buildSpecializationAdvisory", () => {
	it.each([
		{ agents: ["task", "task"], capacity: false },
		{ agents: ["task"], capacity: true },
		{ agents: ["reviewer", "scout"], capacity: true },
		{ agents: ["task", "scout"], capacity: true },
	])("stays silent for $agents (spawn capacity: $capacity)", ({ agents, capacity }) => {
		expect(buildSpecializationAdvisory([...agents], capacity)).toBeUndefined();
	});

	it("counts sonic as generic alongside task", () => {
		expect(buildSpecializationAdvisory(["sonic", "task"], true)).toContain("2 generic workers (`sonic`, `task`)");
	});
});

describe("task tool spawn advisory", () => {
	useJobManagers();

	it.each([
		{ suppress: false, scoutDisabled: false },
		{ suppress: false, scoutDisabled: true },
		{ suppress: true, scoutDisabled: false },
	])("gates advice (suppressed=$suppress, scout disabled=$scoutDisabled)", async ({ suppress, scoutDisabled }) => {
		mockDiscovery([testAgent()]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async ({ id }) => taskResult(id));
		const tool = await TaskTool.create(
			taskSession(
				{
					"task.isolation.enabled": false,
					"task.batch": true,
					...(scoutDisabled ? { "task.disabledAgents": ["scout"] } : {}),
				},
				{ suppressSpawnAdvisory: suppress },
			),
		);
		const result = await tool.execute("tc", {
			context: "shared background",
			tasks: [
				{ name: "First", task: "Do one thing" },
				{ name: "Second", task: "Do another thing" },
			],
		});
		const text = taskText(result);
		if (suppress || scoutDisabled) expect(text).not.toContain('`agent: "scout"`');
		else expect(text).toContain('`agent: "scout"`');
		if (scoutDisabled) expect(text).not.toContain("scout");
	});
});
