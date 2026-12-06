import { describe, expect, test } from "bun:test";
import { type AgentMessage, ASIDE_MESSAGE_COMMIT, type CommittableAsideMessage } from "@oh-my-pi/pi-agent-core";
import { type YieldDispatcher, YieldQueue } from "@oh-my-pi/pi-coding-agent/session/yield-queue";
import { liveAfterGc } from "../helpers/gc";

type Entry = { id: string; stale?: boolean };

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 0 };
}

const texts = (messages: AgentMessage[]) => messages.map(message => ("content" in message ? message.content : ""));

/** A queue recording what it injects; idle injection is `injectIdle` when given. */
function createHarness(streaming: boolean, injectIdle?: (messages: CommittableAsideMessage[]) => Promise<void>) {
	const state = { streaming };
	const streamingMessages: AgentMessage[] = [];
	const idleBatches: AgentMessage[][] = [];
	const scheduledFlushes: Array<() => Promise<void>> = [];
	const queue = new YieldQueue({
		isStreaming: () => state.streaming,
		injectStreaming: message => streamingMessages.push(message),
		injectIdle: injectIdle ?? (async messages => void idleBatches.push(messages)),
		scheduleIdleFlush: run => scheduledFlushes.push(run),
	});
	/** Registers `kind`, by default building one message joining the entry ids. */
	const register = (kind: string, dispatcher: Partial<YieldDispatcher<Entry>> = {}) =>
		queue.register<Entry>(kind, { build: entries => userMessage(entries.map(e => e.id).join(",")), ...dispatcher });
	return { queue, register, state, streamingMessages, idleBatches, scheduledFlushes };
}

/** How a delivery settles: through a committed lazy drain, or an idle injection that may commit, hold its turn, or fail. */
type Settlement = { lazy?: boolean; commits?: boolean; holdsTurn?: boolean; fails?: boolean; expected: string };

const turnFailure = new Error("the turn failed");

/** Delivers one receipt-tracked entry as `settlement` describes, keeping injected messages in `transcript`
 * as an agent's context would; out of the test body so no strong binding to the entry survives. */
async function deliverOne(
	transcript: AgentMessage[],
	{ lazy, commits, holdsTurn, fails, expected }: Settlement,
	turn: Promise<void>,
	flushes: Promise<void>[],
): Promise<WeakRef<object>> {
	const { queue, register, scheduledFlushes } = createHarness(lazy === true, async messages => {
		transcript.push(...messages);
		if (commits) messages[0][ASIDE_MESSAGE_COMMIT]?.();
		if (holdsTurn) await turn;
		if (fails) throw turnFailure;
	});
	register("items");
	const value: Entry = { id: `entry-${transcript.length}` };
	// The handlers attach before delivery settles the receipt, so neither outcome goes unhandled.
	const outcome = queue.enqueueWithReceipt("items", value).then(
		() => "resolved",
		(error: unknown) => (error === turnFailure ? "rejected" : error),
	);
	if (lazy) {
		const message: CommittableAsideMessage = queue.drainLazy()[0]!()!;
		transcript.push(message);
		message[ASIDE_MESSAGE_COMMIT]?.();
	} else {
		flushes.push(scheduledFlushes[0]!());
	}
	expect(await outcome).toBe(expected);
	return new WeakRef(value);
}

describe("YieldQueue", () => {
	test("defers to the streaming flush while streaming; idle flushes skip skip-only kinds and are debounced", async () => {
		const { queue, register, state, scheduledFlushes, streamingMessages, idleBatches } = createHarness(true);
		register("advisor", { skipIdleFlush: true });
		register("items");
		queue.enqueue("items", { id: "a" });
		expect(scheduledFlushes).toHaveLength(0);
		expect(queue.has("items")).toBe(true);
		await queue.flush("streaming");
		expect(queue.has()).toBe(false);
		expect(texts(streamingMessages)).toEqual(["a"]);

		queue.enqueue("advisor", { id: "advice" });
		queue.requestIdleFlush();
		expect(scheduledFlushes).toHaveLength(0);
		// A requested idle flush that runs while still streaming waits for an explicit retry.
		queue.enqueue("items", { id: "late" });
		queue.requestIdleFlush();
		await scheduledFlushes[0]!();
		expect(scheduledFlushes).toHaveLength(1);
		expect(idleBatches).toHaveLength(0);
		state.streaming = false;
		queue.requestIdleFlush();
		await scheduledFlushes[1]!();

		queue.enqueue("items", { id: "b" });
		queue.enqueue("items", { id: "c" });
		expect(scheduledFlushes).toHaveLength(3);
		await scheduledFlushes[2]!();
		expect(idleBatches.map(texts)).toEqual([["late"], ["b,c"]]);
		expect(queue.has("advisor")).toBe(true);
	});

	test("flush keeps registration order, drops stale entries, and skips kinds that build null or throw", async () => {
		const { queue, register, streamingMessages } = createHarness(true);
		register("items", { isStale: entry => entry.stale === true });
		register("bad", {
			build: () => {
				throw new Error("boom");
			},
		});
		register("empty", { build: () => null });
		register("last");
		for (const kind of ["last", "empty", "bad"]) queue.enqueue(kind, { id: kind });
		queue.enqueue("items", { id: "old", stale: true });
		queue.enqueue("items", { id: "fresh" });
		await queue.flush("streaming");
		expect(texts(streamingMessages)).toEqual(["fresh", "last"]);
	});

	test("drainLazy snapshots+clears immediately but defers build+staleness to the thunk", () => {
		const { queue, register, streamingMessages, idleBatches } = createHarness(true);
		const stale = (entry: Entry) => entry.stale === true;
		register("items", { isStale: stale });
		register("gone", { isStale: stale });
		const [a, b, x]: Entry[] = [{ id: "a" }, { id: "b" }, { id: "x" }];
		queue.enqueue("items", a);
		queue.enqueue("items", b);
		queue.enqueue("gone", x);

		const thunks = queue.drainLazy();
		expect(thunks).toHaveLength(2);
		expect(queue.has()).toBe(false);
		// Superseded between drain and injection: the thunk evaluates staleness when called.
		b.stale = true;
		x.stale = true;
		expect(texts([thunks[0]!()!])).toEqual(["a"]);
		expect(thunks[1]!()).toBeNull();
		// No injection side effects from the pull path.
		expect(streamingMessages).toHaveLength(0);
		expect(idleBatches).toHaveLength(0);
	});

	// A delivered message stays in the session's context for the session's life. If its settlement hooks
	// kept the entries reachable, every delivered value (a finished background job and everything it
	// references) would stay in memory with it.
	test.each<Settlement & { via: string }>([
		{ via: "an idle injection", expected: "resolved" },
		{ via: "an idle injection that fails before commit", fails: true, expected: "rejected" },
		{ via: "a lazy commit", lazy: true, expected: "resolved" },
		// A result that reached the context before its idle turn failed was still delivered.
		{ via: "an idle commit whose turn then fails", commits: true, fails: true, expected: "resolved" },
		// The receipt resolves when the prompt reaches the context, not when the whole turn ends.
		{ via: "an idle commit while its turn still runs", commits: true, holdsTurn: true, expected: "resolved" },
	])(
		"a message settled by $via keeps none of its entries reachable",
		async settlement => {
			const turn = Promise.withResolvers<void>();
			const flushes: Promise<void>[] = [];
			const transcript: AgentMessage[] = [];
			try {
				const refs: WeakRef<object>[] = [];
				for (let i = 0; i < 8; i++) refs.push(await deliverOne(transcript, settlement, turn.promise, flushes));
				expect(await liveAfterGc(refs)).toBeLessThanOrEqual(1);
				// Read only after the collection, so the transcript holds every message through it.
				expect(transcript).toHaveLength(8);
			} finally {
				// A failed check above must not leave the started flushes waiting on the turn.
				turn.resolve();
			}
			expect((await Promise.allSettled(flushes)).filter(o => o.status === "rejected")).toEqual([]);
		},
		30_000,
	);

	// Regression: a settlement hook called again after its message object was delivered a second time
	// stripped the second delivery's hooks, so the later receipt never settled.
	test("a saved settlement hook called again leaves a later delivery's hooks in place", async () => {
		const { queue, register } = createHarness(true);
		const shared: CommittableAsideMessage = userMessage("shared");
		register("items", { build: () => shared });

		const first = queue.enqueueWithReceipt("items", { id: "first" });
		expect(queue.drainLazy()[0]!()).toBe(shared);
		const staleCommit = shared[ASIDE_MESSAGE_COMMIT]!;
		staleCommit();
		await first;

		const later = queue.enqueueWithReceipt("items", { id: "later" });
		expect(queue.drainLazy()[0]!()).toBe(shared);
		staleCommit();
		shared[ASIDE_MESSAGE_COMMIT]?.();
		await later;
	});
	test("drainKind builds one message from every queued entry without injecting", () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("advisor", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});
		harness.queue.register<Entry>("completion", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		harness.queue.enqueue("advisor", { id: "first" });
		harness.queue.enqueue("advisor", { id: "second" });
		harness.queue.enqueue("completion", { id: "done" });

		const message = harness.queue.drainKind("advisor");

		expect(message && texts([message])).toEqual(["first,second"]);
		expect(harness.queue.has("advisor")).toBe(false);
		expect(harness.queue.has("completion")).toBe(true);
		expect(texts([harness.queue.drainKind("completion")!])).toEqual(["done"]);
		expect(harness.streamingMessages).toHaveLength(0);
		expect(harness.idleBatches).toHaveLength(0);
	});

	test("drainKind resolves the drained kind's receipts immediately", async () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("advisor", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		const receipt = harness.queue.enqueueWithReceipt("advisor", { id: "aside" });
		const message = harness.queue.drainKind("advisor");

		expect(message && texts([message])).toEqual(["aside"]);
		await receipt;
	});

	test("drainKind returns null for unregistered kinds and kinds with nothing queued", () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("items", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		expect(harness.queue.drainKind("unregistered")).toBeNull();
		expect(harness.queue.drainKind("items")).toBeNull();
	});

	test("drainKind rejects receipts when the dispatcher skips the batch", async () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("advisor", {
			build: () => null,
		});

		const receipt = harness.queue.enqueueWithReceipt("advisor", { id: "aside" });
		expect(harness.queue.drainKind("advisor")).toBeNull();
		expect(harness.queue.has("advisor")).toBe(false);
		expect(harness.streamingMessages).toHaveLength(0);
		expect(harness.idleBatches).toHaveLength(0);
		await expect(receipt).rejects.toThrow("Yield queue dispatcher skipped entry: advisor");
	});
});
