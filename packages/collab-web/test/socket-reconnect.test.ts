import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import type { GuestClient } from "../src/lib/client";
import { importRoomKey, seal } from "../src/lib/codec";
import { COLLAB_PROTO, packEnvelope } from "../src/lib/link";
import { guestClient, TIMESTAMP } from "./helpers/Ucollabweb1";

const NativeWebSocket = globalThis.WebSocket;
const sockets: ScriptedWebSocket[] = [];
let client: GuestClient;

class ScriptedWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	readyState = ScriptedWebSocket.CONNECTING;
	onopen?: (event: Event) => void;
	onclose?: (event: CloseEvent) => void;
	onmessage?: (event: MessageEvent) => void;

	constructor() {
		sockets.push(this);
	}

	send(): void {}

	open(): void {
		this.readyState = ScriptedWebSocket.OPEN;
		this.onopen?.(new Event("open"));
	}

	close(code = 1000, reason = "closed"): void {
		if (this.readyState === ScriptedWebSocket.CLOSED) return;
		this.readyState = ScriptedWebSocket.CLOSED;
		this.onclose?.(new CloseEvent("close", { code, reason }));
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: ScriptedWebSocket });
	client = guestClient();
	client.connect();
	sockets[0]!.open();
});

afterEach(() => {
	client.close();
	sockets.length = 0;
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: NativeWebSocket });
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("stays reconnecting with backoff while a dropped host recreates the room", () => {
	const first = sockets[0]!;
	expect(client.getSnapshot().phase).toBe("waiting");
	first.onmessage?.(new MessageEvent("message", { data: '{"t":"room-closed"}' }));
	expect(client.getSnapshot().phase).not.toBe("ended");
	first.close(4001, "room closed");
	expect(client.getSnapshot().phase).toBe("reconnecting");

	vi.advanceTimersByTime(1_000);
	const retry = sockets[1]!;
	retry.open();
	retry.close(4004, "no such room");
	expect(client.getSnapshot().phase).toBe("reconnecting");
	vi.advanceTimersByTime(1_000);
	expect(sockets).toHaveLength(2);
	vi.advanceTimersByTime(1_000);
	sockets[2]!.open();
	expect(client.getSnapshot().phase).toBe("reconnecting");
});

it("returns to live when a restarted relay sees the guest before the host", async () => {
	const key = await importRoomKey(new Uint8Array(32));
	const welcome = async (socket: ScriptedWebSocket) => {
		const frame = await seal(key, {
			t: "welcome",
			proto: COLLAB_PROTO,
			state: { isStreaming: false, queuedMessageCount: 0, cwd: "/work", participants: [] },
			header: { type: "session", id: "s1", timestamp: TIMESTAMP, cwd: "/work" },
			agents: [],
			entryCount: 0,
		});
		const live = Promise.withResolvers<void>();
		const unsubscribe = client.subscribe(() => {
			if (client.getSnapshot().phase === "live") live.resolve();
		});
		socket.onmessage?.(new MessageEvent("message", { data: packEnvelope(0, frame) }));
		await live.promise;
		unsubscribe();
	};
	await welcome(sockets[0]!);
	sockets[0]!.close(1006, "");
	vi.advanceTimersByTime(1_000);
	sockets[1]!.open();
	sockets[1]!.close(4004, "no such room");
	expect(client.getSnapshot().phase).toBe("reconnecting");
	vi.advanceTimersByTime(2_000);
	sockets[2]!.open();
	await welcome(sockets[2]!);
	expect(client.getSnapshot().phase).toBe("live");
});

it("ends an initial join without retry when the room does not exist", () => {
	sockets[0]!.close(4004, "no such room");
	expect(client.getSnapshot()).toMatchObject({ phase: "ended", endedReason: "no such room" });
	vi.advanceTimersByTime(30_000);
	expect(sockets).toHaveLength(1);
});
