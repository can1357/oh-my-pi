/**
 * `buildJobResult` rendering for a settled wait. Valid structured results must not inline a truncated JSON block
 * (async-result.md points to `agent://<id>` instead), and any result carrying data must advertise the `agent://<id>`
 * handle (PR #10625 review).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildJobResult } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { type AsyncJob, AsyncJobManager, type AsyncJobRunResult } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { StructuredSubagentOutput } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const SELF_ID = "Main";
let manager: AsyncJobManager;
const pendingRuns: PromiseWithResolvers<AsyncJobRunResult>[] = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	manager = new AsyncJobManager({ onJobComplete: () => {} });
});

afterEach(() => {
	for (const pending of pendingRuns.splice(0)) pending.resolve({ text: "done" });
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

/** The wait text for `jobs` (ids or jobs); the session is partial: snapshot rendering only touches these fields. */
function render(jobs: Array<string | AsyncJob>): string {
	const session = {
		cwd: process.cwd(),
		settings: { get: (key: string) => (key === "launch.enabled" ? false : undefined) },
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => SELF_ID,
	} as unknown as ToolSession;
	const resolved = jobs.map(job => (typeof job === "string" ? manager.getJob(job)! : job));
	const result = buildJobResult(session, manager, "wait", resolved, []);
	return result.content[0]?.type === "text" ? result.content[0].text : "";
}

/** Register and settle a job with the given text + structured payload; its agent id is its label. */
async function settled(label: string, structured: StructuredSubagentOutput, text = "<task-result>done</task-result>") {
	const jobId = manager.register("task", label, async () => ({ text, structured }), {
		ownerId: SELF_ID,
		agentId: label,
	});
	await manager.getJob(jobId)!.promise;
	return jobId;
}

const valid = (data: Record<string, unknown>): StructuredSubagentOutput => ({
	source: "agent",
	mode: "permissive",
	status: "valid",
	data,
});

/** Settle agent Quick's first turn, then run its second (job id `Quick-2`, the first job retained). */
async function secondQuickTurn(run: () => Promise<AsyncJobRunResult>): Promise<string> {
	const options = { ownerId: SELF_ID, id: "Quick", agentId: "Quick" };
	await manager.getJob(manager.register("task", "Quick", async () => ({ text: "DONE1" }), options))!.promise;
	const jobId = manager.register("task", "Quick", run, options);
	expect(jobId).toBe("Quick-2");
	await manager.getJob(jobId)!.promise.catch(() => undefined);
	return jobId;
}

describe("wait structured output rendering", () => {
	test("a schema-valid result advertises the agent:// pointer instead of inlining JSON", async () => {
		const text = render([await settled("ValidJob", valid({ ok: true, count: 7 }))]);
		expect(text).toContain("Structured output: schema valid");
		expect(text).toContain("full payload at agent://ValidJob");
		expect(text).toContain("fields via agent://ValidJob/<field>");
		expect(text).not.toContain("```json");
	});

	test("a schema-invalid result keeps the truncated JSON preview alongside the pointer", async () => {
		const text = render([
			await settled("InvalidJob", {
				source: "agent",
				mode: "permissive",
				status: "invalid",
				data: { wrong: "shape" },
				error: "missing field",
			}),
		]);
		expect(text).toContain("Structured output: schema invalid: missing field");
		expect(text).toContain("full payload at agent://InvalidJob");
		expect(text).toContain("```json");
		expect(text).toContain('"wrong": "shape"');
	});

	test("a run that failed before yielding reports the provider error, not a schema verdict", async () => {
		// Production 2026-09-21: the delivery read `schema invalid: Anthropic stream envelope error` with the
		// half-streamed prose as a JSON preview, though no payload existed to judge.
		const error = "Anthropic stream envelope error: stream ended before message_stop";
		const text = render([
			await settled(
				"DeadStream",
				{ source: "agent", mode: "permissive", status: "unavailable", error },
				'<task-result status="failed (exit 1)">partial</task-result>',
			),
		]);
		expect(text).toContain(`Structured output: unavailable: ${error}`);
		for (const absent of ["schema invalid", "schema unavailable", "full payload at", "```json"]) {
			expect(text).not.toContain(absent);
		}
	});

	test("advertises the disambiguated agentId, not the collision-suffixed job id", async () => {
		// A task job can reuse a vibe turn's job id, forcing a suffixed job id while artifacts stay under the agent id.
		manager.register("task", "collider", async () => Promise.withResolvers<AsyncJobRunResult>().promise, {
			ownerId: SELF_ID,
			id: "Foo",
		});
		const jobId = await settled("Foo", valid({ ok: true }));
		expect(jobId).not.toBe("Foo");
		expect(render([jobId])).toContain("full payload at agent://Foo,");
	});

	test("a woken agent's suffixed turn job names the agent's agent:// and history:// handles", async () => {
		// `agent://Quick-2` and `history://Quick-2` do not resolve.
		const text = render([await secondQuickTurn(async () => ({ text: "DONE2" }))]);
		expect(text).toContain("### Quick-2 [task]");
		expect(text).toContain("Agent: agent://Quick, history://Quick");
		expect(text).not.toContain("agent://Quick-2");
	});

	test("a failed, cancelled, or unpublished turn names only the agent's history:// handle", async () => {
		// A failed follow-up turn and a completed one that published nothing leave `Quick.md` holding the previous
		// turn's output; a cancelled /tan clone is unregistered with none. Only the transcript is this turn's record.
		const failedId = await secondQuickTurn(async () => {
			throw new Error("provider error");
		});
		const cancelledId = manager.register(
			"task",
			"/tan work",
			({ signal }) => {
				const { promise, reject } = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				return promise;
			},
			{ ownerId: SELF_ID, agentId: "Tan-1" },
		);
		expect(manager.cancel(cancelledId)).toBe(true);
		await manager.getJob(cancelledId)!.promise;
		const jobs = [manager.getJob(failedId)!, manager.getJob(cancelledId)!];
		expect(jobs.map(job => job.status)).toEqual(["failed", "cancelled"]);
		const text = render(jobs);
		expect(text).toContain("Agent: history://Quick");
		expect(text).toContain("Agent: history://Tan-1");
		expect(text).not.toContain("agent://Quick");
		expect(text).not.toContain("agent://Tan-1");

		AgentRegistry.resetGlobalForTests();
		manager = new AsyncJobManager({ onJobComplete: () => {} });
		const quiet = await secondQuickTurn(async () => ({ text: "chatted, no yield", agentOutputPublished: false }));
		expect(manager.getJob(quiet)!.status).toBe("completed");
		expect(render([quiet])).toContain("Agent: history://Quick");
		expect(render([quiet])).not.toContain("agent://Quick");
	});

	test("distinguishes jobs watched by wait from un-watched snapshot recoveries", async () => {
		const watchedJobId = manager.register(
			"task",
			"WatchedJob",
			async () => ({ text: "<task-result>watched</task-result>", structured: valid({ ok: true }) }),
			{ ownerId: SELF_ID, agentId: "WatchedJob" },
		);
		manager.watchJobs([watchedJobId]);
		await manager.getJob(watchedJobId)!.promise;
		expect(render([watchedJobId])).toContain("Delivery: delivered directly to wait.");
		manager.unwatchJobs([watchedJobId]);

		expect(render([await settled("UnwatchedJob", valid({ ok: true }))])).toContain(
			"Delivery: not auto-delivered; recovered by this snapshot.",
		);
	});
});

describe("running task progress in wait and jobs rows", () => {
	/** Register a job that stays running after reporting `progress` (records default to the job's own id). */
	async function running(
		type: "task" | "bash",
		label: string,
		progress?: Array<Record<string, unknown>>,
		options: { id?: string; agentId?: string; outcome?: PromiseWithResolvers<AsyncJobRunResult> } = {},
	): Promise<string> {
		const { outcome: pending = Promise.withResolvers<AsyncJobRunResult>(), ...jobOptions } = options;
		pendingRuns.push(pending);
		const reported = Promise.withResolvers<void>();
		const jobId = manager.register(
			type,
			label,
			async ({ jobId, reportProgress }) => {
				if (progress) {
					await reportProgress("running", { progress: progress.map(record => ({ id: jobId, ...record })) });
				}
				reported.resolve();
				return pending.promise;
			},
			{ ownerId: SELF_ID, ...jobOptions },
		);
		await reported.promise;
		return jobId;
	}

	const rowOf = (jobId: string) =>
		render([jobId])
			.split("\n")
			.find(line => line.startsWith(`- \`${jobId}\``));

	test("a running task job's row carries duration, requests, cost, context and stage", async () => {
		const jobId = await running("task", "AcpSurface", [
			{
				requests: 90,
				cost: 18.4,
				contextTokens: 160_000,
				contextWindow: 1_000_000,
				stage: "implementing   acp\nsurface",
			},
		]);
		expect(rowOf(jobId)).toMatch(
			new RegExp(
				`^- \`${jobId}\` \\[task\\] — AcpSurface — \\S+ · 90 req · \\$18\\.40 · ctx 160K/1M · stage: implementing acp surface$`,
			),
		);
	});

	test("a running task row whose job id is not its agent's names the agent's agent:// handle before its progress", async () => {
		// A workpool batch job (`LintPool-1-b1`) runs on subagent `LintPool-1`; `agent://LintPool-1-b1` reaches no agent.
		const jobId = await running("task", "LintPool-1-b1", [{ id: "LintPool-1", requests: 3 }], {
			id: "LintPool-1-b1",
			agentId: "LintPool-1",
		});
		expect(jobId).toBe("LintPool-1-b1");
		expect(rowOf(jobId)).toMatch(/^- `LintPool-1-b1` \[task\] — LintPool-1-b1 — agent:\/\/LintPool-1 — \S+ · 3 req$/);
	});

	test("a task row without progress is exactly the id, type and label; a bash row adds its liveness", async () => {
		const bashId = await running("bash", "bun test");
		const taskId = await running("task", "Quiet");
		const rows = render([bashId, taskId])
			.split("\n")
			.filter(line => line.startsWith("- `"));
		expect(rows).toEqual([
			expect.stringMatching(
				new RegExp(
					`^- \`${RegExp.escape(bashId)}\` \\[bash\\] — bun test — up \\S+; no deadline; no output since launch$`,
				),
			),
			`- \`${taskId}\` [task] — Quiet`,
		]);
	});

	test("a batch job whose job id collided shows its own agent's progress, not the batch's first record", async () => {
		// A running job already holds `Beta`, so the batch's Beta job registers as `Beta-2` with agent id `Beta`.
		await running("task", "holder", undefined, { id: "Beta" });
		const jobId = await running(
			"task",
			"Beta",
			[
				{ id: "Alpha", requests: 7, stage: "alpha stage" },
				{ id: "Beta", requests: 42, stage: "beta stage" },
			],
			{ id: "Beta", agentId: "Beta" },
		);
		expect(jobId).toBe("Beta-2");
		expect(rowOf(jobId)).toMatch(/ — \S+ · 42 req · stage: beta stage$/);
	});

	test("a cost below one cent reads <$0.01, not $0.00", async () => {
		const jobId = await running("task", "Cheap", [{ requests: 2, cost: 0.0031 }]);
		expect(rowOf(jobId)).toMatch(/ — \S+ · 2 req · <\$0\.01$/);
	});

	test("a task waiting on an automatic retry reports the countdown without the provider error", async () => {
		const jobId = await running("task", "Limited", [
			{
				requests: 7,
				retryState: {
					attempt: 7,
					maxAttempts: 10,
					delayMs: 3_600_000,
					startedAtMs: Date.now(),
					errorMessage: "Codex error event: \x1b[31mThe usage limit\x1b[0m\nhas been reached",
				},
			},
		]);
		expect(rowOf(jobId)).toMatch(/ — \S+ · retrying 7\/10 in (59m\S*|1h\S*) · 7 req$/);
	});

	for (const recovered of [true, false]) {
		test(`a due retry reports ${recovered ? "only its successful result" : "the refusal only after failing"}`, async () => {
			const error = "Refusal (reasoning_extraction): Blocked";
			const outcome = Promise.withResolvers<AsyncJobRunResult>();
			const jobId = await running(
				"task",
				"OverlayEngine",
				[{ retryState: { attempt: 1, maxAttempts: 1, delayMs: 0, startedAtMs: Date.now(), errorMessage: error } }],
				{ outcome },
			);
			expect(rowOf(jobId)).toMatch(/ — \S+ · retry 1\/1 due$/);
			expect(render([jobId])).not.toContain(error);

			if (recovered) outcome.resolve({ text: "Implemented the overlay engine" });
			else outcome.reject(new Error(error));
			await manager.getJob(jobId)!.promise;
			const result = render([jobId]);
			expect(result).not.toContain("retry 1/1 due");
			if (recovered) {
				expect(result).toContain("Implemented the overlay engine");
				expect(result).not.toContain(error);
			} else {
				expect(result).toContain(`Error: ${error}`);
			}
		});
	}
});
