import { afterEach, describe, expect, test } from "bun:test";
import {
	type AgentMessage,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
	type CommittableAsideMessage,
} from "@oh-my-pi/pi-agent-core";
import { type AsyncJob, AsyncJobManager, type AsyncJobType } from "@oh-my-pi/pi-coding-agent/async";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { type IdleDelivery, YieldQueue } from "@oh-my-pi/pi-coding-agent/session/yield-queue";
import { afterQueuedJobs, refusalDisplayRows } from "../../agent/test/helpers";

type AsyncEntry = { jobId: string; result: string; job?: AsyncJob; durationMs?: number };
type AsyncDetails = { jobs: Array<{ jobId: string; type?: AsyncJobType; label?: string; durationMs?: number }> };

function buildAsyncMessage(entries: AsyncEntry[]): CustomMessage<AsyncDetails> | null {
	if (entries.length === 0) return null;
	return {
		role: "custom",
		customType: "async-result",
		content: entries.map(entry => entry.result).join("\n"),
		display: true,
		attribution: "agent",
		details: {
			jobs: entries.map(({ jobId, job, durationMs }) => ({ jobId, type: job?.type, label: job?.label, durationMs })),
		},
		timestamp: 0,
	};
}

const deliveredIds = (message: AgentMessage | undefined) =>
	(message as CustomMessage<AsyncDetails>).details?.jobs.map(job => job.jobId).sort();

function createHarness(streaming: boolean) {
	const followUps: AgentMessage[] = [];
	const prompts: AgentMessage[][] = [];
	const scheduledFlushes: Array<() => Promise<void>> = [];
	const queue = new YieldQueue({
		isStreaming: () => streaming,
		injectStreaming: message => void followUps.push(message),
		injectIdle: async messages => void prompts.push(messages),
		scheduleIdleFlush: run => void scheduledFlushes.push(run),
	});
	queue.register<AsyncEntry>("async-result", {
		isStale: entry => manager.isDeliverySuppressed(entry.jobId),
		build: buildAsyncMessage,
	});
	const manager = new AsyncJobManager({
		onJobComplete: (jobId, result, job) => {
			if (manager.isDeliverySuppressed(jobId)) return;
			queue.enqueue<AsyncEntry>("async-result", {
				jobId,
				result,
				job,
				durationMs: job ? Math.max(0, Date.now() - job.startTime) : undefined,
			});
		},
	});
	AsyncJobManager.setInstance(manager);
	return { manager, queue, followUps, prompts, scheduledFlushes };
}

afterEach(async () => {
	await AsyncJobManager.instance()?.dispose({ timeoutMs: 200 });
	AsyncJobManager.resetForTests();
});

describe("async result yield queue delivery", () => {
	test("multiple completions in one yield window become one follow-up", async () => {
		const harness = createHarness(true);
		const ids = [
			harness.manager.register("bash", "first", async () => "first result"),
			harness.manager.register("task", "second", async () => "second result"),
		];
		await harness.manager.waitForAll();
		expect(await harness.manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
		await harness.queue.flush("streaming");
		expect(harness.followUps).toHaveLength(1);
		expect(deliveredIds(harness.followUps[0])).toEqual(ids.sort());
	});

	test("idle completion prompts once after scheduled idle flush", async () => {
		const harness = createHarness(false);
		const jobId = harness.manager.register("bash", "idle job", async () => "idle result");
		await harness.manager.waitForAll();
		expect(await harness.manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
		expect([harness.scheduledFlushes.length, harness.prompts.length]).toEqual([1, 0]);
		await harness.scheduledFlushes[0]();
		expect(harness.prompts.map(prompt => prompt.map(deliveredIds))).toEqual([[[jobId]]]);
	});

	test("releases a canceled idle-flush latch for rescheduling", () => {
		const harness = createHarness(false);
		harness.queue.enqueue<AsyncEntry>("async-result", { jobId: "idle-retry", result: "retry" });
		expect(harness.scheduledFlushes).toHaveLength(1);
		harness.queue.cancelIdleFlushScheduling();
		harness.queue.requestIdleFlush();
		expect(harness.scheduledFlushes).toHaveLength(2);
	});

	function streamingReceipt() {
		const harness = createHarness(true);
		const receipt = harness.queue.enqueueWithReceipt<AsyncEntry>("async-result", { jobId: "r", result: "done" });
		const message = harness.queue.drainLazy()[0]?.() as CommittableAsideMessage | undefined;
		if (!message) throw new Error("Expected a lazy aside");
		return { receipt, message };
	}

	test("holds a streaming receipt until the aside enters live context", async () => {
		const { receipt, message } = streamingReceipt();
		let delivered = false;
		void receipt.then(() => {
			delivered = true;
		});
		await Promise.resolve();
		expect(delivered).toBe(false);
		message[ASIDE_MESSAGE_COMMIT]?.();
		await receipt;
		expect(delivered).toBe(true);
	});

	test("rejects a streaming receipt when the agent discards its aside", async () => {
		const { receipt, message } = streamingReceipt();
		message[ASIDE_MESSAGE_DISCARD]?.(new Error("deadline expired"));
		await expect(receipt).rejects.toThrow("deadline expired");
	});
});

for (const stage of ["stale check", "build"] as const) {
	// Failure mode: the drained entry's unprintable dispatcher failure strands its receipt and the other idle batches.
	test.each(refusalDisplayRows())(
		`rejects receipts and keeps later batches after a %s ${stage} failure`,
		async (_label, failure) => {
			const queue = new YieldQueue({
				isStreaming: () => true,
				injectIdle: async () => {},
				scheduleIdleFlush: () => {},
			});
			queue.register("failing", {
				isStale: () => {
					if (stage === "stale check") throw failure;
					return false;
				},
				build: () => {
					throw failure;
				},
			});
			queue.register<AsyncEntry>("later", { build: buildAsyncMessage });
			const receipt = queue.enqueueWithReceipt("failing", "entry").then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			);
			const later = queue.enqueueWithReceipt<AsyncEntry>("later", { jobId: "later", result: "later batch" });
			let delivery: IdleDelivery | undefined;
			let thrown: unknown;
			try {
				delivery = queue.takeIdle();
			} catch (error) {
				thrown = error;
			}
			const settled = await Promise.race([receipt, afterQueuedJobs().then(() => ({ error: undefined }))]);
			expect(settled.error, "The drained entry's receipt must reject with an Error").toBeInstanceOf(Error);
			if (failure instanceof Error) expect(settled.error).toBe(failure);
			expect(thrown).toBeUndefined();
			expect(delivery?.messages).toMatchObject([{ content: "later batch" }]);
			delivery?.commit();
			await later;
		},
	);
}
