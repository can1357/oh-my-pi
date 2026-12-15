/**
 * Contract: the host's `state` frame (and the welcome's, which carries one) lists the steering and follow-up
 * messages waiting behind the running turn, so a guest sees what the host's terminal shows: a change reaches every
 * guest, a guest joining mid-queue starts from the current list, a long pasted text arrives clipped, and a queue
 * too large for one frame is cut short.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { MAX_REPLICATED_PAYLOAD_BYTES } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { hostContext, joinRawGuest, runDeferred, startHost } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

type Queue = { steering: string[]; followUp: string[]; liveSteered: number };

const EMPTY: Queue = { steering: [], followUp: [], liveSteered: 0 };

beforeEach(() => {
	installInMemoryRelay();
});

afterEach(async () => {
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
	}
});

/** The queue each welcome and `state` frame carried, in arrival order. */
const queues = (frames: CollabFrame[]) =>
	frames.flatMap(frame => (frame.t === "welcome" || frame.t === "state" ? [frame.state.queuedMessages] : []));

/** A started host whose session holds the queue set by `setQueue` and forwards the events `emit` sends it. */
async function startQueueHost(initial: Queue) {
	let queue = initial;
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	const host = await startHost(
		hostContext({
			session: {
				subscribe: (next: (event: AgentSessionEvent) => void) => {
					listener = next;
					return () => {};
				},
				// The session's own snapshot also carries `richText`, which is not part of the wire state.
				getQueuedMessages: () => ({ ...queue, richText: { steering: [], followUp: [] } }),
			},
		}),
	);
	return {
		host,
		setQueue: (next: Queue) => {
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

	const early = await join(host.link, "early");
	await waitFor(() => queues(early).length > 0, "the guest got no welcome");
	expect(queues(early)[0]).toEqual(held);

	setQueue(EMPTY);
	const late = await join(host.viewLink, "late");
	await waitFor(() => queues(late).length > 0, "the guest got no welcome");
	expect(queues(late)[0]).toEqual(EMPTY);
});

it("clips a long pasted text to the wire limit and leaves a short one alone", async () => {
	const { host } = await startQueueHost({ steering: ["short", "x".repeat(100_000)], followUp: [], liveSteered: 0 });
	const guest = await join(host.link, "reader");
	await waitFor(() => queues(guest).length > 0, "the guest got no welcome");

	const [short, clipped = ""] = queues(guest)[0]?.steering ?? [];
	expect(short).toBe("short");
	expect(clipped.length).toBeLessThanOrEqual(4096);
	expect(clipped).toStartWith("xxxx");
	expect(clipped).toContain("chars elided");
});

it("cuts a queue too large for one frame, ending each cut list with how many entries it dropped", async () => {
	const pastes = Array.from({ length: 300 }, () => "x".repeat(10_000));
	const { host } = await startQueueHost({ steering: pastes, followUp: [...pastes], liveSteered: 250 });
	const guest = await join(host.link, "reader");
	await waitFor(() => queues(guest).length > 0, "the guest got no welcome");

	expect(Buffer.byteLength(JSON.stringify(guest.find(frame => frame.t === "welcome")))).toBeLessThanOrEqual(
		MAX_REPLICATED_PAYLOAD_BYTES,
	);
	const { steering = [], followUp = [], liveSteered = 0 } = queues(guest)[0] ?? {};
	const marker = /^…\[\d+ items elided for collab session\]$/;
	expect(steering.at(-1)).toMatch(marker);
	expect(followUp.at(-1)).toMatch(marker);
	expect(liveSteered).toBeLessThan(steering.length);
});
