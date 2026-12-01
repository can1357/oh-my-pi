import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { formatSessionDumpText, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { EditTask } from "@oh-my-pi/typescript-edit-benchmark/tasks";
import { generateReport } from "./report";
import { type BenchmarkConfig, buildBenchmarkResult, type TaskRunResult, writeConversationDump } from "./runner";

const tempDirs: TempDir[] = [];
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

const task = (id: string): EditTask => ({
	id,
	name: id,
	prompt: `Fix ${id}`,
	files: [`${id}.ts`],
	inputDir: "/tmp/input",
	expectedDir: "/tmp/expected",
});

const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, total: input + output });

function run(
	runIndex: number,
	success: boolean,
	[input, output] = [12, 8],
	overrides: Partial<TaskRunResult> = {},
): TaskRunResult {
	return {
		runIndex,
		success,
		patchApplied: success,
		verificationPassed: success,
		tokens: tokens(input, output),
		duration: 100,
		toolCalls: {
			read: 1,
			edit: 1,
			write: 0,
			editSuccesses: success ? 1 : 0,
			editFailures: success ? 0 : 1,
			editWarnings: 0,
			editAutocorrects: 0,
			totalInputChars: 50,
		},
		editFailures: [],
		editWarnings: [],
		editAutocorrectCount: 0,
		...overrides,
	};
}

function build(tasks: EditTask[], runs: Record<string, TaskRunResult[]>, config: Partial<BenchmarkConfig> = {}) {
	return buildBenchmarkResult({
		tasks,
		config: { provider: "anthropic", model: "claude", runsPerTask: 2, timeout: 1000, taskConcurrency: 1, ...config },
		resultsByTask: new Map(Object.entries(runs)),
		startTime: "2026-04-28T00:00:00.000Z",
		endTime: "2026-04-28T00:00:01.000Z",
	});
}

describe("buildBenchmarkResult", () => {
	it("summarizes completed runs without requiring every scheduled run to finish", () => {
		const result = build([task("completed"), task("pending")], { completed: [run(0, true)] });
		expect(result.summary).toMatchObject({ totalTasks: 2, totalRuns: 1, successfulRuns: 1 });
		expect(result.tasks.find(t => t.id === "pending")?.runs).toEqual([]);
		expect(generateReport(build([task("pending")], {}))).toContain("| Total Runs | 0 |");
	});

	it("renders edit failure args as patch blocks and counts failure categories", () => {
		const input = "1aa..3cc=first\nsecond";
		const failed = run(0, false, undefined, {
			editFailures: [
				{
					toolCallId: "edit-1",
					args: { input },
					error: "Diff line 2: unrecognized op.",
					category: "range-continuation",
				},
			],
		});
		const result = build([task("range")], { range: [failed] }, { editVariant: "atom" });
		expect(result.summary.editFailureCategories["range-continuation"]).toBe(1);
		const report = generateReport(result);
		expect(report).toContain(`\`\`\`diff\n${input}\n\`\`\``);
		expect(report).not.toContain('"input":');
		expect(report).toContain("| range-continuation | 1 | 100.0% |");
		expect(report).toContain("- Category: range-continuation");
	});

	it("picks the successful run with the lowest tokens as the task best", () => {
		const result = build([task("best")], {
			best: [run(0, false, [5, 5]), run(1, true, [100, 50]), run(2, true, [500, 250])],
		});
		expect(result.tasks[0]).toMatchObject({ success: true, bestRunIndex: 1, tokens: { total: 150 } });
		expect(result.summary).toMatchObject({
			successfulTasks: 1,
			successfulRuns: 2,
			totalTokens: { total: 150 },
			taskSuccessRate: 1,
			flakyTasks: 1,
			consistentlyPassingTasks: 0,
		});
	});

	it("falls back to the cheapest non-ghost failure when no run succeeded", () => {
		const failed = build([task("none")], { none: [run(0, false, [200, 100]), run(1, false, [20, 10])] });
		expect(failed.tasks[0]).toMatchObject({ success: false, bestRunIndex: 1, tokens: { total: 30 } });
		expect(failed.summary).toMatchObject({ successfulTasks: 0, taskSuccessRate: 0 });

		const ghost = run(0, false, [0, 0]);
		ghost.toolCalls = { ...ghost.toolCalls, read: 0, edit: 0 };
		const withGhost = build([task("ghost")], { ghost: [ghost, run(1, false, [40, 20])] });
		expect(withGhost.tasks[0]).toMatchObject({ bestRunIndex: 1, tokens: { total: 60 } });
		expect(withGhost.summary.ghostRuns).toBe(1);
	});

	it("reports median, p1, and p99 token stats across best runs", () => {
		const tasks = [1, 2, 3, 4, 5].map(i => task(`t${i}`));
		const { summary } = build(
			tasks,
			Object.fromEntries(tasks.map((t, i) => [t.id, [run(0, true, [(i + 1) * 100, (i + 1) * 10])]])),
		);
		expect(summary.avgTokensPerTask.total).toBe(330);
		// Linear interpolation at ranks 2, 0.04, and 3.96 over the five samples.
		expect(summary.medianTokensPerTask).toEqual(tokens(300, 30));
		expect(summary.p1TokensPerTask).toEqual({ input: 104, output: 10, reasoning: 0, total: 114 });
		expect(summary.p99TokensPerTask).toEqual({ input: 496, output: 50, reasoning: 0, total: 546 });
	});

	it("separates token stats for successfully one-shot tasks vs overall", () => {
		const { summary } = build([task("t1"), task("t2"), task("t3")], {
			t1: [run(0, true, [80, 20])],
			t2: [run(0, false, [120, 30]), run(1, true, [40, 10])],
			t3: [run(0, false, [160, 40])],
		});
		// Overall sums best runs (100 + 50 + 200); one-shot counts only t1.
		expect(summary.totalTokens.total).toBe(350);
		expect(summary.avgTokensPerTask.total).toBe(117);
		expect(summary.successfulOneShotTasks).toBe(1);
		expect(summary.totalOneShotSuccessTokens.total).toBe(100);
		expect(summary.avgOneShotSuccessTokensPerTask.total).toBe(100);
	});
});

describe("writeConversationDump", () => {
	it("writes benchmark conversations as session dumps and copies artifacts", async () => {
		const sourceRoot = await TempDir.create("@typescript-edit-benchmark-source-");
		const dumpRoot = await TempDir.create("@typescript-edit-benchmark-dump-");
		tempDirs.push(sourceRoot, dumpRoot);
		const workDir = sourceRoot.join("worktree");
		const sessionDir = sourceRoot.join("sessions");
		await fs.mkdir(workDir, { recursive: true });
		await fs.mkdir(sessionDir, { recursive: true });

		const session = SessionManager.create(workDir, sessionDir);
		const userMessage: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Fix the failing benchmark." }],
			attribution: "user",
			timestamp: Date.now(),
		};
		session.appendMessage(userMessage);
		await session.ensureOnDisk();
		const artifactId = await session.saveArtifact("artifact contents");
		await session.flush();
		await session.close();
		const sourceSessionFile = session.getSessionFile()!;
		const artifactPath = (await session.getArtifactPath(artifactId!))!;

		const dumpPath = await writeConversationDump({
			dumpDir: dumpRoot.absolute(),
			taskId: "task/weird",
			runIndex: 0,
			snapshot: { messages: [userMessage], sourceSessionFile },
		});
		expect(dumpPath).toBe(path.join(dumpRoot.absolute(), "task_weird", "run-1.md"));
		expect((await Bun.file(dumpPath).text()).trim()).toBe(formatSessionDumpText({ messages: [userMessage] }).trim());
		const relativeArtifact = path.relative(sourceSessionFile.slice(0, -".jsonl".length), artifactPath);
		expect(await Bun.file(path.join(dumpPath.slice(0, -3), relativeArtifact)).text()).toBe("artifact contents");
	});
});
