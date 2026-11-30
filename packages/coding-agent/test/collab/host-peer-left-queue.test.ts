/**
 * Contract: a guest that leaves must stop costing the room anything.
 *
 * The queue is shared and strictly FIFO, so a stale targeted batch parked at
 * its head makes every later frame — the next guest's welcome included — wait
 * for a retransmission at a retired peer id. And the relay's `peer-left`
 * control is dispatched synchronously while binary frames still decrypt, so a
 * `hello` that arrived *before* the departure can land *after* it.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import type { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { defer, joinRawGuest, runDeferred, startHost } from "../helpers/tcodingagen21";
import { FakeWebSocket, installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";
import {
	HIGH_WATER_MARK,
	type HostObservations,
	instrumentRelay,
	makeHostContext,
	makeSnapshot,
	type RelayProbe,
	type Snapshot,
	waitFor,
} from "./helpers/throttled-host";

afterEach(async () => {
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
	}
});

interface Room {
	host: CollabHost;
	probe: RelayProbe;
	seen: HostObservations;
	snapshot: Snapshot;
	joins(): number;
}

async function openRoom(throttle: boolean, prompted?: unknown[]): Promise<Room> {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle });
	const snapshot = makeSnapshot();
	const seen: HostObservations = { notices: [], participantCounts: [] };
	const ctx = makeHostContext(snapshot, seen);
	if (prompted) {
		spyOn(ctx.session, "promptCustomMessage").mockImplementation(async message => {
			prompted.push(message);
			return true;
		});
	}
	const host = await startHost(ctx);
	const joins = () => seen.notices.filter(notice => notice.includes("joined the collab session")).length;
	return { host, probe, seen, snapshot, joins };
}

it("discards a departed guest's queued snapshot instead of stalling the next guest's welcome", async () => {
	const { host, probe, seen, snapshot } = await openRoom(true);
	const hostWs = probe.hostSocket();

	const leaverChunks: CollabFrame[] = [];
	const leaverChunked = Promise.withResolvers<void>();
	const leaver = await joinRawGuest(host.viewLink, {
		onFrame: frame => {
			if (frame.t !== "snapshot-chunk") return;
			leaverChunks.push(frame);
			leaverChunked.resolve();
		},
	});
	await leaverChunked.promise;

	// Mid-snapshot: the first chunk is on the wire, the rest are still queued.
	expect(hostWs.bufferedAmount).toBeGreaterThanOrEqual(HIGH_WATER_MARK);
	expect(leaverChunks.some(frame => frame.t === "snapshot-chunk" && frame.final)).toBe(false);
	const leaverPeer = probe.targets.find(peer => peer !== 0);
	expect(leaverPeer).toBeGreaterThan(0);

	leaver.close();
	await waitFor(() => seen.notices.some(notice => notice.includes("left the collab session")), "guest never left");
	const queuedAtDeparture = probe.targets.length;

	const frames: CollabFrame[] = [];
	const done = Promise.withResolvers<void>();
	await joinRawGuest(host.viewLink, {
		onFrame: frame => {
			frames.push(frame);
			if (frame.t === "snapshot-chunk" && frame.final) done.resolve();
		},
	});
	const drain = setInterval(() => {
		hostWs.bufferedAmount = 0;
	}, 10);
	defer(() => clearInterval(drain));
	await done.promise;

	// Nothing addressed to the retired peer id may reach the wire afterwards.
	expect(probe.targets.slice(queuedAtDeparture)).not.toContain(leaverPeer);
	expect(frames.findIndex(frame => frame.t === "snapshot-chunk")).toBeGreaterThan(
		frames.findIndex(frame => frame.t === "welcome"),
	);
	expect(frames.flatMap(f => (f.t === "snapshot-chunk" ? f.entries.map(entry => entry.id) : []))).toEqual(
		snapshot.entries.map(entry => entry.id),
	);
}, 15_000);

it("settles an outstanding guest ask when the room is recreated and never re-poses it", async () => {
	const { host, probe, joins } = await openRoom(false);
	await joinRawGuest(host.link, { name: "answerer" });
	await waitFor(() => joins() >= 1, "host never handled the writable guest");

	// A bare await on the answer, the way ExtensionUIController does: no local race, no timeout.
	const asked = host.requestGuestUi({ kind: "select", title: "pick one", options: [{ label: "a" }, { label: "b" }] });
	if (!asked) throw new Error("host did not offer the ask to the writable guest");
	// The uplink drops: the relay destroys the room and closes the only guest that could answer.
	probe.hostSocket().close();
	await waitFor(() => probe.hostSocket().readyState === FakeWebSocket.OPEN, "host never reconnected", 8_000);
	expect(await Promise.race([asked, Bun.sleep(1_000).then(() => "still-waiting")])).toEqual({ kind: "unavailable" });

	const received: CollabFrame[] = [];
	await joinRawGuest(host.link, { name: "latecomer", onFrame: frame => received.push(frame) });
	await waitFor(() => joins() >= 2, "host never handled the latecomer");
	await Bun.sleep(100);
	expect(received.filter(frame => frame.t === "ui-request")).toEqual([]);
}, 30_000);

it("does not let a reissued peer id inherit write permission", async () => {
	const prompted: unknown[] = [];
	const { host, probe, seen, joins } = await openRoom(false, prompted);
	// A full-link guest takes the first peer id.
	const writer = await joinRawGuest(host.link, { name: "writer" });
	await waitFor(() => joins() >= 1, "host never handled the writable guest");
	expect(seen.participantCounts.at(-1)).toBe(2);

	// The room is recreated and ids restart at 1; keep the 4001-closed writer from racing back in.
	probe.hostSocket().close();
	writer.close();
	await waitFor(() => probe.hostSocket().readyState === FakeWebSocket.OPEN, "host never reconnected", 8_000);
	await Bun.sleep(50);

	// A view-link client takes the reissued id and, without ever saying hello, tries to drive the session.
	const view = parseCollabLink(host.viewLink);
	if ("error" in view) throw new Error(view.error);
	const viewer = new CollabSocket({ wsUrl: view.wsUrl, role: "guest", key: await importRoomKey(view.key) });
	defer(() => viewer.close());
	viewer.onOpen = () => viewer.send({ t: "prompt", text: "unauthenticated command" });
	viewer.connect();
	await Bun.sleep(200);

	expect(prompted).toEqual([]);
	expect(joins()).toBe(1);
}, 30_000);

it("ignores a hello that finishes decrypting after its sender's peer-left", async () => {
	// Hold the host's first decryption — the guest's hello — so the departure overtakes it.
	const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
	const held = Promise.withResolvers<void>();
	let holding = false;
	const decrypt = spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
		if (!holding) {
			holding = true;
			await held.promise;
		}
		return realDecrypt(...args);
	});
	defer(() => {
		held.resolve();
		decrypt.mockRestore();
	});
	const { host, probe, seen } = await openRoom(false);

	const flake = await joinRawGuest(host.viewLink, { name: "flake" });
	await waitFor(() => decrypt.mock.calls.length > 0, "host never started decrypting the hello");
	const statusUpdates = seen.participantCounts.length;
	flake.close();
	await waitFor(() => seen.participantCounts.length > statusUpdates, "host never processed the peer-left");
	held.resolve();
	await Bun.sleep(50);

	expect(seen.notices.filter(notice => notice.includes("joined the collab session"))).toEqual([]);
	// A ghost peer would show as a second participant and draw a whole snapshot.
	expect(Math.max(...seen.participantCounts)).toBe(1);
	expect(probe.targets.filter(peer => peer !== 0)).toEqual([]);
}, 15_000);
