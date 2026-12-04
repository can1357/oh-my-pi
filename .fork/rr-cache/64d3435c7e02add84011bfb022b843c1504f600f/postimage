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
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

const taskAgent = testAgent();

function createSession(options: {
	manager: AsyncJobManager;
	settings?: Record<string, unknown>;
	spawns?: string | boolean;
	cwd?: string;
}) {
	return taskSession(
		{ "async.enabled": true, ...options.settings },
		{
			cwd: options.cwd ?? "/tmp",
			getSessionSpawns: () => options.spawns ?? "*",
			asyncJobManager: options.manager,
		},
	);
}

describe("task async preflight", () => {
	const manager = useJobManagers();

	it.each([
		{
			name: "Unknown",
			params: { ataskId: ROUTING_TASK_ID, agent: "missing", name: "Unknown", task: "Work." },
			expectation: 'Unknown agent "missing"',
		},
		{
			name: "Disabled",
			params: { ataskId: ROUTING_TASK_ID, agent: "task", name: "Disabled", task: "Work." },
			settings: { "task.disabledAgents": ["task"] },
			expectation: 'Agent "task" is disabled',
		},
		{
			name: "Disallowed",
			params: { ataskId: ROUTING_TASK_ID, agent: "task", name: "Disallowed", task: "Work." },
			spawns: "scout",
			expectation: "Cannot spawn 'task'",
		},
	])(
		"returns $name policy errors before registering an async job",
		async ({ name, params, settings, spawns, expectation }) => {
			mockDiscovery([taskAgent]);
			const jobs = manager();
			const tool = await TaskTool.create(createSession({ manager: jobs, settings, spawns }));

			const result = await tool.execute("preflight", params as TaskParams);

			expect(taskText(result)).toContain(expectation);
			expect(result.isError).toBe(true);
			expect(jobs.getJob(name)).toBeUndefined();
		},
	);

	it.each([true, false])("rejects invalid batches before dispatching (async=%s)", async enabled => {
		mockDiscovery([taskAgent]);
		const dispatch = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("unexpected"));
		const jobs = manager();
		const register = vi.spyOn(jobs, "register");
		const tool = await TaskTool.create(
			createSession({ manager: jobs, settings: { "task.batch": true, "async.enabled": enabled } }),
		);
		const result = await tool.execute("batch-preflight", {
			context: "Shared context.",
			tasks: [
				{ ataskId: ROUTING_TASK_ID, name: "Invalid", agent: "missing", task: "Invalid work." },
				{ ataskId: ROUTING_TASK_ID, name: "AlsoInvalid", agent: "also-missing", task: "More invalid work." },
				{ ataskId: ROUTING_TASK_ID, name: "Valid", agent: "task", task: "Valid work." },
			],
		});

		const text = taskText(result);
		expect(result.isError).toBe(true);
		expect(text).toContain('Task Invalid failed preflight: Unknown agent "missing"');
		expect(text).toContain('Task AlsoInvalid failed preflight: Unknown agent "also-missing"');
		expect(register).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
	});

	it.each([false, true])("treats a blank per-call model as omitted (batch=%s)", async batch => {
		mockDiscovery([taskAgent]);
		const runSubprocess = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("BlankModel"));
		const tool = await TaskTool.create(
			createSession({ manager: manager(), settings: { "async.enabled": false, "task.batch": batch } }),
		);

		const result = await tool.execute(
			"blank-model",
			(batch
				? {
						context: "Shared context.",
						tasks: [{ ataskId: ROUTING_TASK_ID, name: "BlankModel", agent: "task", task: "Do work.", model: "" }],
					}
				: { ataskId: ROUTING_TASK_ID, name: "BlankModel", agent: "task", task: "Do work.", model: "" }) as TaskParams,
		);

		expect(result.isError).toBeFalsy();
		expect(runSubprocess).toHaveBeenCalledTimes(1);
		// A blank selector is absence: the task uses its configured model, not a per-call route.
		expect(runSubprocess.mock.calls[0]?.[0]?.perCallModelGrants).toBeUndefined();
	});

	it("names the searched agent directories, home-shortened, when the agent is unknown", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unknown-agent-"));
		try {
			const projectDir = path.join(home, "project");
			await fs.mkdir(path.join(projectDir, ".omp", "agents"), { recursive: true });
			vi.spyOn(os, "homedir").mockReturnValue(home);
			const tool = await TaskTool.create(createSession({ manager: manager(), cwd: projectDir }));

			const result = await tool.execute("unknown", { ataskId: ROUTING_TASK_ID,
				agent: "missing",
				name: "Unknown",
				task: "Work.",
			} as TaskParams);

			const text = taskText(result);
			// shortenPath renders home paths as portable `~/…` on every platform.
			expect(text).toContain("Searched: ~/project/.omp/agents");
			expect(text).not.toContain(home);
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});
