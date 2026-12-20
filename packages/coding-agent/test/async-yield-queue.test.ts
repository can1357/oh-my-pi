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
		recordWithoutTurn: () => {},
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
				recordWithoutTurn: () => {},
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

// Failure mode: an unprintable idle injection failure escapes the catch before the delivered receipts reject.
test.each(refusalDisplayRows())(
	"rejects delivered receipts after a %s idle injection failure",
	async (_label, failure) => {
		const queue = new YieldQueue({
			isStreaming: () => true,
			injectIdle: async () => {
				throw failure;
			},
			scheduleIdleFlush: () => {},
			recordWithoutTurn: () => {},
		});
		queue.register<AsyncEntry>("async-result", { build: buildAsyncMessage });
		const receipt = queue
			.enqueueWithReceipt<AsyncEntry>("async-result", { jobId: "idle", result: "idle batch" })
			.then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			);
		const flushed = queue.flush("idle").then(
			() => ({ rejected: false }),
			() => ({ rejected: true }),
		);
		const settled = await Promise.race([receipt, afterQueuedJobs().then(() => ({ error: undefined }))]);
		expect(settled.error, "The delivered entry's receipt must reject with an Error").toBeInstanceOf(Error);
		if (failure instanceof Error) expect(settled.error).toBe(failure);
		expect(await flushed).toEqual({ rejected: false });
	},
);

// Failure mode: an unprintable streaming injection failure escapes the catch before its receipts reject, and the
// flush never reaches the later batches.
test.each(refusalDisplayRows())(
	"rejects receipts and keeps later batches after a %s streaming injection failure",
	async (_label, failure) => {
		const injected: AgentMessage[] = [];
		let injections = 0;
		const queue = new YieldQueue({
			isStreaming: () => true,
			injectStreaming: message => {
				if (injections++ === 0) throw failure;
				injected.push(message);
			},
			injectIdle: async () => {},
			scheduleIdleFlush: () => {},
			recordWithoutTurn: () => {},
		});
		queue.register<AsyncEntry>("failing", { build: buildAsyncMessage });
		queue.register<AsyncEntry>("later", { build: buildAsyncMessage });
		const receipt = queue
			.enqueueWithReceipt<AsyncEntry>("failing", { jobId: "failing", result: "failing batch" })
			.then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			);
		const later = queue.enqueueWithReceipt<AsyncEntry>("later", { jobId: "later", result: "later batch" });
		const flushed = queue.flush("streaming").then(
			() => ({ rejected: false }),
			() => ({ rejected: true }),
		);
		const settled = await Promise.race([receipt, afterQueuedJobs().then(() => ({ error: undefined }))]);
		expect(settled.error, "The failed injection's receipts must reject with an Error").toBeInstanceOf(Error);
		if (failure instanceof Error) expect(settled.error).toBe(failure);
		expect(await flushed).toEqual({ rejected: false });
		expect(injected).toMatchObject([{ content: "later batch" }]);
		await later;
	},
);

// Failure mode: an unprintable scheduling failure escapes enqueue after it stored the entry, so its caller never
// gets the receipt.
test.each(refusalDisplayRows())(
	"returns a deliverable receipt after a %s idle-flush scheduling failure",
	async (_label, failure) => {
		const queue = new YieldQueue({
			isStreaming: () => false,
			injectIdle: async () => {},
			scheduleIdleFlush: () => {
				throw failure;
			},
			recordWithoutTurn: () => {},
		});
		queue.register<AsyncEntry>("async-result", { build: buildAsyncMessage });
		let receipt: Promise<void> | undefined;
		let thrown: unknown;
		try {
			receipt = queue.enqueueWithReceipt<AsyncEntry>("async-result", { jobId: "queued", result: "queued batch" });
		} catch (error) {
			thrown = error;
		}
		expect(thrown, "Enqueue must return the stored entry's receipt").toBeUndefined();
		const delivery = queue.takeIdle();
		expect(delivery.messages).toMatchObject([{ content: "queued batch" }]);
		delivery.commit();
		await receipt;
	},
);

// Failure mode: a request that took part of what refusals held is not accepted, and the entries it took go back at the
// head of their kind's queue, ahead of the entry a later refusal held before them; the request that later carries them
// all delivers them out of the order they were held in.
test("puts held entries an unaccepted request took back at their own positions around the entry it left", () => {
	let refusals: { latest: number; holding: number | undefined } = { latest: 1, holding: 1 };
	const queue = new YieldQueue({
		isStreaming: () => false,
		injectIdle: async () => {},
		scheduleIdleFlush: () => {},
		recordWithoutTurn: () => {},
		refusals: () => refusals,
	});
	queue.register<string>("notice", {
		build: notices => ({
			role: "custom",
			customType: "notice",
			content: notices.join("\n"),
			display: false,
			attribution: "agent",
			timestamp: 0,
		}),
	});
	const contents = (taken: Array<{ message: AgentMessage }>) =>
		taken.map(({ message }) => (message as CustomMessage).content);
	// Queued while the first refusal's hold stands, so held by it.
	queue.enqueue("notice", "first held");
	queue.enqueue("notice", "second held");
	// Queued once that hold ended, taken for a turn that never started and put back after a second refusal: it heads
	// the queue, held by that refusal.
	refusals = { latest: 1, holding: undefined };
	queue.enqueue("notice", "held later");
	const idle = queue.takeIdle();
	refusals = { latest: 2, holding: 2 };
	idle.restore();

	const taken = queue.takeHeld(1);
	expect(contents(taken)).toEqual(["first held\nsecond held"]);
	for (const entry of taken) entry.restore();

	expect(contents(queue.takeHeld(2))).toEqual(["held later\nfirst held\nsecond held"]);
});

// Failure mode: a turn that cannot start took one kind's entries with and without a receipt in one message, and the
// message handed back for recording still holds the receipted entry, which its sender then sends again, so the model
// reads it twice; or the receipt never learns the start failed.
test("builds a failed start's entries without a receipt into their own message and rejects each receipt", async () => {
	const queue = new YieldQueue({
		isStreaming: () => true,
		injectIdle: async () => {},
		scheduleIdleFlush: () => {},
		recordWithoutTurn: () => {},
	});
	queue.register<AsyncEntry>("async-result", { build: buildAsyncMessage });
	const receipt = queue
		.enqueueWithReceipt<AsyncEntry>("async-result", { jobId: "receipted", result: "sent again by its sender" })
		.then(
			() => "delivered",
			(error: unknown) => error,
		);
	queue.enqueue<AsyncEntry>("async-result", { jobId: "receiptless", result: "sent by no one again" });
	const delivery = queue.takeIdle();
	expect(delivery.messages.map(deliveredIds)).toEqual([["receipted", "receiptless"]]);
	const failure = new Error("No model configured");

	expect(delivery.takeReceiptless(failure).map(deliveredIds)).toEqual([["receiptless"]]);
	expect(await receipt).toBe(failure);
	expect(queue.has()).toBe(false);
});

// Failure mode: a refusal is accepted between a turn's take and its failed start, and the entry without authority that
// refusal holds is handed back for recording, so it enters the transcript before an explicit request carries it.
test("keeps held a failed start's entry without a receipt that a refusal accepted since its take holds", () => {
	let refusals: { latest: number; holding: number | undefined } = { latest: 0, holding: undefined };
	const queue = new YieldQueue({
		isStreaming: () => false,
		injectIdle: async () => {},
		scheduleIdleFlush: () => {},
		recordWithoutTurn: () => {},
		refusals: () => refusals,
	});
	const build = (notices: string[]): AgentMessage => ({
		role: "custom",
		customType: "notice",
		content: notices.join("\n"),
		display: false,
		attribution: "agent",
		timestamp: 0,
	});
	queue.register<string>("notice", { build });
	queue.register<string>("job-notice", { build, outside: true });
	queue.enqueue("notice", "notice without authority");
	queue.enqueue("job-notice", "job notice");
	const delivery = queue.takeIdle();
	refusals = { latest: 1, holding: 1 };

	const unsent = delivery.takeReceiptless(new Error("No model configured"));
	expect(unsent.map(message => (message as CustomMessage).content)).toEqual(["job notice"]);
	expect(queue.takeHeld(1).map(({ message }) => (message as CustomMessage).content)).toEqual([
		"notice without authority",
	]);
});

// Failure mode: the idle flush's turn fails to start for another reason than a busy agent, and the entry queued
// without a receipt is dropped with it, or queued again for another start that fails the same way; or the receipted
// entry is recorded too, so its sender's retry repeats it.
test("hands a failed idle start's entries without a receipt to the host to record once and rejects each receipt", async () => {
	const failure = new Error("No model configured");
	const scheduled: Array<() => Promise<void>> = [];
	const recorded: AgentMessage[][] = [];
	const queue = new YieldQueue({
		isStreaming: () => false,
		injectIdle: async () => {
			throw failure;
		},
		scheduleIdleFlush: run => void scheduled.push(run),
		recordWithoutTurn: messages => void recorded.push(messages),
	});
	queue.register<AsyncEntry>("async-result", { build: buildAsyncMessage });
	const receipt = queue
		.enqueueWithReceipt<AsyncEntry>("async-result", { jobId: "receipted", result: "sent again by its sender" })
		.then(
			() => "delivered",
			(error: unknown) => error,
		);
	queue.enqueue<AsyncEntry>("async-result", { jobId: "receiptless", result: "sent by no one again" });

	await scheduled[0]?.();

	expect({
		recorded: recorded.map(batch => batch.map(deliveredIds)),
		queued: queue.has(),
		flushes: scheduled.length,
	}).toEqual({ recorded: [[["receiptless"]]], queued: false, flushes: 1 });
	expect(await receipt).toBe(failure);
});
