import { heapStats } from "bun:jsc";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { generateRoomKey, importRoomKey, open, seal } from "../../src/collab/crypto";
import { type CollabFrame, packEnvelope, unpackEnvelope } from "../../src/collab/protocol";
import { CollabSocket } from "../../src/collab/relay-client";

const ORIGINAL_WEBSOCKET = globalThis.WebSocket;
const HIGH_WATER_MARK = 64 * 1024;
const DRAIN_RETRY_MS = 25;
/** `MAX_RETIRED_PEERS` in relay-client.ts. */
const RETIREMENT_CAP = 256;
/** `MAX_PEER_PENDING_SENDS` in relay-client.ts. */
const PEER_SHARE = 32;
const GREEDY = 1;
const MiB = 1024 * 1024;
/** `PENDING_SEND_OVERHEAD_BYTES` in relay-client.ts. */
const SEND_OVERHEAD = 1024;

let instances: BackpressuredWebSocket[] = [];
let initialBufferedAmount = 0;

class BackpressuredWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	binaryType = "arraybuffer";
	bufferedAmount = initialBufferedAmount;
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onopen: ((event: Event) => void) | null = null;
	readyState = BackpressuredWebSocket.CONNECTING;
	sent: Uint8Array[] = [];

	constructor(readonly url: string) {
		instances.push(this);
	}
	send(data: Uint8Array): void {
		this.sent.push(data);
		this.bufferedAmount += data.byteLength;
	}
	open(): void {
		this.readyState = BackpressuredWebSocket.OPEN;
		this.onopen?.(new Event("open"));
	}
	/** Reopen as a host the relay accepted: its first relay message confirms the provisional reclaim open. */
	openAccepted(): void {
		this.open();
		this.control({ t: "peer-joined", peer: 1 });
	}
	control(message: { t: string; peer: number }): void {
		this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
	}
	async deliver(key: CryptoKey, peer: number, name: string): Promise<void> {
		const sealed = await seal(key, { t: "hello", proto: 1, name } as CollabFrame);
		this.onmessage?.({ data: packEnvelope(peer, sealed).buffer } as MessageEvent);
	}
	targets(): (number | undefined)[] {
		return this.sent.map(bytes => unpackEnvelope(bytes)?.peerId);
	}
	addEventListener(): void {}
	ping(): void {}
	terminate(): void {
		this.readyState = BackpressuredWebSocket.CLOSED;
	}
	close(): void {
		if (this.readyState === BackpressuredWebSocket.CLOSED) return;
		this.readyState = BackpressuredWebSocket.CLOSED;
		this.onclose?.({ code: 1000, reason: "closed" } as CloseEvent);
	}
}

const sockets: CollabSocket[] = [];
const releases: (() => void)[] = [];

/**
 * A connected, opened socket over a transport starting at `buffered` bytes.
 * `real` seals with a genuine room key; otherwise encryption is stubbed to 4 bytes.
 */
async function openSocket(
	opts: { role?: "host" | "guest"; buffered?: number; real?: boolean; stubEncrypt?: boolean; open?: boolean } = {},
) {
	instances = [];
	initialBufferedAmount = opts.buffered ?? HIGH_WATER_MARK;
	globalThis.WebSocket = BackpressuredWebSocket as unknown as typeof WebSocket;
	const key = opts.real ? await importRoomKey(generateRoomKey()) : ({} as CryptoKey);
	if (!opts.real && opts.stubEncrypt !== false) {
		vi.spyOn(crypto.subtle, "encrypt").mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer);
	}
	const socket = new CollabSocket({ wsUrl: "ws://localhost:8788/r/room", role: opts.role ?? "host", key });
	sockets.push(socket);
	const shed: number[] = [];
	const closes: { reason: string; willReconnect: boolean }[] = [];
	socket.onPeerOverload = peer => shed.push(peer);
	socket.onClose = (reason, willReconnect) => closes.push({ reason, willReconnect });
	socket.connect();
	const ws = instances[0]!;
	if (opts.open !== false) ws.open();
	return { socket, ws, key, shed, closes };
}

async function waitUntil(predicate: () => boolean, message: string): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message);
		await Bun.sleep(2);
	}
}

/** Drain the transport by hand until `done` holds or 3 s pass. */
async function pump(ws: BackpressuredWebSocket, done: () => boolean, intervalMs = 20): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline && !done()) {
		ws.bufferedAmount = 0;
		await Bun.sleep(intervalMs);
	}
}

/**
 * Flush microtasks until {@link done} holds. Fake timers make a real wait
 * impossible, and a fixed number of turns guesses at the sealing pipeline's depth.
 */
async function flushUntil(done: () => boolean, message: string): Promise<void> {
	for (let turn = 0; turn < 200; turn++) {
		if (done()) return;
		await Promise.resolve();
	}
	throw new Error(message);
}

/** Turns to let a frame appear that should not; a negative can only be bounded. */
async function settleTurns(turns = 20): Promise<void> {
	for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

/** Hold the first decryption until `gate` resolves; `fail` makes every decryption throw. */
function gateDecrypt(fail = false) {
	const gate = Promise.withResolvers<void>();
	let gated = false;
	const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
	const decrypt = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
		if (!gated) {
			gated = true;
			await gate.promise;
		}
		if (fail) throw new Error("bad key");
		return realDecrypt(...args);
	});
	releases.push(gate.resolve);
	return { gate, began: () => waitUntil(() => decrypt.mock.calls.length > 0, "decryption never began") };
}

/** A one-frame welcome batch: what the newcomer reservation is actually reserved for. */
function welcomeBatch(message: string): Iterable<CollabFrame> {
	return [{ t: "error", message }] as CollabFrame[];
}

function* snapshotChunks(count: number, bytes: number, onYield = () => {}): Generator<CollabFrame> {
	for (let i = 0; i < count; i++) {
		onYield();
		yield {
			t: "snapshot-chunk",
			entries: [
				{
					type: "message",
					id: `e${i}`,
					parentId: null,
					timestamp: "2026-09-08T00:00:00Z",
					message: { role: "user", content: "x".repeat(bytes), timestamp: 0 },
				},
			],
			final: i === count - 1,
		};
	}
}

afterEach(() => {
	for (const release of releases.splice(0)) release();
	for (const socket of sockets.splice(0)) socket.close();
	globalThis.WebSocket = ORIGINAL_WEBSOCKET;
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("CollabSocket send budget", () => {
	it("ends an overloaded connection explicitly instead of silently losing pending prompts", async () => {
		const { socket, ws, closes } = await openSocket({ role: "guest" });
		// Tiny frames: each entry's fixed overhead charge, not its payload, is what fills the budget.
		for (let i = 0; i < 20_000; i++) socket.send({ t: "prompt", text: `effect ${i}` });
		await waitUntil(() => closes.length > 0, "the overloaded socket never closed");
		expect(closes[0]!.willReconnect).toBe(false);
		expect(closes[0]!.reason).toContain("resync");
		expect(closes[0]!.reason).toContain("before retrying");
		expect(ws.sent).toEqual([]);
	});

	it("bounds pending bytes even when the frame count is small", async () => {
		const { socket, closes } = await openSocket({ role: "guest" });
		const text = "x".repeat(9 * MiB);
		// The first entry rides the empty-queue exemption; the next two exceed the budget.
		socket.send({ t: "prompt", text });
		socket.send({ t: "prompt", text });
		expect(closes).toEqual([]);
		socket.send({ t: "prompt", text });
		expect(closes[0]?.reason).toContain("backlog exceeded");
		expect(socket.isOpen).toBe(false);
	});

	it("sheds targeted backlog before a broadcast is allowed to kill the socket", async () => {
		const { socket, ws, shed, closes } = await openSocket();
		// 16 guests × 32 frames of 64 KiB: the first eight fill the byte budget with targeted work.
		const filler = "x".repeat(64 * 1024);
		for (let peer = 1; peer <= 16; peer++) {
			for (let i = 0; i < 32; i++) socket.send({ t: "error", message: `p${peer}-${i}${filler}` }, peer);
		}
		for (let i = 0; i < 8; i++) socket.send({ t: "bye", reason: `broadcast ${i}${filler}` });
		await pump(ws, () => ws.targets().includes(0));
		expect(closes).toEqual([]);
		expect(socket.isOpen).toBe(true);
		// Peers 1-8 never exceeded their share: shedding them is the heaviest-backlog fallback.
		expect(shed.some(peer => peer <= 8)).toBe(true);
		expect(ws.targets()).toContain(0);
	});

	it("sheds a peer whose draining snapshot holds the head instead of ending the room", async () => {
		const { socket, shed, closes } = await openSocket();
		// The 16th 1 MiB broadcast behind the snapshot exceeds the budget, but fits once it is gone.
		expect(socket.sendBatch(welcomeBatch("snapshot"), GREEDY, 8 * MiB)).toBe(true);
		const big = "x".repeat(MiB);
		for (let i = 0; i < 16; i++) expect(socket.send({ t: "bye", reason: big })).toBe(true);
		await flushUntil(() => shed.length > 0, "the snapshot's peer was never shed");
		expect(shed).toEqual([GREEDY]);
		expect(closes).toEqual([]);
	});

	it("does not shed a below-budget snapshot for the live traffic queued behind it", async () => {
		const { socket, shed } = await openSocket({ stubEncrypt: false });
		expect(socket.sendBatch(welcomeBatch("joiner"), 5, 15 * MiB)).toBe(true);
		for (let i = 0; i < 4; i++) expect(socket.send({ t: "error", message: "x".repeat(MiB) })).toBe(true);
		await Promise.resolve();
		expect(shed).toEqual([]);
	});

	it("drops an incoming advisory rather than evicting a quota-abiding peer", async () => {
		const { socket, ws, shed } = await openSocket();
		// Eight peers inside their share fill the queue, leaving no advisory backlog to reclaim.
		for (let peer = 1; peer <= 8; peer++) {
			for (let i = 0; i < 32; i++) socket.send({ t: "error", message: `p${peer}-${i}` }, peer);
		}
		socket.broadcastAdvisory({
			t: "event",
			event: { type: "notice", level: "info", message: "someone said hello again" },
		} as CollabFrame);
		await Bun.sleep(30);
		expect(shed).toEqual([]);
		expect(socket.isOpen).toBe(true);
		await pump(ws, () => ws.sent.length >= 8 * 32);
		for (let peer = 1; peer <= 8; peer++) expect(ws.targets().filter(p => p === peer)).toHaveLength(32);
	}, 15_000);

	it("reports an advisory broadcast a replica broadcast displaced, once, and none it refused or wrote", async () => {
		const { socket, ws } = await openSocket();
		const dropped: string[] = [];
		const notice = (message: string) =>
			({ t: "event", event: { type: "notice", level: "info", message } }) as CollabFrame;
		const advise = (message: string) => socket.broadcastAdvisory(notice(message), () => dropped.push(message));
		// Each filler is charged exactly 1 MiB: fifteen fit beside the advisory, the sixteenth only once it is gone.
		const wrapper = Buffer.byteLength(JSON.stringify({ t: "error", message: "" }));
		const filler = { t: "error", message: "x".repeat(MiB - SEND_OVERHEAD - wrapper) } as CollabFrame;
		socket.send({ t: "error", message: "head" });
		expect(advise("displaced")).toBe(true);
		for (let i = 0; i < 15; i++) expect(socket.send(filler)).toBe(true);
		expect(dropped).toEqual([]);

		expect(socket.send(filler)).toBe(true);
		// Deferred: the owner's reaction cannot re-enter the admission that displaced the frame.
		expect(dropped).toEqual([]);
		await settleTurns();
		expect(dropped).toEqual(["displaced"]);
		expect(advise("refused")).toBe(false);
		await settleTurns();

		await pump(ws, () => ws.sent.length >= 17);
		expect(advise("written")).toBe(true);
		await pump(ws, () => ws.sent.length >= 18);
		expect(dropped).toEqual(["displaced"]);
		expect(socket.isOpen).toBe(true);
	}, 15_000);

	it("refuses an oversized welcome behind a replica broadcast, keeping a peer's already queued welcome", async () => {
		const { socket, ws, shed } = await openSocket();
		// What makes room for a join is the advisory classification, not being a broadcast: a `bye`
		// carries replica state, so the join is refused and the caller undoes its registration.
		socket.send({ t: "bye", reason: "the turn ended" });
		expect(socket.sendBatch(welcomeBatch("first welcome"), 5, 1024)).toBe(true);
		expect(socket.sendBatch(welcomeBatch("second welcome"), 5, 17 * MiB)).toBe(false);
		expect(socket.sendBatch(welcomeBatch("newcomer"), 6, 17 * MiB)).toBe(false);

		await pump(ws, () => ws.targets().includes(5));
		expect(ws.targets()).toContain(0);
		expect(ws.targets().filter(peer => peer === 5)).toHaveLength(1);
		expect(ws.targets()).not.toContain(6);
		expect(shed).toEqual([]);
		expect(socket.isOpen).toBe(true);
	}, 15_000);

	it("delivers a snapshot larger than the whole send budget into an empty queue", async () => {
		const { socket, ws, closes } = await openSocket({ buffered: 0, real: true });
		socket.sendBatch(snapshotChunks(3, 0), 7, 64 * MiB);
		await pump(ws, () => ws.sent.length >= 3, 10);
		expect(ws.sent).toHaveLength(3);
		expect(closes).toEqual([]);
	});

	it("delivers more than 256 lazy snapshot chunks in order before live traffic through a slow transport", async () => {
		const { socket, ws, key } = await openSocket({ real: true });
		let generated = 0;
		socket.sendBatch(
			snapshotChunks(300, 1024, () => generated++),
			7,
			0,
		);
		socket.send({ t: "bye", reason: "after snapshot" }, 7);
		await Bun.sleep(30);
		// A backpressured batch materializes exactly one chunk ahead of what it can send.
		expect(generated).toBe(1);
		await pump(ws, () => ws.sent.length >= 301, 30);
		const received: CollabFrame[] = [];
		for (const bytes of ws.sent) {
			const envelope = unpackEnvelope(bytes)!;
			expect(envelope.peerId).toBe(7);
			received.push(await open(key, envelope.payload));
		}
		const snapshot = received.filter(frame => frame.t === "snapshot-chunk");
		expect(snapshot.flatMap(frame => frame.entries.map(entry => entry.id))).toEqual(
			Array.from({ length: 300 }, (_, i) => `e${i}`),
		);
		expect(snapshot.filter(frame => frame.final)).toEqual([snapshot[299]!]);
		expect(received.at(-1)).toEqual({ t: "bye", reason: "after snapshot" });
	});

	it("keeps no flush bookkeeping for sends it refused behind a blocked head", async () => {
		const { socket } = await openSocket();
		// A snapshot stalled at the head keeps the broadcast behind it unprepared, so flush() stays pending.
		socket.sendBatch(welcomeBatch("stalled snapshot"), GREEDY, 0);
		expect(socket.send({ t: "error", message: "broadcast behind the snapshot" })).toBe(true);
		let settled = false;
		void socket.flush().then(() => {
			settled = true;
		});
		// Past its share the peer is shed, and every later frame for it is refused.
		for (let i = 0; i < PEER_SHARE; i++) socket.send({ t: "error", message: `reply ${i}` }, 2);
		Bun.gc(true);
		const before = heapStats().objectTypeCounts.Promise ?? 0;
		let refused = 0;
		for (let i = 0; i < 20_000; i++) {
			if (!socket.send({ t: "error", message: `refused ${i}` }, 2)) refused++;
		}
		Bun.gc(true);
		expect(refused).toBe(20_000);
		expect((heapStats().objectTypeCounts.Promise ?? 0) - before).toBeLessThan(1_000);
		expect(settled).toBe(false);
	});
});

describe("CollabSocket backpressure gate", () => {
	it("queues open-socket sends while bufferedAmount is above the high-water mark", async () => {
		vi.useFakeTimers();
		const { socket, ws } = await openSocket();
		socket.send({ t: "bye", reason: "slow relay" });
		await settleTurns();
		expect(ws.sent).toHaveLength(0);
		vi.advanceTimersByTime(DRAIN_RETRY_MS);
		await settleTurns();
		expect(ws.sent).toHaveLength(0);

		ws.bufferedAmount = 0;
		vi.advanceTimersByTime(DRAIN_RETRY_MS);
		await flushUntil(() => ws.sent.length === 1, "the queued frame never reached the drained transport");
	});

	it("drains reconnect backlog through the same backpressure gate", async () => {
		vi.useFakeTimers();
		const { socket, ws } = await openSocket({ open: false });
		socket.send({ t: "bye", reason: "queued while disconnected" });
		await settleTurns(5);
		expect(ws.sent).toHaveLength(0);

		ws.open();
		vi.advanceTimersByTime(DRAIN_RETRY_MS);
		await settleTurns(5);
		expect(ws.sent).toHaveLength(0);
		ws.bufferedAmount = 0;
		vi.advanceTimersByTime(DRAIN_RETRY_MS);
		await settleTurns(5);
		expect(ws.sent).toHaveLength(1);
	});

	it("hands a goodbye queued behind backpressure to the open socket when closing", async () => {
		vi.useFakeTimers();
		const { socket, ws } = await openSocket();
		// The host's stop sequence: send the goodbye, flush, close.
		socket.send({ t: "bye", reason: "session switched" });
		await socket.flush();
		expect(ws.sent).toHaveLength(0);
		socket.close();
		// Closing is terminal, so the queued goodbye goes out ahead of the close frame.
		expect(ws.sent).toHaveLength(1);
		expect(ws.readyState).toBe(BackpressuredWebSocket.CLOSED);
	});
});

describe("CollabSocket across connections", () => {
	it("discards a stale targeted batch across a transient reconnect", async () => {
		// Real sealing: the enveloped size must cross the high-water mark with the batch still queued.
		const { socket, ws: first } = await openSocket({ buffered: 0, real: true });
		let generated = 0;
		socket.sendBatch(
			snapshotChunks(60, 32 * 1024, () => generated++),
			7,
			0,
		);
		await waitUntil(() => first.bufferedAmount >= HIGH_WATER_MARK, "the transport never blocked");
		expect(generated).toBeLessThan(60);

		// Code 1000 is not fatal: the socket retries into a new room with reissued peer ids.
		const generatedAtDrop = generated;
		first.close();
		await waitUntil(() => instances.length > 1, "socket never retried after the transient drop");
		const second = instances[1]!;
		second.openAccepted();
		socket.send({ t: "error", message: "welcome stand-in for the new guest" }, 9);
		await pump(second, () => second.targets().includes(9));
		expect(second.targets()).toContain(9);
		// The stale batch must not resume: it would sit ahead of peer 9 forever.
		expect(second.targets()).not.toContain(7);
		expect(generated).toBe(generatedAtDrop);
	}, 15_000);

	it("serves a reissued peer id after a reconnect", async () => {
		const { socket, ws: first } = await openSocket({ buffered: 0 });
		first.control({ t: "peer-left", peer: 1 });
		expect(socket.isServing(1)).toBe(false);

		first.close();
		await waitUntil(() => instances.length > 1, "socket never retried after the transient drop");
		const second = instances[1]!;
		second.openAccepted();
		// The recreated room hands out ids from 1 again: a retirement must not outlive its connection.
		expect(socket.isServing(1)).toBe(true);
		socket.send({ t: "error", message: "welcome stand-in" }, 1);
		await pump(second, () => second.sent.length > 0);
		expect(second.targets()).toEqual([1]);
	}, 15_000);

	it("does not send a previous connection's frame after close during encryption", async () => {
		const release = Promise.withResolvers<ArrayBuffer>();
		const encrypt = vi
			.spyOn(crypto.subtle, "encrypt")
			.mockResolvedValue(new Uint8Array([5, 6, 7, 8]).buffer)
			.mockImplementationOnce(() => release.promise);
		const { socket, ws: first } = await openSocket({ role: "guest", buffered: 0, stubEncrypt: false });
		socket.send({ t: "prompt", text: "old command" });
		await settleTurns(5);
		expect(encrypt).toHaveBeenCalledTimes(1);
		socket.close();
		socket.connect();
		const second = instances[1]!;
		second.open();
		socket.send({ t: "prompt", text: "new command" });
		release.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
		await Bun.sleep(30);
		expect(first.sent).toEqual([]);
		expect(second.sent.map(bytes => Array.from(bytes.slice(-4)))).toEqual([[5, 6, 7, 8]]);
	});

	it("does not end a replacement connection over the previous one's bad frame", async () => {
		const { gate, began } = gateDecrypt(true);
		const { socket, ws: first, key, closes } = await openSocket({ buffered: 0, real: true });
		// A frame from this connection parks mid-decryption and will fail.
		await first.deliver(key, 1, "old");
		await began();
		first.close();
		await waitUntil(() => instances.length > 1, "socket never retried after the transient drop");
		instances[1]!.openAccepted();
		expect(closes.map(close => close.willReconnect)).toEqual([true]);

		// A bad frame from a connection that is over says nothing about the open one's key.
		gate.resolve();
		await Bun.sleep(20);
		expect(closes.filter(close => !close.willReconnect)).toEqual([]);
		expect(socket.isOpen).toBe(true);
	}, 15_000);
});

describe("CollabSocket peer retirement", () => {
	it("forgets the oldest retirements instead of growing for the room's lifetime", async () => {
		const { socket, ws } = await openSocket({ buffered: 0 });
		// A view-link client can connect and disconnect in a loop without ever saying hello.
		for (let peer = 1; peer <= 300; peer++) ws.control({ t: "peer-left", peer });
		// Eviction waits on each record's ordering obligation, which settles on the receive chain.
		await Bun.sleep(20);
		expect(socket.isServing(300)).toBe(false);
		expect(socket.isServing(290)).toBe(false);
		expect(socket.isServing(1)).toBe(true);
		expect(socket.isServing(20)).toBe(true);
	}, 15_000);

	it("keeps a retirement whose queued decryption has not settled", async () => {
		const { began } = gateDecrypt();
		const { socket, ws, key } = await openSocket({ buffered: 0, real: true });
		// Peer 1's hello is held mid-decryption, then peer 1 departs and churn passes the cap.
		await ws.deliver(key, 1, "flake");
		await began();
		for (let peer = 1; peer <= 301; peer++) ws.control({ t: "peer-left", peer });
		await Bun.sleep(20);
		// Otherwise the host would act on the hello as a live peer and register a ghost participant.
		expect(socket.isServing(1)).toBe(false);
	}, 15_000);

	it.each(["transient reconnect", "close and connect"])(
		"does not let an old room's retirement settle a record in the room after a %s",
		async how => {
			const { gate, began } = gateDecrypt();
			const { socket, ws: first, key } = await openSocket({ buffered: 0, real: true });
			// `CollabHost#handleFrame` rejects a frame whose sender the socket no longer serves.
			const dispatched: { peer: number; served: boolean }[] = [];
			socket.onFrame = (_frame, peer) => dispatched.push({ peer, served: socket.isServing(peer) });

			// Old room: peer 1's frame is held mid-decryption, so its departure's settlement queues behind it.
			await first.deliver(key, 1, "old");
			await began();
			first.control({ t: "peer-left", peer: 1 });
			if (how === "close and connect") {
				socket.close();
				socket.connect();
			} else {
				first.close();
				await waitUntil(() => instances.length > 1, "socket never retried after the transient drop");
			}
			const second = instances[1]!;
			second.open();

			// New room, same id, different client: it sends a frame and leaves, then churn passes the cap.
			await second.deliver(key, 1, "new");
			for (let peer = 1; peer <= RETIREMENT_CAP + 45; peer++) second.control({ t: "peer-left", peer });
			gate.resolve();
			await waitUntil(() => dispatched.length > 0, "the new room's frame was never dispatched");
			// The old room's frame is dropped at the reconnect; the new room's arrives with its departure known.
			expect(dispatched).toEqual([{ peer: 1, served: false }]);
		},
		15_000,
	);
});
