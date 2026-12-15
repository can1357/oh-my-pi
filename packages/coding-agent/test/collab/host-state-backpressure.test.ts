/**
 * Contract: a state change reaches every guest even when the host's backpressured send queue displaces the `state`
 * frame that carried it. The queue drops advisory frames, `state` among them, to make room for a replica-bearing
 * broadcast; a host that had counted the dropped frame as sent would leave a guest on the old state, a queue that
 * emptied included, until something else changed.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { defer, hostContext, joinRawGuest, runDeferred, startHost } from "../helpers/tcodingagen21";
import { type FakeWebSocket, installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";
import { HIGH_WATER_MARK, instrumentRelay, waitFor } from "./helpers/throttled-host";

const MiB = 1024 * 1024;
/** `PENDING_SEND_OVERHEAD_BYTES` in relay-client.ts. */
const SEND_OVERHEAD = 1024;

afterEach(async () => {
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
	}
});

/** Lift a throttled host socket's backpressure for good: every write drains at once. */
function unthrottle(ws: FakeWebSocket): void {
	const send = ws.send.bind(ws);
	ws.send = data => {
		send(data);
		ws.bufferedAmount = 0;
	};
	ws.bufferedAmount = 0;
}

it("resends the state a backpressured send queue displaced, so an idle guest sees the queue empty", async () => {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	let steering = ["stale prompt"];
	let builds = 0;
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	// The host's own transport, to put frames of known size in its send queue.
	const connect = CollabSocket.prototype.connect;
	let transport: CollabSocket | undefined;
	const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		return connect.call(this);
	});
	const host = await startHost(
		hostContext({
			session: {
				subscribe: (next: (event: AgentSessionEvent) => void) => {
					listener = next;
					return () => {};
				},
				getQueuedMessageTexts: () => ({ steering, followUp: [], liveSteered: 0 }),
				// Every state the host builds reads this once.
				get queuedMessageCount() {
					builds++;
					return 0;
				},
			},
		}),
	).finally(() => capture.mockRestore());
	if (!transport) throw new Error("host transport missing");
	const hostWs = probe.hostSocket();
	// A stop waits for a throttled queue to drain, so a test that fails first must not leave it throttled.
	defer(() => unthrottle(hostWs));

	const frames: CollabFrame[] = [];
	await joinRawGuest(host.link, { name: "guest", onFrame: frame => frames.push(frame) });
	const shown = () =>
		frames.flatMap(frame =>
			frame.t === "welcome" || frame.t === "state" ? [frame.state.queuedMessages?.steering] : [],
		);
	// The welcome builds a state, and the join schedules a second one that finds nothing new to send.
	await waitFor(() => builds >= 2 && shown().length > 0, "the guest was not welcomed");
	expect(shown().at(-1)).toEqual(["stale prompt"]);

	// Cross the high-water mark, then park a frame at the head of the send queue: it waits for the transport to
	// drain, and everything after it queues behind it.
	transport.send({ t: "error", message: "x".repeat(HIGH_WATER_MARK) });
	await waitFor(() => hostWs.bufferedAmount >= HIGH_WATER_MARK, "the host never reached the high-water mark");
	transport.send({ t: "error", message: "head" });

	// The queue empties while the transport is stalled: the state carrying that waits in the send queue.
	const advisory = spyOn(CollabSocket.prototype, "broadcastAdvisory");
	steering = [];
	listener?.({ type: "queue_update", steering, followUp: [], liveSteered: 0 });
	await waitFor(
		() => advisory.mock.calls.some(([frame]) => typeof frame !== "string" && frame.t === "state"),
		"the host never queued the emptied state",
	);
	advisory.mockRestore();

	// Each filler is charged exactly 1 MiB of the queue's 16 MiB budget: fifteen fit beside the queued state, the
	// sixteenth only once the state is gone, so admitting it displaces the state.
	const wrapper = Buffer.byteLength(JSON.stringify({ t: "error", message: "" }));
	const filler: CollabFrame = { t: "error", message: "x".repeat(MiB - SEND_OVERHEAD - wrapper) };
	for (let i = 0; i < 16; i++) expect(transport.send(filler)).toBe(true);

	// The transport drains. The host resends the state it learned was displaced, and the guest ends on it.
	unthrottle(hostWs);
	await waitFor(() => shown().at(-1)?.length === 0, "the guest never saw the emptied queue", 10_000);
	expect(shown().at(-1)).toEqual([]);
}, 20_000);
