import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { experimentDetail } from "../src/experiments";
import { ManagerServer, resolveArmLaunch } from "../src/server";
import { type LaunchRecord, RunStore } from "../src/store";

const cleanups: Array<() => unknown> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function makeJobsDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metaharness-test-"));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeStore(jobsDir = makeJobsDir()): RunStore {
	const store = new RunStore(jobsDir);
	cleanups.push(() => store.close());
	return store;
}

function writeFile(file: string, content: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

const jobResult = (running: number, finishedAt?: string) => ({
	n_total_trials: 3,
	stats: { n_running_trials: running, n_pending_trials: 0 },
	finished_at: finishedAt,
});

/** Harbor job with a passed (alpha), errored (beta), and running (gamma, no result.json) trial. */
function writeFixtureJob(jobsDir: string, jobName: string): string {
	const jobDir = path.join(jobsDir, jobName);
	writeFile(path.join(jobDir, "result.json"), jobResult(1));
	writeFile(path.join(jobDir, "config.json"), {
		dataset: "test-dataset@1.0",
		agents: [{ name: "omp", model_name: "anthropic/claude-opus-4-8" }],
	});
	writeFile(path.join(jobDir, "alpha__abc", "result.json"), {
		started_at: "2026-07-12T10:00:00",
		finished_at: "2026-07-12T10:05:00",
		verifier_result: { rewards: { reward: 1 } },
		agent_result: { cost_usd: 0.5, n_input_tokens: 100, n_output_tokens: 10, n_cache_tokens: 80 },
	});
	writeFile(path.join(jobDir, "beta__def", "result.json"), {
		started_at: "2026-07-12T10:00:00",
		finished_at: "2026-07-12T10:02:00",
		exception_info: { exception_type: "AgentTimeoutError" },
		agent_result: { cost_usd: 0.2 },
	});
	fs.mkdirSync(path.join(jobDir, "gamma__ghi", "agent"), { recursive: true });
	const transcript = [
		{
			role: "assistant",
			model: "claude-opus-4-8",
			content: [
				{ type: "text", text: "Reading the file first." },
				{ type: "toolCall", id: "t1", name: "read", arguments: { path: "x" } },
			],
		},
		{ role: "toolResult", toolName: "read", isError: false, content: [{ type: "text", text: "file contents" }] },
	].map(message => JSON.stringify({ type: "message_end", message }));
	writeFile(path.join(jobDir, "alpha__abc", "agent", "omp.txt"), transcript.join("\n"));
	return jobDir;
}

function launch(store: RunStore, jobName: string, extra: Partial<LaunchRecord> = {}, exitCode?: number): void {
	store.registerLaunch({
		benchmark: "harbor",
		jobName,
		dataset: "terminal-bench@2.0",
		agent: "omp",
		models: ["m/x"],
		pid: process.pid,
		...extra,
	});
	if (exitCode !== undefined) store.markExit(jobName, exitCode);
}

function serve(manager: ManagerServer) {
	const server = manager.start(0);
	cleanups.push(() => void manager.stop());
	const req = (route: string, method = "GET", body?: unknown) =>
		fetch(`http://localhost:${server.port}${route}`, {
			method,
			headers: body === undefined ? undefined : { "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const json = async <T>(route: string, method?: string): Promise<T> => (await (await req(route, method)).json()) as T;
	return { req, json };
}

describe("RunStore", () => {
	it("discovers historical job dirs and mirrors trial state", () => {
		const jobsDir = makeJobsDir();
		writeFixtureJob(jobsDir, "job-a");
		const store = makeStore(jobsDir);

		expect(store.discover()).toBe(1);
		const run = store.getRun("job-a");
		// No job-level finished_at + fresh dir + a running trial → still running.
		expect(run).toMatchObject({
			status: "running",
			dataset: "test-dataset@1.0",
			models: "anthropic/claude-opus-4-8",
			nTotal: 3,
			pass: 1,
			error: 1,
			running: 1,
		});
		expect(run?.costUsd).toBeCloseTo(0.7, 5);

		const traces = store.listTraces("job-a");
		expect(traces.map(t => [t.task, t.status, t.detail])).toEqual([
			["alpha", "pass", ""],
			["beta", "error", "AgentTimeoutError"],
			["gamma", "running", ""],
		]);
		expect(store.discover()).toBe(0);
	});

	it("marks discovered runs complete when harbor recorded a terminal state", () => {
		const jobsDir = makeJobsDir();
		const jobDir = writeFixtureJob(jobsDir, "job-done");
		writeFile(path.join(jobDir, "result.json"), jobResult(0, "2026-07-12T11:00:00"));
		fs.rmSync(path.join(jobDir, "gamma__ghi"), { recursive: true, force: true });
		const store = makeStore(jobsDir);
		store.discover();
		expect(store.getRun("job-done")?.status).toBe("complete");
		expect(store.getRun("job-done")?.finishedAt).not.toBeNull();
	});

	it("stores experiment goals and run roles/labels, and orders baselines first", () => {
		const jobsDir = makeJobsDir();
		writeFixtureJob(jobsDir, "exp-treat");
		writeFixtureJob(jobsDir, "exp-base");
		const store = makeStore(jobsDir);
		store.discover();
		store.setExperimentGoal("exp", "does the treatment beat the baseline?");
		expect(store.setRunMeta("exp-base", { role: "baseline", note: "plain model" })).toBe(true);
		expect(store.setRunMeta("exp-treat", { role: "variant", note: "prewalk flash", label: "flash@edit" })).toBe(true);
		expect(store.setRunMeta("exp-missing", { role: "variant" })).toBe(false);

		const detail = experimentDetail(store, "exp");
		expect(detail?.goal).toBe("does the treatment beat the baseline?");
		// ArmSummary.arm resolves to the display label when one is set.
		expect(detail?.arms.map(a => [a.arm, a.run.role, a.run.note, a.run.label])).toEqual([
			["base", "baseline", "plain model", ""],
			["flash@edit", "variant", "prewalk flash", "flash@edit"],
		]);

		// Partial updates keep the omitted fields.
		expect(store.setRunMeta("exp-treat", { note: "prewalk flash v2" })).toBe(true);
		expect(store.getRun("exp-treat")).toMatchObject({
			label: "flash@edit",
			role: "variant",
			note: "prewalk flash v2",
		});
	});

	it("releases a dead runner's pid without failing a possibly-live orphan", () => {
		const jobsDir = makeJobsDir();
		const jobDir = writeFixtureJob(jobsDir, "job-b");
		const store = makeStore(jobsDir);
		launch(store, "job-b", { dataset: "test-dataset@1.0", pid: 999999999 });
		expect(store.syncActive()).toHaveLength(1);
		// The runner is only a monitor: its death must not fail the run while
		// the job dir is fresh (an orphaned harbor may still be writing trials).
		expect(store.getRun("job-b")).toMatchObject({ pid: null, status: "running" });

		// Once harbor stamps the terminal marker, the same sweep completes it.
		writeFile(path.join(jobDir, "result.json"), jobResult(0, "2026-07-12T11:00:00"));
		store.syncActive();
		expect(store.getRun("job-b")).toMatchObject({
			status: "complete",
			finishedAt: Date.parse("2026-07-12T11:00:00"),
		});
	});
});

describe("ManagerServer API", () => {
	it("serves uniform runs, traces, and rejects invalid launches", async () => {
		const jobsDir = makeJobsDir();
		writeFixtureJob(jobsDir, "job-api");
		const { req, json } = serve(new ManagerServer(jobsDir));

		const runs = await json<Array<{ jobName: string }>>("/api/runs");
		expect(runs.map(r => r.jobName)).toContain("job-api");
		const detail = await json<{ run: { pass: number }; traces: unknown[] }>("/api/runs/job-api");
		expect(detail.run.pass).toBe(1);
		expect(detail.traces).toHaveLength(3);
		const trace = await json<{ entries: Array<{ kind: string; tools?: string[] }> }>(
			"/api/runs/job-api/traces/alpha__abc?tail=10",
		);
		expect(trace.entries.map(e => e.kind)).toEqual(["assistant", "toolResult"]);
		expect(trace.entries[0].tools).toEqual(["read"]);

		expect((await req("/api/runs/nope")).status).toBe(404);
		expect((await req("/api/runs", "POST", {})).status).toBe(400);
		expect((await json<{ cancelled: boolean }>("/api/runs/nope/cancel", "POST")).cancelled).toBe(false);
		expect((await req("/api/runs/nope", "DELETE")).status).toBe(404);
	});

	it("serves edit and SnapCompact metrics and native traces through one API", async () => {
		const jobsDir = makeJobsDir();
		const manager = new ManagerServer(jobsDir);
		launch(manager.store, "edit-arm", { benchmark: "edit" }, 0);
		launch(manager.store, "snapcompact-arm", { benchmark: "snapcompact" }, 0);
		writeFile(path.join(jobsDir, "edit-arm", "result.json"), {
			tasks: [
				{
					id: "rename",
					name: "Rename",
					runs: [{ runIndex: 0, success: true, duration: 10, tokens: { input: 8, output: 2, reasoning: 0 } }],
				},
			],
			summary: {
				totalRuns: 1,
				successfulRuns: 1,
				taskSuccessRate: 1,
				editSuccessRate: 1,
				totalTokens: { input: 8, output: 2 },
			},
		});
		writeFile(path.join(jobsDir, "edit-arm", "result.dump", "rename", "run-1.md"), "# conversation\n\nanswer");
		writeFile(
			path.join(jobsDir, "snapcompact-arm", "records.jsonl"),
			`${JSON.stringify({ cond: "text", chunk: 0, pos_rel: 0, q: "q", answer: "a", golds: ["gold"], em: 0, f1: 0.5 })}\n`,
		);
		writeFile(path.join(jobsDir, "snapcompact-arm", "summary.json"), {
			rows: [{ n: 1, f1: 0.5, em: 0, cost_usd: 0.1, tokens_in: 10, tokens_out: 2, cache_w: 0, cache_r: 0 }],
		});
		manager.store.syncAll();
		const { json } = serve(manager);

		type Detail = { run: { benchmark: string; metrics: Record<string, number> }; traces: Array<{ name: string }> };
		type Trace = { entries: Array<{ kind: string; text?: string }> };
		const traceOf = async (job: string) => {
			const detail = await json<Detail>(`/api/runs/${job}`);
			const trace = await json<Trace>(`/api/runs/${job}/traces/${encodeURIComponent(detail.traces[0].name)}`);
			return { run: detail.run, entries: trace.entries };
		};
		const edit = await traceOf("edit-arm");
		expect(edit.run).toMatchObject({ benchmark: "edit", metrics: { task_success_rate: 1, edit_success_rate: 1 } });
		expect(edit.entries).toEqual([{ kind: "conversation", text: "# conversation\n\nanswer" }]);
		const snap = await traceOf("snapcompact-arm");
		expect(snap.run).toMatchObject({ benchmark: "snapcompact", metrics: { f1: 0.5, exact_match: 0 } });
		expect(snap.entries.map(entry => entry.kind)).toEqual(["question", "answer", "reference"]);
	});

	it("guards resume: unknown, non-harbor, running, and config-less runs are rejected", async () => {
		const manager = new ManagerServer(makeJobsDir());
		launch(manager.store, "edit-x", { benchmark: "edit" }, 1);
		launch(manager.store, "job-live"); // pid is this test process, never marked exited
		launch(manager.store, "job-bare", {}, 1); // failed, job dir has no harbor config.json
		const { req } = serve(manager);
		for (const [name, error] of [
			["nope", /not found/],
			["edit-x", /only harbor/],
			["job-live", /already running/],
			["job-bare", /no harbor config.json/],
		] as const) {
			const res = await req(`/api/runs/${name}/resume`, "POST");
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: string }).error).toMatch(error);
		}
	});

	it("experiment CRUD: create is browsable, delete removes rows + job dirs, live arms are protected", async () => {
		const jobsDir = makeJobsDir();
		const manager = new ManagerServer(jobsDir);
		launch(manager.store, "crud-base", {}, 0);
		launch(manager.store, "crud-treat", {}, 0);
		launch(manager.store, "live-run");
		const { req, json } = serve(manager);
		const names = async (route: string) =>
			(await json<Array<{ jobName?: string; id?: string }>>(route)).map(r => r.jobName ?? r.id);

		// Create: registered id is browsable before any run exists; dashed / empty ids are rejected.
		expect((await req("/api/experiments", "POST", { id: "fresh", goal: "does X beat Y?" })).status).toBe(201);
		const list = await json<Array<{ id: string }>>("/api/experiments");
		expect(list.find(e => e.id === "fresh")).toMatchObject({ goal: "does X beat Y?", arms: 0 });
		expect(await json("/api/experiments/fresh")).toMatchObject({ goal: "does X beat Y?", arms: [] });
		for (const id of ["bad-id", ""]) expect((await req("/api/experiments", "POST", { id })).status).toBe(400);

		// Browse: list filters.
		expect((await names("/api/runs?experiment=crud")).sort()).toEqual(["crud-base", "crud-treat"]);
		expect(await names("/api/runs?status=running")).toEqual(["live-run"]);
		expect(await names("/api/experiments?q=fresh")).toEqual(["fresh"]);

		// Delete run: live runs are protected, finished runs vanish from DB and disk.
		expect((await req("/api/runs/live-run", "DELETE")).status).toBe(400);
		expect((await req("/api/runs/crud-treat", "DELETE")).status).toBe(200);
		expect(fs.existsSync(path.join(jobsDir, "crud-treat"))).toBe(false);
		expect(manager.store.getRun("crud-treat")).toBeNull();

		// Delete experiment: remaining arm rows + dirs + goal row all go; 404 after.
		expect((await json<{ deletedRuns: string[] }>("/api/experiments/crud", "DELETE")).deletedRuns).toEqual([
			"crud-base",
		]);
		expect(fs.existsSync(path.join(jobsDir, "crud-base"))).toBe(false);
		expect((await req("/api/experiments/crud")).status).toBe(404);
		expect((await req("/api/experiments/unknown", "DELETE")).status).toBe(404);

		// Delete experiment with a live arm: refused, nothing removed.
		expect((await req("/api/experiments/live", "DELETE")).status).toBe(400);
		expect(manager.store.getRun("live-run")).not.toBeNull();
	});
});

describe("resolveArmLaunch", () => {
	const swe = { dataset: "swe-bench/swe-bench-verified", models: ["anthropic/claude-opus-4-8"] };

	it("inherits dataset + exact task sample + scale from a sibling arm", () => {
		const store = makeStore();
		const include = ["astropy__astropy-1", "django__django-2", "sympy__sympy-3"];
		launch(store, "exp-base", {
			...swe,
			role: "baseline",
			config: { include, tasks: 3, concurrency: 4, timeoutMultiplier: 2 },
		});
		const arm = resolveArmLaunch(store, "exp", {
			arm: "n8",
			model: "google/gemini-3.5-flash",
			role: "variant",
			note: "prewalk@flash",
			prewalk: { into: "google/gemini-3.5-flash" },
		});
		expect(arm).toMatchObject({
			jobName: "exp-n8",
			dataset: "swe-bench/swe-bench-verified",
			include,
			tasks: 3,
			concurrency: 4,
			timeoutMultiplier: 2,
			model: "google/gemini-3.5-flash",
			role: "variant",
			prewalk: { into: "google/gemini-3.5-flash" },
		});
	});

	it("prefers the sibling with a recorded include list over newer include-less siblings", () => {
		const store = makeStore();
		const include = ["swe-bench/astropy__astropy-1", "swe-bench/django__django-2"];
		launch(store, "exp-base", { ...swe, config: { include } });
		launch(store, "exp-noinc", { ...swe, config: {} }); // e.g. discovered from disk
		const arm = resolveArmLaunch(store, "exp", { arm: "next", model: "anthropic/claude-opus-4-8" });
		expect(arm.include).toEqual(include);
		expect(arm.tasks).toBe(2);
	});

	it("rejects a duplicate arm and an unknown experiment", () => {
		const store = makeStore();
		launch(store, "exp-base", { config: { include: ["t1"] } });
		expect(() => resolveArmLaunch(store, "exp", { arm: "base", model: "m/y" })).toThrow(/already exists/);
		expect(() => resolveArmLaunch(store, "ghost", { arm: "x", model: "m/y" })).toThrow(/no runs to inherit/);
	});
});
