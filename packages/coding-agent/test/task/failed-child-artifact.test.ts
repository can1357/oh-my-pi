/**
 * A child that finished and wrote its output, followed by a failure in a later
 * step (the isolation merge), still owes the parent its exit status and the
 * artifact. Without them the parent sees a bare error and redoes the work.
 * A call that ran several children is an error when any one of them failed
 * this way, the same as a one-child call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskResult, taskSession, testAgent } from "../helpers/Ucodingagen10";

const AGENT = testAgent("worker");
const BLOCKING_AGENT = { ...testAgent("reviewer"), blocking: true };

async function initRepo(dir: string): Promise<void> {
	const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "ignore" });
	git("init", "-q");
	await Bun.write(path.join(dir, "README.md"), "seed\n");
	git("add", "README.md");
	git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed");
}

function createSession(cwd: string, settings: Record<string, unknown> = {}, asyncJobManager?: AsyncJobManager) {
	return taskSession(
		{
			"task.isolation.enabled": true,
			"task.isolation.apply": true,
			"isolation.backend": "rcopy",
			...settings,
		},
		{ cwd, asyncJobManager },
	);
}

/**
 * Every child exits 0. An isolated child's checkout stops being a git
 * repository once it finishes, so its merge step throws; a plain child has
 * nothing to merge.
 */
async function finishChildrenThenBreakMerge(dir: string): Promise<void> {
	await initRepo(dir);
	vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions, agentId }) => {
		await fs.rm(path.join(dir, ".git"), { recursive: true, force: true });
		return taskResult(agentId, baseOptions.agent.name);
	});
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options =>
		taskResult(options.id, options.agent.name),
	);
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
	resetSettingsForTest();
});

describe("failed child evidence", () => {
	it("hands the parent the finished child's exit status and readable artifact when the merge throws", async () => {
		using tempDir = TempDir.createSync("@omp-failed-child-");
		mockDiscovery([AGENT]);
		await initRepo(tempDir.path());
		let artifactPath = "";
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions, agentId }) => {
			// The real isolation context was prepared; the checkout stops being a
			// git repository after the child finishes, so the merge step throws.
			await fs.rm(path.join(tempDir.path(), ".git"), { recursive: true, force: true });
			const artifactsDir = baseOptions.artifactsDir;
			if (!artifactsDir) throw new Error("artifactsDir missing");
			artifactPath = path.join(artifactsDir, `${agentId}.md`);
			await Bun.write(artifactPath, "Findings: 42 rows.");
			return taskResult(agentId, "worker", {
				output: "Findings: 42 rows.",
				outputPath: artifactPath,
				patchPath: path.join(artifactsDir, `${agentId}.patch`),
				resolvedModel: "anthropic/claude-opus-5-5:high",
				resolvedModelIsFallback: false,
			};
		});

		const tool = await TaskTool.create(createSession(tempDir.path()));
		const result = await tool.execute("tc-failed", {
			agent: "worker",
			task: "Inspect the target.",
			isolated: true,
		} as TaskParams);

		const text = result.content.find(part => part.type === "text");
		const salvaged = result.details?.results[0];
		expect(result.isError).toBe(true);
		expect(salvaged?.exitCode).toBe(0);
		expect(salvaged?.outputPath).toBe(artifactPath);
		expect(text?.type === "text" ? text.text : "").toContain("The child finished before this failure: exit 0.");
		expect(text?.type === "text" ? text.text : "").toContain(`Its output is at \`agent://${salvaged?.id}\``);
		// The child resolved a model before the merge threw, so the failure the
		// parent reads carries the model and the fallback verdict: the parent
		// verifies which model ran without parsing the child's session JSONL
		// (#16135 review).
		expect(text?.type === "text" ? text.text : "").toContain('model="anthropic/claude-opus-5-5:high"');
		expect(text?.type === "text" ? text.text : "").not.toContain("fallback=");
		// The artifact the failure points at survives the run's cleanup.
		const resolved = await new AgentProtocolHandler().resolve(parseInternalUrl(`agent://${salvaged?.id}`));
		expect(resolved.content).toBe("Findings: 42 rows.");
		await fs.rm(path.dirname(artifactPath), { recursive: true, force: true });
	});

	it.each([
		{ lane: "one child's merge throws", isolated: true },
		{ lane: "both children finish", isolated: false },
	])("marks a two-child call an error only when a child failed: $lane", async ({ isolated }) => {
		using tempDir = TempDir.createSync("@omp-failed-child-");
		mockDiscovery([AGENT]);
		await finishChildrenThenBreakMerge(tempDir.path());

		const tool = await TaskTool.create(createSession(tempDir.path(), { "async.enabled": false }));
		const result = await tool.execute("tc-two-children", {
			context: "Shared context.",
			tasks: [
				{ name: "Changer", agent: "worker", task: "Change the file.", isolated },
				{ name: "Reader", agent: "worker", task: "Read the file." },
			],
		});

		// Only the child whose merge threw carries an error; the sibling's row stays clean.
		expect(result.details?.results.map(row => row.error !== undefined)).toEqual([isolated, false]);
		expect(result.isError === true).toBe(isolated);
	});

	it("marks a mixed call an error when its blocking child's merge throws", async () => {
		using tempDir = TempDir.createSync("@omp-failed-child-");
		mockDiscovery([AGENT, BLOCKING_AGENT]);
		await finishChildrenThenBreakMerge(tempDir.path());
		const manager = new AsyncJobManager({ onJobComplete: () => {} });

		try {
			const tool = await TaskTool.create(createSession(tempDir.path(), { "async.enabled": true }, manager));
			const result = await tool.execute("tc-mixed", {
				context: "Shared context.",
				tasks: [
					{ name: "Reviewer", agent: "reviewer", task: "Review the change.", isolated: true },
					{ name: "Builder", agent: "worker", task: "Build the change." },
				],
			});
			await manager.getJob("Builder")?.promise;

			// The blocking child ran inline and the other became a background job.
			expect(result.details?.results.map(row => row.id)).toEqual(["Reviewer"]);
			expect(result.isError).toBe(true);
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});
});
