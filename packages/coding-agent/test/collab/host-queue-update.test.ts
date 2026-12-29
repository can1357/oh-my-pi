/**
 * Contract: the host's `state` frame (and the welcome's, which carries one) lists the steering and follow-up
 * messages waiting behind the running turn, so a guest sees what the host's terminal shows: a change reaches every
 * guest, a guest joining mid-queue starts from the current list, and the list encodes to no more than
 * MAX_QUEUED_MESSAGES_BYTES however many messages are queued and however long or empty their texts are. The host
 * reads the queue from its session once per change, not once per state update, and never shows a prompt the host's
 * own terminal took back during a foreground compaction after that compaction has ended.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { COLLAB_PROTO, type CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import {
	MAX_QUEUED_MESSAGES_BYTES,
	MAX_REPLICATED_PAYLOAD_BYTES,
	replicationByteLength,
} from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { hostContext, joinRawGuest, linkWriteToken, runDeferred, startHost } from "../helpers/tcodingagen21";
import { createParkedCompactionSession, createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";
import { CUT_MARKER, listsWereCut, type QueuedMessageLists, queueEncodingTo } from "./helpers/queued-messages";
import { waitFor } from "./helpers/throttled-host";

const EMPTY: QueuedMessageLists = { steering: [], followUp: [], liveSteered: 0 };

beforeEach(() => {
	installInMemoryRelay();
});

afterEach(async () => {
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
		await disposeTestSessions();
	}
});

/** The queue each welcome and `state` frame carried, in arrival order. */
const queues = (frames: CollabFrame[]) =>
	frames.flatMap(frame => (frame.t === "welcome" || frame.t === "state" ? [frame.state.queuedMessages] : []));

/**
 * A started host whose session holds the queue set by `setQueue` and forwards the events `emit` sends it. `reads`
 * counts the host's reads of the session's queue, `builds` the states it built.
 */
async function startQueueHost(initial: QueuedMessageLists) {
	let queue = initial;
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	let reads = 0;
	let builds = 0;
	const host = await startHost(
		hostContext({
			session: {
				subscribe: (next: (event: AgentSessionEvent) => void) => {
					listener = next;
					return () => {};
				},
				getQueuedMessageTexts: () => {
					reads++;
					return queue;
				},
				// The wire has no use for the rich text this builds, a copy of every queued paste.
				getQueuedMessages: () => {
					throw new Error("the host built rich-text chips for the wire");
				},
				// Every state the host builds reads this once.
				get queuedMessageCount() {
					builds++;
					return 0;
				},
			},
		}),
	);
	return {
		host,
		reads: () => reads,
		builds: () => builds,
		emit: (event: AgentSessionEvent) => listener?.(event),
		setQueue: (next: QueuedMessageLists) => {
			queue = next;
			listener?.({ type: "queue_update", ...next });
		},
	};
}

/** Join `link` as a guest that records every frame it receives. */
async function join(link: string, name: string): Promise<CollabFrame[]> {
	const frames: CollabFrame[] = [];
	await joinRawGuest(link, { name, onFrame: frame => frames.push(frame) });
	return frames;
}

/** The queue a guest that just joined was welcomed with. */
async function welcomedWith(link: string, name: string) {
	const frames = await join(link, name);
	await waitFor(() => queues(frames).length > 0, "the guest got no welcome");
	return { welcome: frames.find(frame => frame.t === "welcome"), queue: queues(frames)[0]! };
}

it("sends a changed queue to read-only and writer guests alike", async () => {
	const { host, setQueue } = await startQueueHost(EMPTY);
	const guests = [await join(host.viewLink, "viewer"), await join(host.link, "writer")];
	// The joins schedule a state broadcast of their own; once it has flushed, only the change can send the next.
	await waitFor(() => guests.every(frames => frames.some(frame => frame.t === "state")), "a guest got no state");

	const changed = { steering: ["stop that", "use bun"], followUp: ["then run tests"], liveSteered: 1 };
	setQueue(changed);
	await waitFor(
		() => guests.every(frames => queues(frames).at(-1)?.liveSteered === 1),
		"a guest never saw the change",
	);
	for (const frames of guests) expect(queues(frames).at(-1)).toEqual(changed);
});

it("gives a guest joining mid-queue the current queue in its welcome, and one joining an idle queue empty lists", async () => {
	const held = { steering: ["queued before join"], followUp: ["later"], liveSteered: 1 };
	const { host, setQueue } = await startQueueHost(held);

	expect((await welcomedWith(host.link, "early")).queue).toEqual(held);

	setQueue(EMPTY);
	expect((await welcomedWith(host.viewLink, "late")).queue).toEqual(EMPTY);
});

it("reads the session's queue once for state updates that do not touch it, and again after a queue_update", async () => {
	const { host, setQueue, emit, reads, builds } = await startQueueHost({
		steering: ["stays"],
		followUp: [],
		liveSteered: 0,
	});
	const guest = await join(host.link, "reader");
	// The welcome builds a state, and the join schedules a second one that finds nothing new to send; count from after it.
	await waitFor(() => builds() >= 2, "the join's own state update never ran");
	expect(reads()).toBe(1);

	// Each unrelated event schedules a state: the host builds it and finds nothing new to send.
	for (let i = 0; i < 3; i++) {
		const before = builds();
		emit({ type: "thinking_level_changed", thinkingLevel: undefined });
		await waitFor(() => builds() > before, "the host never built a state for the event");
	}
	expect(reads()).toBe(1);

	const changed = { steering: ["stays", "arrives"], followUp: [], liveSteered: 0 };
	setQueue(changed);
	await waitFor(() => queues(guest).at(-1)?.steering.length === 2, "the guest never saw the change");
	expect(queues(guest).at(-1)).toEqual(changed);
	expect(reads()).toBe(2);
});

it("clips a long pasted text to the wire limit and leaves a short one alone", async () => {
	const { host } = await startQueueHost({ steering: ["short", "x".repeat(100_000)], followUp: [], liveSteered: 0 });
	const { queue } = await welcomedWith(host.link, "reader");

	const [short, clipped = ""] = queue.steering;
	expect(short).toBe("short");
	expect(clipped.length).toBeLessThanOrEqual(4096);
	expect(clipped).toStartWith("xxxx");
	expect(clipped).toContain("chars elided");
});

it("cuts a queue too large for one frame, ending each cut list with how many entries it dropped", async () => {
	const pastes = Array.from({ length: 300 }, () => "x".repeat(10_000));
	const { host } = await startQueueHost({ steering: pastes, followUp: [...pastes], liveSteered: 250 });
	const { welcome, queue } = await welcomedWith(host.link, "reader");

	expect(replicationByteLength(welcome)).toBeLessThanOrEqual(MAX_REPLICATED_PAYLOAD_BYTES);
	expect(replicationByteLength(queue)).toBeLessThanOrEqual(MAX_QUEUED_MESSAGES_BYTES);
	expect(queue.steering.at(-1)).toMatch(CUT_MARKER);
	// Steering is served first and leaves no room for a follow-up text, only for the marker.
	expect(queue.followUp).toEqual([expect.stringMatching(CUT_MARKER)]);
	// Every steering entry kept was live-steered.
	expect(queue.liveSteered).toBe(queue.steering.length - 1);
});

it("cuts a queue of empty chips, which attachment-only prompts leave, instead of sending one entry for each", async () => {
	const empties = Array.from({ length: 100_000 }, () => "");
	const { host } = await startQueueHost({ steering: empties, followUp: [...empties], liveSteered: 0 });
	const { welcome, queue } = await welcomedWith(host.link, "reader");

	expect(replicationByteLength(welcome)).toBeLessThan(64 * 1024);
	expect(replicationByteLength(queue)).toBeLessThanOrEqual(MAX_QUEUED_MESSAGES_BYTES);
	expect(queue.steering.slice(0, -1).every(text => text === "")).toBe(true);
	expect(queue.steering.at(-1)).toMatch(CUT_MARKER);
	expect(queue.followUp).toEqual([expect.stringMatching(CUT_MARKER)]);
});

it("drops a prompt the host took back during a foreground compaction from the state after it and from later welcomes", async () => {
	const { session, sessionManager, parked, release } = await createParkedCompactionSession();
	const host = await startHost(hostContext({ session, sessionManager }));
	session.agent.followUp({ role: "user", content: "take me back", timestamp: Date.now() });
	const guest = await join(host.link, "reader");
	await waitFor(() => queues(guest).length > 0, "the guest got no welcome");
	expect(queues(guest).at(-1)).toEqual({ steering: [], followUp: ["take me back"], liveSteered: 0 });

	const compacting = session.compact();
	await parked;
	expect(session.popLastQueuedMessage()).toMatchObject({ text: "take me back", queue: "followUp" });
	const seen = guest.length;
	release();
	await compacting;
	await waitFor(
		() => guest.slice(seen).some(frame => frame.t === "state" && frame.state.isCompacting === false),
		"the guest never saw the compaction end",
	);

	expect(queues(guest).at(-1)).toEqual(EMPTY);
	expect((await welcomedWith(host.viewLink, "late")).queue).toEqual(EMPTY);
});

it("drops the last message of a queue the session was handed with its agent from the state once the host withdraws it", async () => {
	const { session, sessionManager } = createTestSession({
		prepareAgent: agent =>
			agent.followUp({ role: "user", content: "queued before the session", timestamp: Date.now() }),
	});
	const host = await startHost(hostContext({ session, sessionManager }));
	const guest = await join(host.link, "reader");
	await waitFor(() => queues(guest).length > 0, "the guest got no welcome");
	expect(queues(guest).at(-1)).toEqual({ steering: [], followUp: ["queued before the session"], liveSteered: 0 });

	expect(session.popLastQueuedMessage()).toMatchObject({ text: "queued before the session", queue: "followUp" });

	await waitFor(() => queues(guest).at(-1)?.followUp.length === 0, "the guest never saw the withdrawal");
	expect(queues(guest).at(-1)).toEqual(EMPTY);
	expect((await welcomedWith(host.viewLink, "late")).queue).toEqual(EMPTY);
});

it("drops a prompt a welcome sampled mid-compaction from the settled state and later welcomes, though the queue nets out unchanged", async () => {
	const { session, sessionManager, parked, release } = await createParkedCompactionSession();
	const host = await startHost(hostContext({ session, sessionManager }));

	const compacting = session.compact();
	await parked;
	// Enqueued while the compaction has the session's queue listener off: no queue_update announces it, and the
	// welcome of the first guest to join samples and caches a queue the session never emitted.
	session.agent.followUp({ role: "user", content: "sampled mid-compaction", timestamp: Date.now() });
	const guest = await join(host.link, "mid-compaction");
	await waitFor(() => queues(guest).length > 0, "the guest got no welcome");
	expect(queues(guest).at(-1)).toEqual({ steering: [], followUp: ["sampled mid-compaction"], liveSteered: 0 });

	expect(session.popLastQueuedMessage()).toMatchObject({ text: "sampled mid-compaction", queue: "followUp" });
	const seen = guest.length;
	release();
	await compacting;
	await waitFor(
		() => guest.slice(seen).some(frame => frame.t === "state" && frame.state.isCompacting === false),
		"the guest never saw the compaction end",
	);

	expect(queues(guest).at(-1)).toEqual(EMPTY);
	expect((await welcomedWith(host.viewLink, "after")).queue).toEqual(EMPTY);
	// A guest that asks for a fresh welcome (the resync path) starts from the empty queue too.
	const resyncing = await joinRawGuest(host.link, { name: "resync" });
	await resyncing.expect("welcome");
	resyncing.send({ t: "hello", proto: COLLAB_PROTO, name: "resync", writeToken: linkWriteToken(host.link) });
	expect((await resyncing.until("welcome")).state.queuedMessages).toEqual(EMPTY);
});

it("welcomes a guest with the empty queue after a compaction whose queue came and went with no guest attached", async () => {
	const { session, sessionManager, parked, release } = await createParkedCompactionSession();
	const host = await startHost(hostContext({ session, sessionManager }));
	const compacting = session.compact();
	await parked;
	session.agent.followUp({ role: "user", content: "never sampled", timestamp: Date.now() });
	expect(session.popLastQueuedMessage()).toMatchObject({ text: "never sampled", queue: "followUp" });
	release();
	await compacting;

	expect((await welcomedWith(host.link, "after")).queue).toEqual(EMPTY);
});

it("sends a queue that encodes to exactly the limit as it is, and cuts one a byte over", async () => {
	const exact = queueEncodingTo(MAX_QUEUED_MESSAGES_BYTES);
	const over = queueEncodingTo(MAX_QUEUED_MESSAGES_BYTES + 1);
	expect([replicationByteLength(exact), replicationByteLength(over)]).toEqual([
		MAX_QUEUED_MESSAGES_BYTES,
		MAX_QUEUED_MESSAGES_BYTES + 1,
	]);
	const { host, setQueue } = await startQueueHost(exact);

	expect((await welcomedWith(host.link, "at the limit")).queue).toEqual(exact);

	setQueue(over);
	const { queue } = await welcomedWith(host.viewLink, "over the limit");
	expect(queue).not.toEqual(over);
	expect(replicationByteLength(queue)).toBeLessThanOrEqual(MAX_QUEUED_MESSAGES_BYTES);
	expect(listsWereCut(queue)).toBe(true);
});
