import * as ataskModule from "@oh-my-pi/pi-coding-agent/task/atask";
import * as ataskRestoreModule from "@oh-my-pi/pi-coding-agent/task/atask-restore";
const ROUTING_TASK_ID = "at-carry-routing-fixture";
beforeEach(() => {
	vi.spyOn(ataskRestoreModule, "recordAtaskTaskRestore").mockResolvedValue(undefined);
	vi.spyOn(ataskModule, "runAtaskTask").mockImplementation(async (options, body) =>
		body(options.task, options.cwd, options.taskId ?? ROUTING_TASK_ID, options.signal ?? new AbortController().signal),
	);
});
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { TextTap } from "@oh-my-pi/pi-coding-agent/job-widgets/text-tap";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress, TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskSession, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

describe("task job widget inputs", () => {
	const createManager = useJobManagers();
	it("exposes the subagent's tool results, its own jobs' sources and a live brief", async () => {
		mockDiscovery([testAgent()]);
		const manager = createManager();
		const childOut = new TextTap("out", "bench --stream");
		const midRun = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const progress: AgentProgress = { ataskId: ROUTING_TASK_ID,
				index: options.index,
				id: options.id,
				agent: options.agent.name,
				agentSource: "bundled",
				status: "running",
				task: options.task,
				assignment: options.assignment,
				recentTools: [],
				recentOutput: [],
				toolCount: 2,
				requests: 1,
				tokens: 0,
				cost: 0,
				durationMs: 0,
				completionPercent: 40,
				stage: "benchmarking the decoder",
				watch: "BENCH lines in bench_1 out, tok_s higher is better",
			};
			options.onToolResult?.({ tool: "read", intent: "read the bench script", text: "#!/bin/sh", isError: false });
			options.onToolResult?.({
				tool: "bash",
				text: `${"x".repeat(70 * 1024)}BENCH tok_s=186`,
				isError: false,
			});
			// The subagent's own background job, registered under its id like a bash job would be.
			manager.register(
				"bash",
				"bench",
				async () => {
					await finish.promise;
					return "done";
				},
				{
					id: "bench_1",
					ownerId: options.id,
					widgetInputs: { sources: () => [childOut], brief: () => ({ kind: "bash", command: "bench --stream" }) },
				},
			);
			options.onProgress?.(progress);
			midRun.resolve();
			await finish.promise;
			return taskResult(options.id, options.agent.name, { ataskId: ROUTING_TASK_ID,
				index: options.index,
				task: options.task,
				output: "done",
			});
		});
		const session = taskSession(
			{ "async.enabled": true, "task.batch": true },
			{
				getAgentId: () => "Main",
				getToolCallIntent: (toolCallId: string) =>
					toolCallId === "tc-bench" ? "benchmark the decoder" : undefined,
				asyncJobManager: manager,
			},
		);
		const tool = await TaskTool.create(session);
		const started = await tool.execute("tc-bench", {
			context: "Decoder throughput work.",
			tasks: [{ ataskId: ROUTING_TASK_ID, name: "Bencher", task: "Benchmark the streaming decoder." }],
		} as TaskParams);
		const job = manager.getJob(started.details!.async!.jobId)!;
		await midRun.promise;

		const inputs = job.widgetInputs!;
		const sources = inputs.sources();
		expect(sources.map(source => source.id)).toEqual(["tools", "bench_1:out"]);
		const tools = sources[0]!.read(0);
		expect(tools.open).toBe(true);
		expect(tools.text.startsWith("\n» read read the bench script\n#!/bin/sh\n\n» bash\n")).toBe(true);
		// Each result keeps its newest 64 Ki characters.
		expect(tools.text.endsWith("BENCH tok_s=186\n")).toBe(true);
		expect(tools.text.length).toBe(
			"\n» read read the bench script\n#!/bin/sh\n".length + "\n» bash\n".length + 64 * 1024 + 1,
		);

		childOut.append("BENCH tok_s=190\n");
		expect(sources[1]!.read(0).text).toBe("BENCH tok_s=190\n");
		expect(inputs.brief()).toEqual({
			kind: "task",
			task: "Benchmark the streaming decoder.",
			intent: "benchmark the decoder",
			watch: "BENCH lines in bench_1 out, tok_s higher is better",
			stage: "benchmarking the decoder",
		});

		finish.resolve();
		await job.promise;
		expect(inputs.sources()[0]!.read(0).open).toBe(false);
	});
});
