import { describe, expect, it, vi } from "bun:test";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

const agents = [testAgent(), { ...testAgent("scout"), blocking: true }];

function batchItems(scout: string, sibling: string, siblingAgent = "task") {
	return {
		context: "ctx",
		tasks: [
			{ name: scout, agent: "scout", task: "Research." },
			{ name: sibling, agent: siblingAgent, task: "Build." },
		],
	};
}

describe("task per-item blocking split", () => {
	const createManager = useJobManagers();
	const createTool = (manager: AsyncJobManager) =>
		TaskTool.create(
			taskSession(
				{ "task.batch": true },
				{
					asyncJobManager: manager,
					getAgentId: () => null,
				},
			),
		);

	function gateSpawns(...ids: string[]) {
		const gates = new Map(
			ids.map(id => [id, { started: Promise.withResolvers<void>(), finished: Promise.withResolvers<void>() }]),
		);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async ({ id, agent }) => {
			const gate = gates.get(id);
			if (!gate) throw new Error(`Unexpected spawn: ${id}`);
			gate.started.resolve();
			await gate.finished.promise;
			return taskResult(id, agent.name);
		});
		return {
			started: () => Promise.all([...gates.values()].map(gate => gate.started.promise)),
			finish: (id: string) => gates.get(id)!.finished.resolve(),
		};
	}

	it("runs blocking items inline while non-blocking siblings spawn as jobs", async () => {
		mockDiscovery(agents);
		const gates = gateSpawns("ScoutOne", "WorkerOne");

		const manager = createManager();
		const tool = await createTool(manager);

		const executePromise = tool.execute("tc-mixed", batchItems("ScoutOne", "WorkerOne"));

		// Both spawns run concurrently: the async job is registered immediately,
		// the blocking scout gates the call's return.
		await gates.started();
		const workerJob = manager.getJob("WorkerOne");
		expect(workerJob).toBeDefined();
		expect(workerJob!.status).toBe("running");

		// Releasing only the scout settles the call; the worker keeps running.
		gates.finish("ScoutOne");
		const result = await executePromise;

		const text = taskText(result);
		expect(text).toContain('id="ScoutOne"');
		expect(text).toContain("ScoutOne output.");
		expect(text).toContain("Spawned 1 background agent");
		expect(text).toContain("- `WorkerOne` (job `WorkerOne`)");
		expect(text).not.toContain("WorkerOne output.");

		expect(result.details?.results.map(r => r.id)).toEqual(["ScoutOne"]);
		expect(result.details?.async?.state).toBe("running");
		const progressById = new Map(result.details?.progress?.map(p => [p.id, p.status]));
		expect(progressById.get("ScoutOne")).toBe("completed");
		expect(progressById.get("WorkerOne")).toBe("running");
		expect(manager.getJob("WorkerOne")!.status).toBe("running");

		gates.finish("WorkerOne");
		await manager.getJob("WorkerOne")!.promise;
		expect(manager.getJob("WorkerOne")!.status).toBe("completed");
	});

	it("keeps inline results in post-return job updates and converges async state", async () => {
		mockDiscovery(agents);
		const gates = gateSpawns("ScoutTwo", "WorkerTwo");

		const manager = createManager();
		const tool = await createTool(manager);

		const updates: Array<{ text: string; details: TaskToolDetails }> = [];
		const executePromise = tool.execute("tc-mixed-settle", batchItems("ScoutTwo", "WorkerTwo"), undefined, update => {
			if (update.details) updates.push({ text: taskText(update), details: update.details });
		});

		await gates.started();

		// The async job settles BEFORE the blocking subset: the returned result
		// must already report the converged async state, not a stale "running".
		gates.finish("WorkerTwo");
		await manager.getJob("WorkerTwo")!.promise;
		gates.finish("ScoutTwo");
		const result = await executePromise;

		expect(result.details?.async?.state).toBe("completed");
		expect(result.details?.results.map(r => r.id)).toEqual(["ScoutTwo"]);

		// The job's completion update carries the shared aggregate — inline
		// results included — never an empty-results skeleton, and exactly once.
		const completionUpdates = updates.filter(u => u.text.includes("Background task WorkerTwo complete."));
		expect(completionUpdates).toHaveLength(1);
	});

	it("keeps an all-blocking batch fully synchronous", async () => {
		mockDiscovery(agents);
		const executed: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			executed.push(options.id ?? "?");
			return taskResult(options.id ?? "?", options.agent.name);
		});

		const manager = createManager();
		const tool = await createTool(manager);

		const result = await tool.execute("tc-all-blocking", batchItems("ScoutA", "ScoutB", "scout"));

		expect(executed.sort()).toEqual(["ScoutA", "ScoutB"]);
		expect(result.details?.async).toBeUndefined();
		expect(result.details?.results.map(r => r.id).sort()).toEqual(["ScoutA", "ScoutB"]);
		expect(manager.getAllJobs()).toHaveLength(0);
	});

	it("reports a tool error when the job limit prevents every task from starting", async () => {
		mockDiscovery(agents);
		const run = vi.spyOn(executorModule, "runSubprocess");
		const manager = createManager(1);
		const filler = Promise.withResolvers<string>();
		manager.register("bash", "filler", () => filler.promise, { id: "filler" });
		const tool = await createTool(manager);
		const result = await tool.execute("full", {
			context: "ctx",
			tasks: [{ name: "Worker", agent: "task", task: "Build." }],
		});
		filler.resolve("done");

		expect(result.isError).toBe(true);
		expect(taskText(result)).toContain("Background job limit");
		expect(run).not.toHaveBeenCalled();
	});

	it("returns inline results and reports the failure when async scheduling fails", async () => {
		mockDiscovery(agents);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options =>
			taskResult(options.id ?? "?", options.agent.name),
		);

		// A running non-queued filler job exhausts maxRunningJobs, so the
		// worker spawn's registration throws while the scout still runs inline.
		const filler = Promise.withResolvers<string>();
		const manager = createManager(1);
		manager.register("bash", "filler", () => filler.promise, { id: "filler" });

		const tool = await createTool(manager);
		const result = await tool.execute("tc-mixed-schedfail", batchItems("ScoutThree", "WorkerThree"));
		filler.resolve("done");

		const text = taskText(result);
		expect(result.isError).not.toBe(true);
		expect(text).toContain('id="ScoutThree"');
		expect(text).toContain("Failed to schedule 1 spawn");
		expect(text).toContain("WorkerThree");
		expect(result.details?.results.map(r => r.id)).toEqual(["ScoutThree"]);
		expect(result.details?.async?.state).toBe("failed");
		expect(manager.getJob("WorkerThree")).toBeUndefined();
	});
});
