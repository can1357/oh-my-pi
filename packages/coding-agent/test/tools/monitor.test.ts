import { afterEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { LineJournal, runJobOutputs } from "@oh-my-pi/pi-coding-agent/async/job-output";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TextTap } from "@oh-my-pi/pi-coding-agent/job-widgets/text-tap";
import { MonitorTool } from "@oh-my-pi/pi-coding-agent/tools/monitor";

function monitorFor(manager: AsyncJobManager): MonitorTool {
	return new MonitorTool({
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({}),
		asyncJobManager: manager,
		getAgentId: () => "Main",
	});
}

describe("MonitorTool", () => {
	const managers: AsyncJobManager[] = [];
	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.dispose();
	});

	it("returns when widget output matches the pattern", async () => {
		const manager = new AsyncJobManager({});
		managers.push(manager);
		const tap = new TextTap("out", "build log");
		const settle = Promise.withResolvers<void>();
		const id = manager.register(
			"bash",
			"npm test",
			async () => {
				await settle.promise;
			},
			{
				ownerId: "Main",
				widgetInputs: {
					sources: () => [tap],
					brief: () => ({ kind: "bash", command: "npm test" }),
				},
			},
		);
		tap.append("all PASS\n");
		const tool = monitorFor(manager);
		const result = await tool.execute("call", { job: id, pattern: "PASS", debounce_ms: 0 });
		expect(result.details?.matched).toBe(true);
		expect(result.details?.lines).toEqual(["all PASS"]);
		settle.resolve();
	});

	it("times out when the pattern never matches", async () => {
		const manager = new AsyncJobManager({});
		managers.push(manager);
		const journal = new LineJournal();
		const settle = Promise.withResolvers<void>();
		const id = manager.register(
			"bash",
			"slow",
			async () => {
				await settle.promise;
			},
			{ ownerId: "Main", outputs: runJobOutputs(journal, undefined) },
		);
		journal.push("still working\n");
		const tool = monitorFor(manager);
		const result = await tool.execute("call", { job: id, pattern: "DONE", timeout: 1, debounce_ms: 0 });
		expect(result.details?.timedOut).toBe(true);
		expect(result.details?.matched).toBe(false);
		settle.resolve();
	});

	it("rejects jobs owned by another agent", async () => {
		const manager = new AsyncJobManager({});
		managers.push(manager);
		const id = manager.register("bash", "secret", async () => {}, { ownerId: "Other" });
		const tool = monitorFor(manager);
		await expect(tool.execute("call", { job: id, pattern: "x" })).rejects.toThrow(/No background job/);
	});
});