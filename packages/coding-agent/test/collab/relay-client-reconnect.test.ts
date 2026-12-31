import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { seal } from "../../src/collab/crypto";
import { packEnvelope } from "../../src/collab/protocol";
import {
	CollabSocket,
	HOST_RECLAIM_BACKOFF_MAX_MS,
	HOST_RECLAIM_CONFIRM_MS,
	HOST_RECLAIM_WINDOW_MS,
	RELAY_PING_INTERVAL_MS,
	RELAY_SILENCE_LIMIT_MS,
} from "../../src/collab/relay-client";

const NativeWebSocket = globalThis.WebSocket;
let instances: ScriptedWebSocket[] = [];

class ScriptedWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	binaryType = "arraybuffer";
	bufferedAmount = 0;
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onopen: ((event: Event) => void) | null = null;
	readyState = ScriptedWebSocket.CONNECTING;
	sent: unknown[] = [];
	/** Pong listeners; the scripted relay answers pings only when a test pongs. */
	pongListeners: Array<() => void> = [];
	pings = 0;

	constructor(readonly url: string) {
		instances.push(this);
	}
	send(data: unknown): void {
		this.sent.push(data);
	}
	open(): void {
		this.readyState = ScriptedWebSocket.OPEN;
		this.onopen?.(new Event("open"));
	}
	relayClose(code: number, reason: string): void {
		this.readyState = ScriptedWebSocket.CLOSED;
		this.onclose?.(new CloseEvent("close", { code, reason }));
	}
	addEventListener(type: string, listener: () => void): void {
		if (type === "pong") this.pongListeners.push(listener);
	}
	ping(): void {
		this.pings++;
	}
	pong(): void {
		for (const listener of this.pongListeners) listener();
	}
	terminate(): void {
		this.readyState = ScriptedWebSocket.CLOSED;
	}
	close(code = 1000, reason = "closed"): void {
		if (this.readyState !== ScriptedWebSocket.CLOSED) this.relayClose(code, reason);
	}
}

function ws(index: number): ScriptedWebSocket {
	const socket = instances[index];
	if (!socket) throw new Error(`WebSocket instance ${index} was not created`);
	return socket;
}

/** The relay completes the upgrade, then refuses a second host for the room. */
function refuseDuplicateHost(index: number): void {
	ws(index).open();
	ws(index).relayClose(4009, "a host is already connected for this room");
}

const sockets: CollabSocket[] = [];

/** A socket whose closes are recorded; jitter is pinned so backoff delays are exact. */
async function connect(role: "host" | "guest") {
	const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	const socket = new CollabSocket({ wsUrl: "ws://localhost:8788/r/transient-network-room", role, key });
	sockets.push(socket);
	const closes: Array<{ reason: string; willReconnect: boolean }> = [];
	socket.onClose = (reason, willReconnect) => closes.push({ reason, willReconnect });
	socket.connect();
	return { socket, key, closes, reconnects: () => closes.map(close => close.willReconnect) };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	instances = [];
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: ScriptedWebSocket });
});

afterEach(() => {
	for (const socket of sockets.splice(0)) socket.close();
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: NativeWebSocket });
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("CollabSocket guest room recovery", () => {
	it("retries a host-closed room and missing-room races until the host returns", async () => {
		const { socket, closes } = await connect("guest");
		ws(0).open();
		ws(0).relayClose(4001, "room closed");
		expect(closes).toEqual([{ reason: "room closed", willReconnect: true }]);

		vi.advanceTimersByTime(1_000);
		ws(1).open();
		ws(1).relayClose(4004, "no such room");
		expect(closes.at(-1)).toEqual({ reason: "no such room", willReconnect: true });
		vi.advanceTimersByTime(1_000);
		expect(instances).toHaveLength(2);
		vi.advanceTimersByTime(1_000);
		ws(2).open();
		expect(socket.isOpen).toBe(true);
	});

	it("retries a missing room after a relay crash, but not after an explicit new join", async () => {
		const { socket, key, reconnects } = await connect("guest");
		ws(0).open();
		const received = Promise.withResolvers<void>();
		socket.onFrame = () => received.resolve();
		const data = packEnvelope(0, await seal(key, { t: "error", message: "notice" }));
		ws(0).onmessage?.(new MessageEvent("message", { data }));
		await received.promise;

		ws(0).relayClose(1006, "");
		vi.advanceTimersByTime(1_000);
		ws(1).open();
		ws(1).relayClose(4004, "no such room");
		expect(reconnects()).toEqual([true, true]);
		vi.advanceTimersByTime(2_000);
		ws(2).open();
		expect(socket.isOpen).toBe(true);

		socket.close();
		socket.connect();
		ws(3).open();
		ws(3).relayClose(4004, "no such room");
		expect(reconnects().at(-1)).toBe(false);
	});

	it("keeps a missing room terminal on the initial join", async () => {
		const { closes } = await connect("guest");
		ws(0).open();
		ws(0).relayClose(4004, "no such room");
		expect(closes).toEqual([{ reason: "no such room", willReconnect: false }]);
		vi.advanceTimersByTime(30_000);
		expect(instances).toHaveLength(1);
	});
});

describe("CollabSocket host room recovery", () => {
	it("reclaims its room while the relay still holds the dropped connection", async () => {
		const { socket, reconnects } = await connect("host");
		ws(0).open();
		// The client sees its connection end before the relay retires it.
		ws(0).relayClose(1006, "Connection ended");
		// Refusals back off 1 s, 2 s, 4 s, then hold at the reclaim cap, even though each one opened first.
		for (const [index, delay] of [
			[1, 1_000],
			[2, 1_000],
			[3, 2_000],
			[4, 4_000],
			[5, HOST_RECLAIM_BACKOFF_MAX_MS],
			[6, HOST_RECLAIM_BACKOFF_MAX_MS],
		] as const) {
			vi.advanceTimersByTime(delay - 1);
			expect(instances).toHaveLength(index);
			vi.advanceTimersByTime(1);
			if (index < 6) refuseDuplicateHost(index);
		}
		ws(6).open();
		// Provisional until the relay has had its chance to refuse it.
		expect(socket.isOpen).toBe(false);
		vi.advanceTimersByTime(HOST_RECLAIM_CONFIRM_MS);
		expect(socket.isOpen).toBe(true);
		expect(reconnects()).toEqual([true, true, true, true, true, true]);
	});

	it("leaves the room and backlog alone for an open the relay then refuses", async () => {
		vi.spyOn(crypto.subtle, "encrypt").mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer);
		const { socket } = await connect("host");
		let opens = 0;
		let recreations = 0;
		socket.onOpen = () => opens++;
		socket.onRoomRecreated = () => recreations++;
		const flush = async () => {
			for (let i = 0; i < 10; i++) await Promise.resolve();
		};

		ws(0).open();
		ws(0).relayClose(1006, "Connection ended");
		// Broadcast backlog queued while the host is offline.
		socket.send({ t: "error", message: "backlog" });
		for (const index of [1, 2]) {
			vi.advanceTimersByTime(1_000);
			refuseDuplicateHost(index);
			await flush();
			expect(ws(index).sent).toEqual([]);
		}
		expect({ opens, recreations }).toEqual({ opens: 1, recreations: 0 });

		vi.advanceTimersByTime(2_000);
		ws(3).open();
		await flush();
		expect(ws(3).sent).toEqual([]);
		vi.advanceTimersByTime(HOST_RECLAIM_CONFIRM_MS);
		await flush();
		expect({ opens, recreations }).toEqual({ opens: 2, recreations: 1 });
		expect(ws(3).sent).toHaveLength(1);
	});

	it("confirms a reclaim on the relay's first message, resetting the room before dispatch", async () => {
		const { socket } = await connect("host");
		const events: string[] = [];
		socket.onOpen = () => events.push("open");
		socket.onRoomRecreated = () => events.push("recreated");
		socket.onControl = msg => events.push(msg.t);

		ws(0).open();
		ws(0).relayClose(1006, "Connection ended");
		vi.advanceTimersByTime(1_000);
		ws(1).open();
		expect(events).toEqual(["open"]);
		ws(1).onmessage?.(new MessageEvent("message", { data: JSON.stringify({ t: "peer-joined", peer: 1 }) }));
		expect(events).toEqual(["open", "recreated", "open", "peer-joined"]);
		expect(socket.isOpen).toBe(true);
	});

	it("treats a duplicate host as a conflict on first connect and once the reclaim window lapses", async () => {
		const first = await connect("host");
		refuseDuplicateHost(0);
		expect(first.reconnects()).toEqual([false]);
		vi.advanceTimersByTime(30_000);
		expect(instances).toHaveLength(1);

		const { reconnects } = await connect("host");
		ws(1).open();
		const droppedAt = Date.now();
		ws(1).relayClose(1006, "Connection ended");
		// Attempts land at the drop's 1 s retry, then the reclaim backoff (1, 2, 4 s, then the cap).
		// Every refusal before the window closes reconnects; the first past it is terminal.
		const offsets = [1_000, 2_000, 4_000, 8_000];
		while (offsets.at(-1)! < HOST_RECLAIM_WINDOW_MS) offsets.push(offsets.at(-1)! + HOST_RECLAIM_BACKOFF_MAX_MS);
		expect(offsets.at(-1)).toBe(153_000);
		for (const [i, offset] of offsets.entries()) {
			vi.advanceTimersByTime(droppedAt + offset - Date.now() - 1);
			expect(instances).toHaveLength(i + 2);
			vi.advanceTimersByTime(1);
			refuseDuplicateHost(i + 2);
		}
		expect(reconnects()).toEqual([true, ...offsets.map(offset => offset < HOST_RECLAIM_WINDOW_MS)]);
		vi.advanceTimersByTime(60_000);
		expect(instances).toHaveLength(offsets.length + 2);
	});
});

describe("CollabSocket silent connection", () => {
	it("keeps an idle connection whose relay answers pings", async () => {
		const { socket, closes } = await connect("host");
		ws(0).open();
		// Ten idle minutes: nothing is sent either way except pings and their pongs.
		for (let elapsed = 0; elapsed < 600_000; elapsed += RELAY_PING_INTERVAL_MS) {
			vi.advanceTimersByTime(RELAY_PING_INTERVAL_MS);
			ws(0).pong();
		}
		expect(ws(0).pings).toBe(600_000 / RELAY_PING_INTERVAL_MS);
		expect(closes).toEqual([]);
		expect(socket.isOpen).toBe(true);
		expect(instances).toHaveLength(1);
	});

	it("drops and reopens a connection that went silent without closing", async () => {
		const { socket, closes } = await connect("host");
		let recreated = 0;
		socket.onRoomRecreated = () => recreated++;
		ws(0).open();
		// The network drops: no pong, no close event, the socket still reads as open.
		vi.advanceTimersByTime(RELAY_SILENCE_LIMIT_MS);
		expect(closes).toEqual([]);
		vi.advanceTimersByTime(RELAY_PING_INTERVAL_MS);
		expect(closes).toEqual([{ reason: "relay stopped responding", willReconnect: true }]);
		expect(ws(0).readyState).toBe(ScriptedWebSocket.CLOSED);

		// The relay has retired the old socket, so the retry lands.
		vi.advanceTimersByTime(1_000);
		expect(instances).toHaveLength(2);
		ws(1).open();
		vi.advanceTimersByTime(HOST_RECLAIM_CONFIRM_MS);
		expect(socket.isOpen).toBe(true);
		expect(recreated).toBe(1);
	});
});
