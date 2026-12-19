import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { AsyncJobManager } from "../../src/async";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import {
	type JudgmentBatchItem,
	type JudgmentBatchStatus,
	parseJudgmentBatchRetries,
	releaseJudgmentBatches,
	runEvalJudgmentBatch,
} from "../../src/eval/judgment-batch-bridge";
import {
	isJudgmentBatchProgress,
	JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL,
	type JudgmentBatchProgress,
} from "../../src/eval/judgment-batch-events";
import type { PythonResult } from "../../src/eval/py/executor";
import type { ToolSession } from "../../src/tools";
import { EventBus } from "../../src/utils/event-bus";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	assistant,
	captureCompletions,
	expectUpscaledImage,
	IMAGE_ONE,
	IMAGE_TWO,
	makeModel,
	trapImageSources,
	userPrompt,
	withSaturatedEvalSlots,
} from "../helpers/tcodingagen23";

const SMOL = makeModel("p", "smol");
const QUESTIONS = { tests: { type: "bool", instructions: "Does the request mention tests?" } };
const YES = { tests: { type: "bool", bool: 1 } } as const;
const NO = { tests: { type: "bool", bool: 0 } } as const;
/** Billed amount per mocked judgment attempt; batches sum it into `status().cost`. */
const REPLY_COST = 0.001;
/** Batches a session may hold at once; the documented limit in `help://eval/judge`. */
const SESSION_BATCH_CAP = 32;

const managers = new Set<AsyncJobManager>();

function makeSession(
	opts: { agentId?: string; sessionId?: string; jobs?: boolean; vision?: boolean; cwd?: string } = {},
) {
	const settings = Settings.isolated({
		"task.isolation.enabled": false,
		modelRoles: { judge: "p/smol" },
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("p", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/judgment-batch-models.yml");
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([
		opts.vision ? makeModel("p", "smol", { input: ["text", "image"] }) : SMOL,
	]);
	const manager =
		opts.jobs === false ? undefined : new AsyncJobManager({ retentionMs: 60_000, onJobComplete: () => {} });
	if (manager) managers.add(manager);
	const session = {
		cwd: opts.cwd ?? process.cwd(),
		settings,
		modelRegistry,
		getSessionId: () => opts.sessionId ?? "sess-1",
		getAgentId: () => opts.agentId ?? "Main",
		asyncJobManager: manager,
	} as unknown as ToolSession;
	return { session, manager };
}

/** Route each completion by the state text embedded in the prompt; gated states block until released. */
function mockJudge(answers: Record<string, string | Promise<string>>): void {
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
		const { prompt } = userPrompt(context);
		let text = "tests: no";
		for (const state in answers) {
			if (prompt.includes(state)) {
				text = await answers[state];
				break;
			}
		}
		const message = assistant({ text, cost: REPLY_COST });
		return message;
	});
}

async function createItems(session: ToolSession, items: unknown[], extra: Record<string, unknown> = {}) {
	return (await runEvalJudgmentBatch(
		{ op: "create", items, questions: QUESTIONS, ...extra },
		{ session },
	)) as JudgmentBatchStatus;
}

function create(session: ToolSession, states: unknown[], extra: Record<string, unknown> = {}) {
	return createItems(
		session,
		states.map((state, key) => ({ key, state })),
		extra,
	);
}

async function drain(session: ToolSession, id: string, timeoutMs?: number): Promise<JudgmentBatchItem[]> {
	const result = (await runEvalJudgmentBatch({ op: "drain", id, timeoutMs }, { session })) as {
		items: JudgmentBatchItem[];
	};
	return result.items;
}

async function status(session: ToolSession, id: string): Promise<JudgmentBatchStatus> {
	return (await runEvalJudgmentBatch({ op: "status", id }, { session })) as JudgmentBatchStatus;
}

afterEach(async () => {
	releaseJudgmentBatches("Main");
	releaseJudgmentBatches("Other");
	for (const manager of managers) await manager.dispose();
	managers.clear();
	vi.restoreAllMocks();
});

afterAll(async () => {
	await disposeAllVmContexts();
});

describe("judge_batch bridge", () => {
	it("publishes live progress between cells without a job manager or drain calls", async () => {
		const gate = Promise.withResolvers<string>();
		mockJudge({ "state-fast": "tests: yes", "state-gated": gate.promise });
		const { session } = makeSession({ jobs: false });
		session.eventBus = new EventBus();
		const events: JudgmentBatchProgress[] = [];
		const intermediate = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		session.eventBus.on(JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL, event => {
			if (!isJudgmentBatchProgress(event)) return;
			events.push(event);
			if (event.running && event.done === 1) intermediate.resolve();
			if (!event.running) finished.resolve();
		});
		try {
			await create(session, ["state-fast", "state-gated"], { intent: "Classifying: Test idiomacy" });
			await intermediate.promise;
			expect(events[0]).toMatchObject({
				intent: "Classifying: Test idiomacy",
				done: 0,
				total: 2,
				cost: 0,
				running: true,
			});
			expect(events.at(-1)).toMatchObject({ done: 1, total: 2, running: true });
		} finally {
			gate.resolve("tests: no");
		}
		await finished.promise;
		expect(events.at(-1)).toMatchObject({ done: 2, total: 2, failed: 0, running: false });
		expect(events.at(-1)?.cost).toBeCloseTo(2 * REPLY_COST, 6);
	});

	it.each([
		{ args: { op: "create", items: [] }, error: "items must not be empty" },
		{
			args: {
				op: "create",
				items: [
					{ key: "a", state: "x" },
					{ key: "a", state: "y" },
				],
			},
			error: 'duplicate item key "a"',
		},
		{ args: { op: "create", items: [{ key: "a", state: "" }] }, error: "state must not be empty" },
		{
			args: { op: "create", items: [{ key: "a", state: "x" }], concurrency: -1 },
			error: "concurrency must be a non-negative integer",
		},
		{ args: { op: "drain", id: "jdgb-missing" }, error: 'unknown judge_batch "jdgb-missing"' },
		{
			args: { op: "create", items: [{ key: "a", state: "x" }], images: { unknown: [IMAGE_ONE] } },
			error: "images must be provided on each item",
		},
		{
			args: { op: "create", items: Array.from({ length: 10_001 }, (_, key) => ({ key, state: "x" })) },
			error: "items must not exceed 10000",
		},
		{
			args: {
				op: "create",
				items: [
					{ key: 1, state: "x" },
					{ key: "1", state: "y" },
				],
			},
			error: 'item keys 1 and "1" collide',
		},
		{
			args: {
				op: "create",
				items: [
					{ key: "1", state: "x" },
					{ key: 1, state: "y" },
				],
			},
			error: 'item keys "1" and 1 collide',
		},
		{
			args: { op: "create", items: [{ key: "a", state: "x" }], retries: 6 },
			error: "retries must be an integer between 0 and 5",
		},
	])("validates before starting: $error", async ({ args, error }) => {
		const spy = vi.spyOn(ai, "completeSimple");
		await expect(
			runEvalJudgmentBatch({ questions: QUESTIONS, ...args }, { session: makeSession().session }),
		).rejects.toThrow(error);
		expect(spy).not.toHaveBeenCalled();
	});

	it("routes per-item images and keeps malformed images as per-item failures", async () => {
		using tempDir = TempDir.createSync("omp-eval-judge-batch-bad-image-");
		const brokenPath = tempDir.join("broken.png");
		await Bun.write(brokenPath, "not an image");
		const { prompts, spy } = captureCompletions("tests: yes");
		const { session } = makeSession({ vision: true, jobs: false });
		const created = await createItems(
			session,
			[
				{ key: 0, state: "state-zero", images: [IMAGE_ONE] },
				{ key: 1, state: "state-one", images: [IMAGE_TWO] },
				{ key: "broken", state: "state-broken", images: [brokenPath] },
			],
			{ concurrency: 3, retries: 0 },
		);

		const items = await drain(session, created.id, 5_000);
		expect(items.find(item => item.key === 0)?.answers).toEqual(YES);
		expect(items.find(item => item.key === 1)?.answers).toEqual(YES);
		expect(items.find(item => item.key === "broken")?.error).toContain("invalid judgment image source");
		expect(spy).toHaveBeenCalledTimes(2);
		await expectUpscaledImage(prompts.find(item => item.prompt.includes("state-zero"))?.images, IMAGE_ONE);
		await expectUpscaledImage(prompts.find(item => item.prompt.includes("state-one"))?.images, IMAGE_TWO);
	});

	it("waits for shared admission before loading images and releases after loader failure", async () => {
		const { session } = makeSession({ jobs: false });
		await withSaturatedEvalSlots(async releaseOne => {
			let loaderStarted = false;
			const created = await createItems(
				session,
				[{ key: "broken", state: "state-broken", images: trapImageSources(() => (loaderStarted = true)) }],
				{ concurrency: 1, retries: 0 },
			);
			expect(await status(session, created.id)).toMatchObject({ done: 0, running: true });
			expect(await drain(session, created.id, 0)).toEqual([]);
			expect(loaderStarted).toBe(false);

			releaseOne();
			const [item] = await drain(session, created.id, 5_000);
			expect(loaderStarted).toBe(true);
			expect(item?.error).toContain("images[0] path must not be empty");
		});
	});

	it("cancels a batch item waiting for shared admission before image loading", async () => {
		const { session } = makeSession({ jobs: false });
		await withSaturatedEvalSlots(async releaseOne => {
			let loaderStarted = false;
			const created = await createItems(
				session,
				[{ key: "cancelled", state: "state-cancelled", images: trapImageSources(() => (loaderStarted = true)) }],
				{ concurrency: 1, retries: 0 },
			);
			expect(await runEvalJudgmentBatch({ op: "cancel", id: created.id }, { session })).toEqual({ cancelled: true });
			expect(await drain(session, created.id, 5_000)).toEqual([{ key: "cancelled", error: "cancelled" }]);
			expect(loaderStarted).toBe(false);
			releaseOne();
		});
	});

	it("drains settled items through a cursor, records failures per item, and settles the job", async () => {
		const gate = Promise.withResolvers<string>();
		mockJudge({ "state-a": "tests: yes", "state-b": "I cannot decide.", "state-c": gate.promise });
		const { session, manager } = makeSession();
		const created = await create(session, ["state-a", "state-b", "state-c"], { retries: 0 });
		expect(created).toMatchObject({ total: 3, running: true });

		// Near-simultaneous settles coalesce into one drain instead of one round-trip each.
		const first = await drain(session, created.id, 5_000);
		expect(first.map(item => item.key).sort()).toEqual([0, 1]);
		expect(first.find(item => item.key === 0)).toEqual({ key: 0, answers: YES, model: "p/smol" });
		expect(first.find(item => item.key === 1)?.error).toContain('judgment "tests"');
		// Nothing new and the run is still going: a zero timeout returns immediately with nothing.
		expect(await drain(session, created.id, 0)).toEqual([]);

		const pending = drain(session, created.id, 5_000);
		gate.resolve("tests: no");
		expect(await pending).toEqual([{ key: 2, answers: NO, model: "p/smol" }]);
		expect(await drain(session, created.id, 0)).toEqual([]);

		const final = await status(session, created.id);
		expect(final).toMatchObject({ done: 3, failed: 1, running: false, model: "p/smol" });
		expect(final.error).toBeUndefined();
		expect(await runEvalJudgmentBatch({ op: "results", id: created.id }, { session })).toEqual({
			results: { "0": YES, "2": NO },
		});
		const failed = (await runEvalJudgmentBatch({ op: "failed", id: created.id }, { session })) as {
			failed: Record<string, string>;
		};
		expect(Object.keys(failed.failed)).toEqual(["1"]);

		const job = manager?.getJob(created.id);
		expect(job?.status).toBe("completed");
		// Five attempts: a, three parse retries on b, c — cost counts every attempt, not settled items.
		expect(job?.resultText).toMatch(/^judged 3\/3 · 1 failed · \$0\.0050 · p\/smol · [\d.]+s$/);
	});

	it("retries an image-backed item once and preserves its prepared image for the answer", async () => {
		const imageAttempts: unknown[][] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			imageAttempts.push(userPrompt(context).images);
			return assistant({ text: imageAttempts.length <= 3 ? "I cannot decide." : "tests: yes" });
		});
		const { session } = makeSession({ vision: true });
		const created = await createItems(session, [{ key: "retry", state: "state-a", images: [IMAGE_ONE] }]);

		const [item] = await drain(session, created.id, 5_000);
		expect(item?.answers).toEqual(YES);
		// Three off-format turns exhaust the first judgment; the retry answers on its first turn.
		expect(imageAttempts).toHaveLength(4);
		for (const images of imageAttempts) await expectUpscaledImage(images, IMAGE_ONE);
	});

	it("raises from drain only after the cursor is exhausted when min_ok is unmet", async () => {
		mockJudge({ "state-a": "I cannot decide." });
		const { session, manager } = makeSession();
		const created = await create(session, ["state-a"], { retries: 0, minOk: 1 });
		const items = await drain(session, created.id, 5_000);
		expect(items).toHaveLength(1);
		expect(items[0]?.error).toContain('judgment "tests"');
		await expect(drain(session, created.id, 0)).rejects.toThrow("only 0/1 item(s) judged (min_ok=1)");
		expect(manager?.getJob(created.id)?.status).toBe("failed");
	});

	it("cancels in-flight and unstarted items and cancels the job", async () => {
		const gate = Promise.withResolvers<string>();
		mockJudge({ "state-a": gate.promise, "state-b": gate.promise });
		const { session, manager } = makeSession();
		const created = await create(session, ["state-a", "state-b"], { concurrency: 1 });
		const cancel = () => runEvalJudgmentBatch({ op: "cancel", id: created.id }, { session });
		expect(await drain(session, created.id, 0)).toEqual([]);

		expect(await cancel()).toEqual({ cancelled: true });
		gate.resolve("tests: yes");
		expect((await drain(session, created.id, 5_000)).map(item => item.error)).toEqual(["cancelled", "cancelled"]);
		expect((await status(session, created.id)).running).toBe(false);
		expect(await cancel()).toEqual({ cancelled: false });
		expect(manager?.getJob(created.id)?.status).toBe("cancelled");
	});

	it("scopes attach and release to the owning agent", async () => {
		mockJudge({ "state-a": "tests: yes" });
		const { session } = makeSession();
		const created = await create(session, ["state-a"]);
		const attach = (owner: ToolSession) => runEvalJudgmentBatch({ op: "attach", id: created.id }, { session: owner });
		const unknown = `unknown judge_batch "${created.id}"`;

		expect(await attach(session)).toMatchObject({ id: created.id, total: 1 });
		await expect(attach(makeSession({ agentId: "Other" }).session)).rejects.toThrow(unknown);
		releaseJudgmentBatches("Main");
		await expect(attach(session)).rejects.toThrow(unknown);
	});

	it("isolates batches by session scope and releases one scope at a time", async () => {
		mockJudge({ "state-a": "tests: yes" });
		const { session: first } = makeSession({ sessionId: "sess-a" });
		const { session: second } = makeSession({ sessionId: "sess-b" });
		const created = await create(first, ["state-a"]);
		const unknown = `unknown judge_batch "${created.id}"`;

		await expect(status(second, created.id)).rejects.toThrow(unknown);
		releaseJudgmentBatches("Main", "sess-b");
		expect(await status(first, created.id)).toMatchObject({ id: created.id, total: 1 });
		releaseJudgmentBatches("Main", "sess-a");
		await expect(status(first, created.id)).rejects.toThrow(unknown);
	});

	it.each([0, 1, 5])("accepts retries of %i", count => {
		expect(parseJudgmentBatchRetries(count)).toBe(count);
	});

	it.each([-1, 6, 1.5, "2", null, Number.NaN])("rejects retries of %p", value => {
		expect(() => parseJudgmentBatchRetries(value)).toThrow("retries must be an integer between 0 and 5");
	});

	it("defaults omitted retries to one retry", () => {
		expect(parseJudgmentBatchRetries(undefined)).toBe(1);
	});

	it("frees a slot at the session cap by evicting a finished batch that was read in full", async () => {
		mockJudge({});
		const { session } = makeSession({ jobs: false });
		const ids: string[] = [];
		for (let index = 0; index < SESSION_BATCH_CAP; index++) {
			const created = await create(session, ["state-a"], { retries: 0 });
			ids.push(created.id);
			// The first drain reads the item; the second waits out the run and marks the batch read.
			await drain(session, created.id, 5_000);
			await drain(session, created.id, 5_000);
		}
		const extra = await create(session, ["state-a"], { retries: 0 });

		await expect(status(session, ids[0])).rejects.toThrow(`unknown judge_batch "${ids[0]}"`);
		expect(await status(session, ids[1])).toMatchObject({ id: ids[1] });
		expect(await status(session, extra.id)).toMatchObject({ id: extra.id });
	});

	it("keeps a finished mixed batch at the session cap until both results() and failed() were read", async () => {
		const gate = Promise.withResolvers<string>();
		mockJudge({ "state-gated": gate.promise, "state-a": "tests: yes", "state-b": "I cannot decide." });
		const { session, manager } = makeSession();
		const read = (op: "results" | "failed", id: string) => runEvalJudgmentBatch({ op, id }, { session });
		try {
			const mixed = await create(session, ["state-a", "state-b"], { retries: 0 });
			// Settle the batch without reading it: awaiting the job never marks a batch read.
			await Promise.allSettled([manager?.getJob(mixed.id)?.promise]);
			expect(await status(session, mixed.id)).toMatchObject({ done: 2, failed: 1, running: false });
			for (let index = 1; index < SESSION_BATCH_CAP; index++) {
				await create(session, ["state-gated"], { retries: 0 });
			}
			const full = `Too many judge_batch runs in session (limit ${SESSION_BATCH_CAP})`;

			await expect(create(session, ["state-a"], { retries: 0 })).rejects.toThrow(full);
			await read("results", mixed.id);
			// Successes were read, but the failure was not: the batch is still unread and must survive.
			await expect(create(session, ["state-a"], { retries: 0 })).rejects.toThrow(full);
			expect(await status(session, mixed.id)).toMatchObject({ id: mixed.id });

			await read("failed", mixed.id);
			await create(session, ["state-gated"], { retries: 0 });
			await expect(status(session, mixed.id)).rejects.toThrow(`unknown judge_batch "${mixed.id}"`);
		} finally {
			gate.resolve("tests: no");
		}
	});

	it("returns a caller key of __proto__ as an own property of results() and failed()", async () => {
		mockJudge({ "state-a": "tests: yes", "state-b": "I cannot decide." });
		const { session } = makeSession({ jobs: false });
		const created = await createItems(
			session,
			[
				{ key: "__proto__", state: "state-a" },
				{ key: "ok", state: "state-a" },
			],
			{ retries: 0 },
		);
		const failing = await createItems(session, [{ key: "__proto__", state: "state-b" }], { retries: 0 });
		await drain(session, created.id, 5_000);
		await drain(session, failing.id, 5_000);

		const { results } = (await runEvalJudgmentBatch({ op: "results", id: created.id }, { session })) as {
			results: Record<string, unknown>;
		};
		expect(Object.keys(results).sort()).toEqual(["__proto__", "ok"]);
		expect(Object.getOwnPropertyDescriptor(results, "__proto__")?.value).toEqual(YES);
		const { failed } = (await runEvalJudgmentBatch({ op: "failed", id: failing.id }, { session })) as {
			failed: Record<string, string>;
		};
		expect(Object.keys(failed)).toEqual(["__proto__"]);
		expect(Object.getOwnPropertyDescriptor(failed, "__proto__")?.value).toContain('judgment "tests"');
	});

	it("refuses a create at the session cap while no batch is finished and read; a rejected create evicts nothing", async () => {
		const gate = Promise.withResolvers<string>();
		mockJudge({ "state-gated": gate.promise, "state-a": "tests: yes" });
		const { session } = makeSession({ jobs: false });
		try {
			const finished = await create(session, ["state-a"], { retries: 0 });
			await drain(session, finished.id, 5_000);
			await drain(session, finished.id, 5_000);
			const running: string[] = [];
			for (let index = 1; index < SESSION_BATCH_CAP; index++) {
				running.push((await create(session, ["state-gated"], { retries: 0 })).id);
			}

			// Invalid arguments fail before capacity is touched: the finished, fully read batch survives.
			await expect(create(session, ["state-a"], { retries: 6 })).rejects.toThrow("retries must be an integer");
			expect(await status(session, finished.id)).toMatchObject({ id: finished.id, running: false });

			// A valid create takes that batch's slot.
			const replacement = await create(session, ["state-gated"], { retries: 0 });
			await expect(status(session, finished.id)).rejects.toThrow(`unknown judge_batch "${finished.id}"`);

			// Every slot is now running: nothing may be evicted, so the create is refused.
			await expect(create(session, ["state-a"], { retries: 0 })).rejects.toThrow(
				`Too many judge_batch runs in session (limit ${SESSION_BATCH_CAP})`,
			);
			for (const id of [...running, replacement.id]) {
				expect(await status(session, id)).toMatchObject({ id, running: true });
			}
		} finally {
			gate.resolve("tests: no");
		}
	});
});

describe("judgeBatch() JS runtime", () => {
	it("routes mapped images and settles malformed attachments per item through the actual bridge", async () => {
		const tempDir = TempDir.createSync("omp-eval-judge-batch-js-");
		try {
			const { prompts, spy } = captureCompletions("tests: yes");
			const { session } = makeSession({ vision: true, jobs: false, cwd: tempDir.path() });
			const cell = [
				'const questions = { tests: { type: "bool", instructions: "Does the request mention tests?" } };',
				`const batch = await judgeBatch(["state-zero", "state-malformed"], questions, { images: { 0: [${JSON.stringify(IMAGE_ONE)}], 1: "not an image list" }, concurrency: 2, retries: 0 });`,
				"const items = [];",
				"for await (const entry of batch.drainIter({ timeout: 30 })) items.push(entry);",
				"await batch.close();",
				"let unknownImageError;",
				`try { await judgeBatch(["known"], questions, { images: { unknown: [${JSON.stringify(IMAGE_TWO)}] } }); }`,
				"catch (error) { unknownImageError = error.message; }",
				"return JSON.stringify({ items: items.map(([key, item]) => [key, item.ok, item.answers ?? item.error]), unknownImageError });",
			].join("\n");
			const result = await executeJs(cell, {
				cwd: tempDir.path(),
				sessionId: "js-judge-batch-integration",
				session,
				sessionFile: tempDir.join("session.jsonl"),
			});
			expect(result.exitCode).toBe(0);
			const report = JSON.parse(result.output.trim()) as { items: unknown[][]; unknownImageError: string };
			expect(report.items).toHaveLength(2);
			expect(report.items.find(([key]) => key === 0)).toEqual([0, true, YES]);
			expect(report.items.find(([key]) => key === 1)?.[2]).toBe(
				'images for input "1" must be an array of paths or image attachments',
			);
			expect(report.unknownImageError).toBe('images contains unknown input key "unknown"');
			expect(spy).toHaveBeenCalledTimes(1);
			expect(prompts[0]?.prompt).toContain("state-zero");
			await expectUpscaledImage(prompts[0]?.images, IMAGE_ONE);
		} finally {
			// The JS worker holds the temp cwd open; Windows refuses to remove it until disposal.
			await disposeAllVmContexts();
			tempDir.removeSync();
		}
	});
});

async function runPythonJudgeBatchInSubprocess(tempDir: TempDir): Promise<PythonResult> {
	const repoRoot = path.resolve(import.meta.dir, "../../..");
	const scriptPath = tempDir.join("run-python-judge-batch.ts");
	const resultPath = tempDir.join("python-judge-batch-result.json");
	const sessionFile = tempDir.join("session.jsonl");
	const resolve = (rel: string) => JSON.stringify(path.resolve(import.meta.dir, rel));
	const cellOne = [
		"import json",
		'Q = {"tests": {"type": "bool", "instructions": "Does the request mention tests?"}}',
		'b = judge_batch({"a": "add tests please", "b": "rename a local"}, Q, intent="Classifying: Test idiomacy")',
		"first = await b.drain(timeout=30)",
		"second = await b.drain(timeout=30)",
		"items = sorted(first + second, key=lambda kv: kv[0])",
		"single = await judge('write tests', Q)",
		// Keys that differ once stringified: `1.0` and `"1"` collide as `1`, so the numeric-looking string key is `"1.0"`.
		`image_batch = judge_batch({1.0: "image-float-one", "1.0": "image-string-one", 1.25: "image-fractional", 2.5: "image-invalid"}, Q, images={1.0: [${JSON.stringify(IMAGE_ONE)}], "1.0": [${JSON.stringify(IMAGE_TWO)}], 1.25: [${JSON.stringify(IMAGE_TWO)}], 2.5: "not an image list"}, retries=0)`,
		"image_items = [entry async for entry in image_batch.drain_iter(timeout=30)]",
		"image_results = {repr(k): [i.ok, i.answers or i.error] for k, i in image_items}",
		"image_batch.close()",
		"try:",
		'    judge_batch({"known": "state"}, Q, images={"unknown": []})',
		"except ValueError as error:",
		"    unknown_image_error = str(error)",
		"else:",
		'    raise AssertionError("unknown image key was accepted")',
		'print(json.dumps({"id": b.id, "total": b.total, "items": [[k, i.ok, i.answers or i.error] for k, i in items], "single": single, "image_items": image_results, "unknown_image_error": unknown_image_error}))',
	].join("\n");
	const cellTwo = [
		"import json",
		"again = judge_batch.attach(b.id)",
		"rest = await again.drain(timeout=0)",
		'print(json.dumps({"rest": rest, "status": again.status()["done"], "results": sorted(again.results())}))',
		"again.close()",
	].join("\n");
	await Bun.write(
		scriptPath,
		`
import { vi } from "bun:test";
import * as ai from ${resolve("../../../ai/src/index.ts")};
import type { ImageContent } from ${resolve("../../../ai/src/index.ts")};
import { executePython } from ${resolve("../../src/eval/py/executor.ts")};
import { Settings } from ${resolve("../../src/config/settings.ts")};
import { ModelRegistry } from ${resolve("../../src/config/model-registry.ts")};
import { createInMemoryAuthStorage } from ${resolve("../helpers/agent-session-setup.ts")};

const VISION = { ...${JSON.stringify(SMOL)}, input: ["text", "image"] };
const settings = Settings.isolated({ "task.isolation.enabled": false, modelRoles: { judge: "p/smol" } });
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("p", "test-key");
const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/judgment-batch-py-models.yml");
vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([VISION]);
const observedImageBlocks: Array<{ prompt: string; images: ImageContent[] }> = [];
vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
	const user = context.messages.find(message => message.role === "user");
	const prompt = (typeof user?.content === "string" ? user.content : JSON.stringify(user?.content)) ?? "";
	const images = Array.isArray(user?.content)
		? user.content.filter((block): block is ImageContent => block.type === "image")
		: [];
	if (images.length > 0) observedImageBlocks.push({ prompt, images });
	return {
		role: "assistant",
		api: "openai-responses",
		provider: "p",
		model: "smol",
		stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "text", text: prompt.includes("tests") || prompt.includes("image-") ? "tests: yes" : "tests: no" }],
	};
});
const session = {
	cwd: ${JSON.stringify(tempDir.path())},
	hasUI: false,
	getSessionFile: () => ${JSON.stringify(sessionFile)},
	getSessionSpawns: () => null,
	settings,
	modelRegistry,
};
const options = {
	cwd: ${JSON.stringify(tempDir.path())},
	sessionId: "py-judge-batch",
	sessionFile: ${JSON.stringify(sessionFile)},
	toolSession: session,
};
const one = await executePython(${JSON.stringify(cellOne)}, options);
const two = await executePython(${JSON.stringify(cellTwo)}, options);
const imageReport = "\\n__IMAGE_BLOCKS__" + JSON.stringify(observedImageBlocks);
await Bun.write(${JSON.stringify(resultPath)}, JSON.stringify({ exitCode: one.exitCode || two.exitCode, output: one.output + "\\n" + two.output + imageReport }));
process.exit(0);
`,
	);
	const child = await $`${process.execPath} ${scriptPath}`.cwd(repoRoot).quiet().nothrow();
	if (child.exitCode !== 0) {
		throw new Error(
			child.stderr.toString() ||
				child.stdout.toString() ||
				`Python judge_batch subprocess exited with ${child.exitCode}`,
		);
	}
	return (await Bun.file(resultPath).json()) as PythonResult;
}

describe("judge_batch() Python prelude", () => {
	it("drains across cells and re-attaches by id", async () => {
		using tempDir = TempDir.createSync("omp-eval-judge-batch-py-");
		const result = await runPythonJudgeBatchInSubprocess(tempDir);
		expect(result.exitCode).toBe(0);
		const lines = result.output.trim().split("\n");
		const [one, two] = lines.filter(line => line.startsWith("{")).map(line => JSON.parse(line));
		expect(one).toMatchObject({
			total: 2,
			items: [
				["a", true, YES],
				["b", true, NO],
			],
			single: YES,
			image_items: {
				"1": [true, YES],
				"'1.0'": [true, YES],
				"1.25": [true, YES],
				"2.5": [false, 'images for input "2.5" must be an array of paths or image attachments'],
			},
			unknown_image_error: 'images contains unknown input key "unknown"',
		});
		expect(String(one.id)).toMatch(/^jdgb-/);
		expect(two).toEqual({ rest: [], status: 2, results: ["a", "b"] });

		const imageReport = lines.find(line => line.startsWith("__IMAGE_BLOCKS__"));
		const imageCaptures = JSON.parse(imageReport?.slice("__IMAGE_BLOCKS__".length) ?? "[]") as Array<{
			prompt: string;
			images: unknown[];
		}>;
		expect(imageCaptures).toHaveLength(3);
		for (const [prompt, original] of [
			["image-float-one", IMAGE_ONE],
			["image-string-one", IMAGE_TWO],
			["image-fractional", IMAGE_TWO],
		] as const) {
			await expectUpscaledImage(imageCaptures.find(item => item.prompt.includes(prompt))?.images, original);
		}
	});
});
