/**
 * Contract: the host's send queue is shared, so one guest must not be able to
 * fill it and take the room down with it. A read-only viewer can queue host
 * work at will, and when the host uplink is backpressured that work accumulates.
 * Crossing the limit must cost the offending peer its own backlog, not end
 * sharing for everyone.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import { COLLAB_PROTO } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import type { ActiveTime } from "@oh-my-pi/pi-coding-agent/session/active-time-clock";
import { cleanupCollab, collabEnded, drainUntil, hostFixture, startHost } from "../helpers/ucodingagen12";
import { FakeWebSocket, installInMemoryRelay } from "./helpers/in-memory-relay";
import { HIGH_WATER_MARK, instrumentRelay, makeSnapshot, waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

/**
 * Kept under the 256-frame send buffer because the abuser's own socket queues
 * these synchronously: a larger burst would overflow the *guest's* queue and end
 * its own connection instead of exercising the host.
 */
const FLOOD = 200;

it("sheds a flooding guest's backlog instead of ending the room for everyone", async () => {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	const snapshot = makeSnapshot();
	const { ctx, seen } = hostFixture(snapshot);
	const { join } = await startHost(ctx);
	const hostWs = probe.hostSocket();

	// A well-behaved guest, mid-snapshot when the flood starts.
	const bystander = join("bystander");
	const chunks = () => bystander.frames.flatMap(frame => (frame.t === "snapshot-chunk" ? [frame] : []));
	await waitFor(() => chunks().length > 0, "the bystander never got a chunk");
	expect(chunks().some(chunk => chunk.final)).toBe(false);

	// The abuser holds a view-only link: hello first for a name, then a flood of
	// unresolvable transcript fetches, one targeted reply each, so its share keeps refilling.
	const abuser = join(undefined);
	abuser.socket.onOpen = () => {
		abuser.socket.send({ t: "hello", proto: COLLAB_PROTO, name: "abuser" });
		for (let i = 0; i < FLOOD; i++) {
			abuser.socket.send({ t: "fetch-transcript", reqId: i, agentId: "no-such-agent", fromByte: 0 });
		}
	};
	const shed = () => seen.notices.some(notice => notice.includes("fell too far behind"));
	await waitFor(() => shed() || collabEnded(seen).length > 0, "host never worked through the abusive flood");

	// The flood may cost the abuser its backlog; it must not cost anyone the room.
	expect(collabEnded(seen)).toEqual([]);
	expect(hostWs.readyState).toBe(FakeWebSocket.OPEN);
	await drainUntil(
		hostWs,
		() =>
			chunks().some(chunk => chunk.final) &&
			abuser.frames.some(frame => frame.t === "error" && frame.message.includes("rejoin to resync")),
		"bystander never completed its snapshot, or the shed guest was never told to rejoin",
		5_000,
	);
	expect(chunks().flatMap(chunk => chunk.entries.map(entry => entry.id))).toEqual(
		snapshot.entries.map(entry => entry.id),
	);
	expect(shed()).toBe(true);
	expect(hostWs.readyState).toBe(FakeWebSocket.OPEN);
}, 20_000);

it("tells a served peer it never welcomed to resync instead of rejecting it as read-only", async () => {
	installInMemoryRelay();
	const { join, writeToken } = await startHost(hostFixture(makeSnapshot()).ctx);
	// On the relay, never registered: the state a shed leaves a guest in.
	const guest = join(undefined);
	const opened = Promise.withResolvers<void>();
	guest.socket.onOpen = () => opened.resolve();
	await opened.promise;

	guest.socket.send({ t: "prompt", text: "hi" });
	await waitFor(() => guest.frames.some(frame => frame.t === "error"), "host never answered the unregistered peer");
	expect(guest.frames.find(frame => frame.t === "error")).toEqual({
		t: "error",
		message: expect.stringContaining("rejoin"),
		resync: true,
	});

	guest.socket.send({ t: "hello", proto: COLLAB_PROTO, name: "returning", writeToken });
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the resync hello was never welcomed");
}, 20_000);

it("sends the final idle state again when a backed-up queue drops the one it had admitted", async () => {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	const { ctx, seen, emit, append } = hostFixture();
	let activeTime: ActiveTime = { ms: 60_000, since: 1_000 };
	ctx.sessionManager.getActiveTime = () => activeTime;
	const { join } = await startHost(ctx);
	const hostWs = probe.hostSocket();
	const guest = join("guest");
	const states = () =>
		guest.frames.flatMap(frame => (frame.t === "state" || frame.t === "welcome" ? [frame.state.activeTime] : []));
	await drainUntil(hostWs, () => states().length > 0, "the guest never got a state");
	expect(states().at(-1)).toEqual({ ms: 60_000, since: 1_000 });

	// The uplink stalls, and the run ends behind it: its idle state is queued.
	hostWs.bufferedAmount = HIGH_WATER_MARK;
	const admitted: boolean[] = [];
	const broadcast = CollabSocket.prototype.broadcastAdvisory;
	const spied = spyOn(CollabSocket.prototype, "broadcastAdvisory").mockImplementation(function (
		this: CollabSocket,
		frame,
	) {
		const queued = broadcast.call(this, frame);
		if (typeof frame !== "string" && frame.t === "state") admitted.push(queued);
		return queued;
	});
	try {
		const text = (id: string, length: number) =>
			append({
				type: "message",
				id,
				parentId: null,
				timestamp: "2026-09-08T00:00:00Z",
				message: { role: "user", content: "x".repeat(length), timestamp: 0 },
			});
		text("head", 1);
		activeTime = { ms: 90_000 };
		emit({ type: "agent_end", messages: [] });
		await waitFor(() => admitted.length > 0, "the idle state was never queued");
		expect(admitted).toEqual([true]);
		// With this notice the entries exceed the queue's 16 MiB, without it they fit: only advisories go.
		emit({ type: "notice", level: "info", message: "n".repeat(900_000) });
		for (let i = 0; i < 16; i++) text(`e${i}`, 1_000_000);

		await drainUntil(
			hostWs,
			() => states().at(-1)?.since === undefined,
			"the guest counts on after the host stopped",
		);
		expect(states().at(-1)).toEqual({ ms: 90_000 });
		const notices = guest.frames.flatMap(frame =>
			frame.t === "event" && frame.event.type === "notice" ? [frame.event.message] : [],
		);
		expect(notices.filter(message => message.startsWith("nnn"))).toEqual([]);
		expect(collabEnded(seen)).toEqual([]);
		// Sent again once, not over and over.
		const sent = admitted.length;
		await Bun.sleep(300);
		expect(admitted).toHaveLength(sent);
	} finally {
		spied.mockRestore();
	}
}, 20_000);
