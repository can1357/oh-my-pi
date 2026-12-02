/**
 * A batch call's `wake: "all"` holds its background results until the last of
 * them settles, then delivers them together; an item's own `wake` overrides the
 * call's, and without `wake` every result delivers as it lands.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

describe("task wake waves", () => {
	const createManager = useJobManagers();

	/** Runs `params` as one call whose spawns finish when told; returns the call result and its deliveries. */
	async function spawn(manager: AsyncJobManager, params: TaskParams, ids: string[]) {
		mockDiscovery([testAgent()]);
		const gates = new Map(ids.map(id => [id, Promise.withResolvers<void>()]));
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async ({ id, agent }) => {
			await gates.get(id)!.promise;
			return taskResult(id, agent.name);
		});
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", jobId => {
			delivered.push(jobId);
		});
		const session = taskSession(
			{ "async.enabled": true, "task.batch": true },
			{ asyncJobManager: manager, getAgentId: () => "Main" },
		);
		const tool = await TaskTool.create(session);
		const result = await tool.execute("tc-wave", params);
		const finish = async (id: string) => {
			gates.get(id)!.resolve();
			await manager.getJob(id)?.promise;
			await manager.drainDeliveries({ timeoutMs: 2_000 });
		};
		return { result, delivered, finish };
	}

	it("holds the call's results until the last settles, while an item's `each` delivers as it lands", async () => {
		const manager = createManager();
		const { result, delivered, finish } = await spawn(
			manager,
			{
				context: "ctx",
				wake: "all",
				tasks: [
					{ name: "First", task: "A." },
					{ name: "Second", task: "B." },
					{ name: "Solo", task: "C.", wake: "each" },
				],
			},
			["First", "Second", "Solo"],
		);
		expect(taskText(result)).toContain('2 of them share one wave (`wake: "all"`)');

		await finish("First");
		await finish("Solo");
		expect(delivered).toEqual(["Solo"]);

		await finish("Second");
		expect(delivered).toEqual(["Solo", "First", "Second"]);
	});

	it("delivers every result as it lands without `wake`", async () => {
		const manager = createManager();
		const { result, delivered, finish } = await spawn(
			manager,
			{
				context: "ctx",
				tasks: [
					{ name: "First", task: "A." },
					{ name: "Second", task: "B." },
				],
			},
			["First", "Second"],
		);
		expect(taskText(result)).not.toContain("share one wave");

		await finish("First");
		expect(delivered).toEqual(["First"]);
		await finish("Second");
		expect(delivered).toEqual(["First", "Second"]);
	});
});
