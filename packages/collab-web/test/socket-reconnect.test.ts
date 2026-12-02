import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import type { GuestClient } from "../src/lib/client";
import { guestClient } from "./helpers/Ucollabweb1";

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

it("ends an initial join without retry when the room does not exist", () => {
	sockets[0]!.close(4004, "no such room");
	expect(client.getSnapshot()).toMatchObject({ phase: "ended", endedReason: "no such room" });
	vi.advanceTimersByTime(30_000);
	expect(sockets).toHaveLength(1);
});
