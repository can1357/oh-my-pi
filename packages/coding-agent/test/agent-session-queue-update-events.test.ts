/**
 * Contract: `AgentSession` emits `queue_update` (the RPC-facing snapshot mirrored by `getQueuedMessages()`)
 * whenever the displayable steering/follow-up queue actually changes, and never repeats an unchanged snapshot.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createParkedCompactionSession, createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

interface QueueSnapshot {
	steering: readonly string[];
	followUp: readonly string[];
	liveSteered: number;
}

const EMPTY: QueueSnapshot = { steering: [], followUp: [], liveSteered: 0 };

afterEach(disposeTestSessions);

/** Every `queue_update` snapshot `session` emits from now on. */
function recordUpdates(session: AgentSession): QueueSnapshot[] {
	const updates: QueueSnapshot[] = [];
	session.subscribe(event => {
		if (event.type !== "queue_update") return;
		updates.push({ steering: [...event.steering], followUp: [...event.followUp], liveSteered: event.liveSteered });
	});
	return updates;
}

/** A session over an agent that already holds `text` in `queue`, as an embedder passing `AgentSessionConfig.agent` builds one. */
function sessionOverQueuedAgent(queue: "steering" | "followUp", text: string) {
	const { session } = createTestSession({
		prepareAgent: agent => {
			const message = { role: "user" as const, content: text, timestamp: Date.now() };
			if (queue === "steering") agent.steer(message);
			else agent.followUp(message);
		},
	});
	return { session, updates: recordUpdates(session) };
}

function create(responses: MockHandler[], followUpMode: "all" | "one-at-a-time" = "one-at-a-time") {
	const { session } = createTestSession({ responses, agent: { convertToLlm, followUpMode } });
	return { target: session, updates: recordUpdates(session) };
}

/** One-shot gate: `wait()` (or the mock `response`) signals `reached`, then blocks until `release()`. */
function hold() {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const wait = () => {
		reached.resolve();
		return gate.promise;
	};
	const response = async (): Promise<MockResponse> => {
		await wait();
		return { content: ["held"] };
	};
	return { reached: reached.promise, release: () => gate.resolve(), wait, response };
}

/** Run `fn` at the first turn's yield boundary, while the session is still streaming. */
function onFirstYield(target: AgentSession, fn: () => Promise<void>): void {
	let ran = false;
	target.agent.setOnBeforeYield(async () => {
		if (ran) return;
		ran = true;
		await fn();
	});
}

/**
 * The first response stays open and claims a steer through live steering (like OpenAI Responses `response.steer`);
 * `finish` then ends it without recording the steer, else it stays open until aborted.
 */
async function claimLiveSteer(finish: boolean) {
	const streaming = Promise.withResolvers<void>();
	const claimed = Promise.withResolvers<void>();
	const liveResponse = async (_context: Context, options?: SimpleStreamOptions): Promise<MockResponse> => {
		const { liveSteering: live, signal } = options ?? {};
		if (!live || !signal) throw new Error("live steering was not offered");
		streaming.resolve();
		await live.wait(signal);
		if (!(await live.claim(signal))) throw new Error("steer was not claimed");
		claimed.resolve();
		if (!finish) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		return { content: ["ok"] };
	};
	const { target, updates } = create([liveResponse, { content: ["answered"] }], finish ? "all" : "one-at-a-time");
	const running = target.prompt("start");
	await streaming.promise;
	await target.steer("use tabs");
	await claimed.promise;
	expect(target.getQueuedMessages()).toMatchObject({ steering: ["use tabs"], followUp: [], liveSteered: 1 });
	return { target, updates, running };
}

describe("AgentSession queue_update events", () => {
	it("shows both queued follow-ups, then one after removal, then empty after delivery", async () => {
		const { target, updates } = create([{ content: ["turn one"] }, { content: ["turn two"] }], "all");
		let streamingAtInject: boolean | undefined;
		let removedFirst: boolean | undefined;
		onFirstYield(target, async () => {
			streamingAtInject = target.isStreaming;
			await target.followUp("first");
			await target.followUp("second");
			removedFirst = target.removeQueuedMessage("first", "followUp");
		});

		await target.prompt("hello");

		expect({ streamingAtInject, removedFirst }).toEqual({ streamingAtInject: true, removedFirst: true });
		// Enqueue both, the removal, then the continuation turn dequeuing "second" — one distinct snapshot each.
		expect(updates.map(update => update.followUp)).toEqual([["first"], ["first", "second"], ["second"], []]);
		expect(updates.every(update => update.steering.length === 0)).toBe(true);
		expect(target.getQueuedMessages()).toMatchObject(updates.at(-1)!);
	});

	it("never re-emits when a mutation leaves the displayable queue unchanged", async () => {
		const { target, updates } = create([{ content: ["turn one"] }]);
		await target.steer("kept");
		target.agent.clearFollowUpQueue();
		expect(updates).toEqual([{ steering: ["kept"], followUp: [], liveSteered: 0 }]);
	});

	it("satisfies the snapshot-string-removal invariant for every queued chip", async () => {
		const { target } = create([{ content: ["turn one"] }, { content: ["turn two"] }]);
		let result: unknown;
		onFirstYield(target, async () => {
			await target.steer("steer one");
			await target.followUp("follow one");
			await target.followUp("follow two");
			const snapshot = target.getQueuedMessages();
			const removed = [
				...snapshot.steering.map(text => target.removeQueuedMessage(text, "steering")),
				...snapshot.followUp.map(text => target.removeQueuedMessage(text, "followUp")),
			];
			result = { snapshot, removed, remaining: target.getQueuedMessages() };
		});

		await target.prompt("hello");

		const snapshot = { steering: ["steer one"], followUp: ["follow one", "follow two"], liveSteered: 0 };
		expect(result).toMatchObject({ snapshot, removed: [true, true, true], remaining: EMPTY });
	});

	it("announces a live steer claim and its withdrawal by the interrupt path", async () => {
		const { target, updates, running } = await claimLiveSteer(false);
		expect(updates.at(-1)).toEqual({ steering: ["use tabs"], followUp: [], liveSteered: 1 });

		expect(target.clearQueue({ forInterrupt: true }).steering.map(message => message.text)).toEqual(["use tabs"]);
		expect(updates.at(-1)).toEqual(EMPTY);
		await target.abort();
		await running;
	});

	it("lists the texts of getQueuedMessages without the rich text behind them", async () => {
		const { target, running } = await claimLiveSteer(false);
		await target.followUp("then ship it");

		const { richText, ...texts } = target.getQueuedMessages();
		expect(richText).toBeDefined();
		expect(texts).toEqual({ steering: ["use tabs"], followUp: ["then ship it"], liveSteered: 1 });
		expect(target.getQueuedMessageTexts()).toStrictEqual(texts);

		await target.abort();
		await running;
	});

	it("keeps a live-steered message listed until the run restores it", async () => {
		const { target, updates, running } = await claimLiveSteer(true);
		await running;

		// The run ends without recording the steer, so it is restored to the steering queue: it never drops out
		// of the snapshot meanwhile, and the restore is announced (liveSteered 0).
		expect(updates.every(update => update.steering.includes("use tabs"))).toBe(true);
		expect(updates.at(-1)).toEqual({ steering: ["use tabs"], followUp: [], liveSteered: 0 });
		expect(target.getQueuedMessages()).toMatchObject(updates.at(-1)!);
	});

	it("drops a claimed custom steer from queue_update once the transcript records it", async () => {
		const [firstCall, secondCall, prepare] = [hold(), hold(), hold()];
		const { target, updates } = create([
			firstCall.response,
			secondCall.response,
			{ content: ["answered follow-up"] },
		]);
		// Hold the steering preparation after its claim is installed and before it commits.
		const prepareQueued = target.agent.prepareQueuedMessages!;
		target.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			if (queue === "steering") await prepare.wait();
			return prepareQueued(messages, signal, queue);
		};
		const custom = (text: string) => ({
			customType: "q",
			content: text,
			display: true,
			attribution: "user" as const,
		});
		const running = target.prompt("start");

		await firstCall.reached;
		await target.promptCustomMessage(custom("STEER_CUSTOM"), { streamingBehavior: "steer" });
		firstCall.release();
		await prepare.reached;
		// The claim counts as pending input during preparation, never the transient empty queue before it.
		expect(target.getQueuedMessages()).toMatchObject({ steering: ["STEER_CUSTOM"], followUp: [], liveSteered: 0 });
		expect(target.getQueuedMessages()).toMatchObject(updates.at(-1)!);

		// A different queue arriving mid-preparation must not freeze the claimed steer into later snapshots.
		await target.promptCustomMessage(custom("FOLLOW_CUSTOM"), { streamingBehavior: "followUp" });
		expect(updates.at(-1)).toEqual({ steering: ["STEER_CUSTOM"], followUp: ["FOLLOW_CUSTOM"], liveSteered: 0 });

		const steerCleared = Promise.withResolvers<void>();
		target.subscribe(event => event.type === "queue_update" && !event.steering.length && steerCleared.resolve());
		prepare.release();
		await secondCall.reached;
		await steerCleared.promise;
		const steerRecorded = { steering: [], followUp: ["FOLLOW_CUSTOM"], liveSteered: 0 };
		expect(target.getQueuedMessages()).toMatchObject(steerRecorded);
		expect(updates.at(-1)).toEqual(steerRecorded);

		secondCall.release();
		await running;
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(updates.at(-1)).toEqual(EMPTY);
		const customs = target.sessionManager.getBranch().flatMap(e => (e.type === "custom_message" ? [e.content] : []));
		expect(customs).toEqual(["STEER_CUSTOM", "FOLLOW_CUSTOM"]);
	});

	it("keeps a delivered follow-up listed until the transcript records it", async () => {
		const { target } = create([{ content: ["turn one"] }, { content: ["turn two"] }], "all");
		const recorded = () =>
			target.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("later"));
		const recordedWhenUnlisted: boolean[] = [];
		target.subscribe(event => {
			if (event.type === "queue_update" && !event.followUp.includes("later")) recordedWhenUnlisted.push(recorded());
		});
		const request = hold();
		target.agent.addBeforeModelCallHook(async () => {
			if (target.agent.peekDeliveringMessages("followUp").length) await request.wait();
		});
		onFirstYield(target, () => target.followUp("later"));

		const running = target.prompt("hello");
		await request.reached;
		expect(recorded()).toBe(false);
		expect(target.getQueuedMessages()).toMatchObject({ steering: [], followUp: ["later"], liveSteered: 0 });
		request.release();
		await running;
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(recordedWhenUnlisted).toEqual([true]);
	});

	it("announces a queue change made while a foreground compaction had the session detached from its agent", async () => {
		const { session, parked, release } = await createParkedCompactionSession();
		const updates = recordUpdates(session);
		session.agent.followUp({ role: "user", content: "take me back", timestamp: Date.now() });
		expect(updates).toEqual([{ steering: [], followUp: ["take me back"], liveSteered: 0 }]);

		const compacting = session.compact();
		await parked;
		// Taken back the way the dequeue key does it, while the compaction has the session's queue listener off.
		expect(session.popLastQueuedMessage()).toMatchObject({ text: "take me back", queue: "followUp" });
		release();
		await compacting;

		expect(updates).toEqual([{ steering: [], followUp: ["take me back"], liveSteered: 0 }, EMPTY]);
	});

	it("announces the queue a new session dropped", async () => {
		const { target, updates } = create([]);
		target.agent.followUp({ role: "user", content: "left behind", timestamp: Date.now() });
		await target.newSession();

		expect(updates).toEqual([{ steering: [], followUp: ["left behind"], liveSteered: 0 }, EMPTY]);
	});

	it("announces nothing when a foreground compaction leaves the queue as it was", async () => {
		const { session, parked, release } = await createParkedCompactionSession();
		const updates = recordUpdates(session);
		const compacting = session.compact();
		await parked;
		release();
		await compacting;

		expect(updates).toEqual([]);
	});

	it("re-announces the queue at reconnect when a consumer read it while the session was detached, though it nets out unchanged", async () => {
		const { session, parked, release } = await createParkedCompactionSession();
		const updates = recordUpdates(session);
		const compacting = session.compact();
		await parked;
		session.agent.followUp({ role: "user", content: "comes and goes", timestamp: Date.now() });
		// What a collab host does when a guest joins mid-compaction: reads a queue the session never announced,
		// so a net-zero reconnect must still tell that reader what the queue settled on.
		expect(session.getQueuedMessageTexts().followUp).toEqual(["comes and goes"]);
		expect(session.popLastQueuedMessage()).toMatchObject({ text: "comes and goes", queue: "followUp" });
		release();
		await compacting;

		expect(updates).toEqual([EMPTY]);
	});

	it("announces nothing when a queue change during a foreground compaction nets out unchanged and nobody read it", async () => {
		const { session, parked, release } = await createParkedCompactionSession();
		const updates = recordUpdates(session);
		// A read while connected must not count: only one taken while detached can hold an unannounced queue.
		expect(session.getQueuedMessageTexts().followUp).toEqual([]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
		const compacting = session.compact();
		await parked;
		session.agent.followUp({ role: "user", content: "comes and goes", timestamp: Date.now() });
		expect(session.popLastQueuedMessage()).toMatchObject({ text: "comes and goes", queue: "followUp" });
		release();
		await compacting;

		expect(updates).toEqual([]);
	});

	it.each(["steering", "followUp"] as const)(
		"announces the withdrawal of the last message of a %s queue the session was handed with its agent",
		async queue => {
			const { session, updates } = sessionOverQueuedAgent(queue, "queued before the session");
			// What an RPC client's get_state lists before the withdrawal.
			expect(session.getQueuedMessages()[queue]).toEqual(["queued before the session"]);

			expect(session.popLastQueuedMessage()).toMatchObject({ text: "queued before the session", queue });

			expect(updates).toEqual([EMPTY]);
		},
	);

	it("announces nothing for a change that leaves the queue the session was handed with its agent as it was", async () => {
		const { session, updates } = sessionOverQueuedAgent("followUp", "queued before the session");
		// Tells the session's queue listener something changed, without changing what the queue lists.
		session.agent.clearSteeringQueue();

		expect(updates).toEqual([]);
		expect(session.getQueuedMessages().followUp).toEqual(["queued before the session"]);
	});
});
