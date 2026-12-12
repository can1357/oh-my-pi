/**
 * Contract: the host's send queue is shared, so one guest must not be able to
 * fill it and take the room down with it. A read-only viewer can queue host
 * work at will, and when the host uplink is backpressured that work accumulates.
 * Crossing the limit must cost the offending peer its own backlog, not end
 * sharing for everyone.
 */
import { afterEach, expect, it } from "bun:test";
import { COLLAB_PROTO } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { cleanupCollab, collabEnded, drainUntil, hostFixture, startHost } from "../helpers/ucodingagen12";
import { FakeWebSocket, installInMemoryRelay } from "./helpers/in-memory-relay";
import { instrumentRelay, makeSnapshot, waitFor } from "./helpers/throttled-host";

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
