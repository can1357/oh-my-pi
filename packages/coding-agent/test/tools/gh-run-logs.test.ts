import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GithubTool } from "@oh-my-pi/pi-coding-agent/tools/gh";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";

const RUN_URL = "https://github.com/owner/repo/actions/runs/47466514044";

function createSession(): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		settings: Settings.isolated({ "github.enabled": true }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
}

function jobsResponse(jobs: Array<{ id: number; name: string; status: string; conclusion?: string }>) {
	return {
		total_count: jobs.length,
		jobs: jobs.map(job => ({
			...job,
			completed_at: job.status === "completed" ? "2026-12-05T03:00:00Z" : null,
			html_url: `https://github.com/owner/repo/actions/runs/47466514044/job/${job.id}`,
		})),
	};
}

const twoJobs = jobsResponse([
	{ id: 11, name: "release / Plan", status: "completed", conclusion: "success" },
	{ id: 12, name: "release / Merge", status: "completed", conclusion: "success" },
]);

const escapedLog = "\u001b[32mline one\u001b[0m\r\nbase  abc123\r\nhead def456";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("run_logs", () => {
	it("returns a completed job's log for an in-progress run, with escapes stripped", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(twoJobs);
		const run = vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: escapedLog, stderr: "" });

		const tool = new GithubTool(createSession());
		const result = await tool.execute("run-logs", {
			op: "run_logs",
			repo: "owner/repo",
			run: RUN_URL,
			job: "release / Merge",
		});
		const text = textOf(result);

		expect(text).toContain("base  abc123");
		expect(text).toContain("head def456");
		expect(text).toContain("line one");
		expect(text).not.toContain("\u001b");
		expect(result.details).toMatchObject({ repo: "owner/repo", runId: 47466514044 });
		const args = run.mock.calls[0]?.[1] ?? [];
		expect(args).toContain("--allow-escape-sequences");
		expect(args.join(" ")).toContain("/actions/jobs/12/logs");
	});

	it("returns the same text once the run has finished", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(twoJobs).mockResolvedValueOnce(twoJobs);
		vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: escapedLog, stderr: "" });

		const tool = new GithubTool(createSession());
		// run_logs never reads the run's own status: the jobs read is identical
		// whether the run is in progress or finished, so the text is too.
		const first = await tool.execute("run-logs-in-progress", {
			op: "run_logs",
			repo: "owner/repo",
			run: RUN_URL,
			job: "release / Merge",
		});
		const second = await tool.execute("run-logs-finished", {
			op: "run_logs",
			repo: "owner/repo",
			run: RUN_URL,
			job: "release / Merge",
		});
		expect(textOf(second)).toBe(textOf(first));
	});

	it("selects a job by unique name prefix and keeps only the last N lines", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(twoJobs);
		vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: escapedLog, stderr: "" });

		const tool = new GithubTool(createSession());
		const result = await tool.execute("run-logs", {
			op: "run_logs",
			repo: "owner/repo",
			run: RUN_URL,
			job: "release / Me",
			tail: 1,
		});
		expect(textOf(result)).toBe("head def456");
	});

	it("selects a job by numeric id", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(twoJobs);
		const run = vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: "plan log", stderr: "" });

		const tool = new GithubTool(createSession());
		await tool.execute("run-logs", { op: "run_logs", repo: "owner/repo", run: RUN_URL, job: "11" });
		expect((run.mock.calls[0]?.[1] ?? []).join(" ")).toContain("/actions/jobs/11/logs");
	});

	it("fails an unknown job and names the jobs the run has", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(twoJobs);
		vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: "unused", stderr: "" });

		const tool = new GithubTool(createSession());
		await expect(
			tool.execute("run-logs", { op: "run_logs", repo: "owner/repo", run: RUN_URL, job: "release / Publish" }),
		).rejects.toThrow(/No job matches 'release \/ Publish'[\s\S]*release \/ Plan, release \/ Merge/);
	});

	it("fails an ambiguous prefix and names every match", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(
			jobsResponse([
				{ id: 21, name: "test (ubuntu)", status: "completed", conclusion: "success" },
				{ id: 22, name: "test (macos)", status: "completed", conclusion: "success" },
			]),
		);

		const tool = new GithubTool(createSession());
		await expect(
			tool.execute("run-logs", { op: "run_logs", repo: "owner/repo", run: RUN_URL, job: "test" }),
		).rejects.toThrow(/Job 'test' matches 2 jobs: test \(ubuntu\), test \(macos\)/);
	});

	it("retries without --allow-escape-sequences on an older gh and still strips escapes", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(twoJobs);
		const run = vi
			.spyOn(github, "run")
			.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "unknown flag: --allow-escape-sequences\n" })
			.mockResolvedValueOnce({ exitCode: 0, stdout: escapedLog, stderr: "" });

		const tool = new GithubTool(createSession());
		const result = await tool.execute("run-logs", {
			op: "run_logs",
			repo: "owner/repo",
			run: RUN_URL,
			job: "release / Merge",
		});
		expect(run).toHaveBeenCalledTimes(2);
		expect(textOf(result)).toContain("base  abc123");
		expect(textOf(result)).not.toContain("\u001b");
	});

	it("reports a queued job as having no log yet instead of failing", async () => {
		vi.spyOn(github, "json").mockResolvedValueOnce(
			jobsResponse([{ id: 31, name: "release / Merge", status: "queued" }]),
		);
		vi.spyOn(github, "run").mockResolvedValue({ exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" });

		const tool = new GithubTool(createSession());
		const result = await tool.execute("run-logs", {
			op: "run_logs",
			repo: "owner/repo",
			run: RUN_URL,
			job: "release / Merge",
		});
		expect(textOf(result)).toContain("No log output yet");
	});
});
