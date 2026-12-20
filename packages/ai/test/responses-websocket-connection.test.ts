import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as requestDebug from "../src/utils/request-debug";
import {
	ResponsesWebSocketConnection,
	type ResponsesWebSocketConnectionOptions,
	ResponsesWebSocketTransportError,
} from "../src/providers/responses-websocket-connection";
import type { RawSseEvent } from "../src/types";

const connections: ResponsesWebSocketConnection[] = [];
let server: Bun.Server<undefined>;
let beforeUpgrade: (() => Promise<void>) | undefined;
let onMessage: (socket: Bun.ServerWebSocket<undefined>, frame: Record<string, unknown>) => void;
let upgrades: number;
let sent: Record<string, unknown>[];
let rejectedBody: string | ReadableStream<Uint8Array>;

beforeEach(() => {
	beforeUpgrade = undefined;
	upgrades = 0;
	sent = [];
	rejectedBody = "upgrade is not supported";
	onMessage = socket => socket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_1" } }));
	server = Bun.serve<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, server) {
			if (new URL(request.url).pathname === "/reject") {
				return new Response(rejectedBody, { status: 426, headers: { "x-upgrade-reason": "unsupported" } });
			}
			upgrades += 1;
			await beforeUpgrade?.();
			if (server.upgrade(request, { data: undefined })) return;
			return new Response("upgrade required", { status: 426 });
		},
		websocket: {
			message(socket, message) {
				const frame = JSON.parse(String(message)) as Record<string, unknown>;
				sent.push(frame);
				onMessage(socket, frame);
			},
		},
	});
});

afterEach(() => {
	for (const connection of connections.splice(0)) connection.close();
	vi.restoreAllMocks();
	server.stop(true);
});

function connection(options: Partial<ResponsesWebSocketConnectionOptions> = {}): ResponsesWebSocketConnection {
	const value = new ResponsesWebSocketConnection({
		url: `ws://127.0.0.1:${server.port}/responses`,
		headers: {},
		connectTimeoutMs: 1_000,
		maxIdleReuseMs: 30_000,
		messageQueueCapacity: 4096,
		...options,
	});
	connections.push(value);
	return value;
}

describe("Responses physical WebSocket channel", () => {
	it("lets an aborted handshake joiner leave without cancelling the owner", async () => {
		const entered = Promise.withResolvers<void>();
		const allowUpgrade = Promise.withResolvers<void>();
		beforeUpgrade = () => {
			entered.resolve();
			return allowUpgrade.promise;
		};
		const socket = connection();
		const owner = socket.connect();
		try {
			await entered.promise;
			const controller = new AbortController();
			const joining = socket.connect(controller.signal);
			const reason = new Error("joiner cancelled");
			controller.abort(reason);
			await expect(joining).rejects.toMatchObject({ reason: "aborted", phase: "connect", cause: reason });
			expect(socket.isConnecting()).toBe(true);
			expect(socket.hasActiveRequest()).toBe(false);
			allowUpgrade.resolve();
			await owner;
			expect(socket.isHealthyForReuse()).toBe(true);
			expect(upgrades).toBe(1);
		} finally {
			allowUpgrade.resolve();
			await owner.catch(() => {});
		}
	});

	it("settles every handshake waiter when the owner cancels and never reopens that channel", async () => {
		const entered = Promise.withResolvers<void>();
		const allowUpgrade = Promise.withResolvers<void>();
		beforeUpgrade = () => {
			entered.resolve();
			return allowUpgrade.promise;
		};
		const socket = connection();
		const controller = new AbortController();
		// Observe both rejections immediately: abort settles the owner and every
		// joiner in the same turn, before sequential rejection assertions resume.
		const owner = socket.connect(controller.signal).then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			await entered.promise;
			const joining = socket.connect().then(
				() => undefined,
				(error: unknown) => error,
			);
			const reason = new Error("owner cancelled");
			controller.abort(reason);
			expect(await owner).toBeInstanceOf(ResponsesWebSocketTransportError);
			expect(await owner).toMatchObject({ reason: "aborted", phase: "connect", cause: reason });
			expect(await joining).toMatchObject({ reason: "aborted", phase: "connect", cause: reason });
			socket.close();
			await expect(socket.connect()).rejects.toMatchObject({ reason: "aborted" });
			expect(socket.isOpen()).toBe(false);
			expect(socket.isConnecting()).toBe(false);
			expect(upgrades).toBe(1);
		} finally {
			allowUpgrade.resolve();
			await owner.catch(() => {});
		}
	});

	it("releases reader ownership when the ownership callback throws", async () => {
		const socket = connection();
		await socket.connect();
		const error = new Error("ownership hook failed");
		const failed = socket.streamRequest({ send: { type: "response.create" } }, {}, undefined, undefined, () => {
			throw error;
		});
		await expect(failed.next()).rejects.toBe(error);
		expect(socket.hasActiveRequest()).toBe(false);
		expect(sent).toHaveLength(0);
		const result = await Array.fromAsync(socket.streamRequest({ send: { type: "response.create" } }, {}));
		expect(result).toEqual([{ type: "response.completed", response: { id: "resp_1" } }]);
		expect(sent).toHaveLength(1);
	});

	it.each(["before iteration", "during request debug", "during response debug"] as const)(
		"refuses a withdrawn WebSocket payload %s and releases ownership for recovery",
		async phase => {
			using dir = TempDir.createSync("ws-dispatch-admission-");
			const open = fs.open;
			vi.spyOn(fs, "open").mockImplementation((file, flags, mode) =>
				open(typeof file === "string" && file.startsWith("rr-session-") ? dir.join(file) : file, flags, mode),
			);
			vi.spyOn(requestDebug, "isRequestDebugEnabled").mockReturnValue(phase !== "before iteration");
			const createSession = requestDebug.createRequestDebugSession;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(requestDebug, "createRequestDebugSession").mockImplementation(async payload => {
				const session = await createSession(payload);
				if (phase === "during request debug") {
					entered.resolve();
					await release.promise;
				} else {
					const openLog = session.openResponseLog.bind(session);
					vi.spyOn(session, "openResponseLog").mockImplementation(async (...args) => {
						const log = await openLog(...args);
						entered.resolve();
						await release.promise;
						return log;
					});
				}
				return session;
			});
			const socket = connection();
			await socket.connect();
			let withdrawn = false;
			const refusal = new RangeError("publication withdrawn");
			const admit = () => {
				if (withdrawn) throw refusal;
			};
			const reader = socket.streamRequest(
				{ send: { type: "response.create", instructions: "WITHDRAWN MEMORY" } },
				{},
				undefined,
				undefined,
				undefined,
				admit,
			);
			let pending: Promise<IteratorResult<Record<string, unknown>>> | undefined;
			try {
				if (phase === "before iteration") withdrawn = true;
				pending = reader.next();
				if (phase !== "before iteration") {
					await entered.promise;
					withdrawn = true;
				}
				release.resolve();
				const outcome = await pending.catch(error => error);
				expect(sent).toHaveLength(0);
				expect(outcome).toBe(refusal);
				expect(socket.hasActiveRequest()).toBe(false);
				expect(socket.isHealthyForReuse()).toBe(true);
				withdrawn = false;
				const recovered = socket.streamRequest(
					{ send: { type: "response.create", instructions: "RECOVERED MEMORY" } },
					{},
					undefined,
					undefined,
					undefined,
					admit,
				);
				const frames = await Array.fromAsync(recovered);
				expect(frames).toEqual([{ type: "response.completed", response: { id: "resp_1" } }]);
				expect(sent).toEqual([{ type: "response.create", instructions: "RECOVERED MEMORY" }]);
			} finally {
				release.resolve();
				await pending?.catch(() => {});
				await reader.return(undefined);
			}
		},
	);

	it("handles controls without a reader and receives queued successors without sending or draining them", async () => {
		const acknowledged = Promise.withResolvers<void>();
		const successorQueued = Promise.withResolvers<void>();
		onMessage = socket => {
			socket.send(JSON.stringify({ type: "response.steer.accepted" }));
			socket.send(JSON.stringify({ type: "response.steer.failed" }));
			socket.send(JSON.stringify({ type: "response.created", response: { id: "resp_successor" } }));
			socket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_successor" } }));
			socket.send(JSON.stringify({ type: "response.steer.pending" }));
		};
		const socket = connection({
			controlFrames: {
				consume(frame) {
					if (frame.type === "response.steer.accepted") {
						acknowledged.resolve();
						return true;
					}
					if (frame.type === "response.steer.failed") return new Error("late commit failure");
					if (frame.type === "response.steer.pending") {
						successorQueued.resolve();
						return true;
					}
					return false;
				},
				closed() {},
			},
		});
		await socket.connect();
		socket.sendControl({ type: "response.steer" });
		await acknowledged.promise;
		await successorQueued.promise;
		const result = await Array.fromAsync(socket.streamRequest({ receive: true }, {}));
		expect(result).toEqual([
			{ type: "response.created", response: { id: "resp_successor" } },
			{ type: "response.completed", response: { id: "resp_successor" } },
		]);
		expect(sent).toEqual([{ type: "response.steer" }]);
	});

	it("does not replace a queued terminal with an eager close when the consumer breaks", async () => {
		onMessage = socket => {
			socket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_1" } }));
			socket.close(1011, "after completion");
		};
		const socket = connection();
		await socket.connect();
		const result: Record<string, unknown>[] = [];
		for await (const frame of socket.streamRequest({ send: { type: "response.create" } }, {})) {
			result.push(frame);
			break;
		}
		expect(result).toEqual([{ type: "response.completed", response: { id: "resp_1" } }]);
		expect(socket.hasActiveRequest()).toBe(false);
	});

	it("wakes an active reader and controls exactly once when explicitly closed", async () => {
		const received = Promise.withResolvers<void>();
		onMessage = () => received.resolve();
		const closed: Error[] = [];
		const socket = connection({ controlFrames: { consume: () => false, closed: error => closed.push(error) } });
		await socket.connect();
		const reader = socket.streamRequest({ send: { type: "response.create" } }, {});
		const pending = reader.next();
		await received.promise;
		socket.close("session-reset");
		socket.close("again");
		await expect(pending).rejects.toMatchObject({
			reason: "closed",
			phase: "stream",
			message: "websocket closed (session-reset)",
		});
		expect(closed).toHaveLength(1);
		expect(socket.hasActiveRequest()).toBe(false);
	});

	it("rejects a second reader without sending or disturbing the owner", async () => {
		const received = Promise.withResolvers<Bun.ServerWebSocket<undefined>>();
		onMessage = socket => received.resolve(socket);
		const socket = connection();
		await socket.connect();
		const owner = socket.streamRequest({ send: { type: "response.create" } }, {});
		const pending = owner.next();
		const serverSocket = await received.promise;
		const contender = socket.streamRequest({ send: { type: "response.create" } }, {});
		await expect(contender.next()).rejects.toMatchObject({ reason: "busy", phase: "stream" });
		expect(socket.hasActiveRequest()).toBe(true);
		expect(sent).toHaveLength(1);
		serverSocket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_1" } }));
		expect((await pending).value).toEqual({ type: "response.completed", response: { id: "resp_1" } });
		await owner.return(undefined);
		expect(socket.hasActiveRequest()).toBe(false);
	});

	it("fails a request once its pings go unanswered past the pong timeout", async () => {
		// A peer that completes the handshake and then never answers anything, pings included.
		let upgraded = false;
		const silent = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket, data) {
					if (upgraded) return;
					const key = /sec-websocket-key: *(\S+)/i.exec(data.toString("latin1"))?.[1];
					if (!key) return;
					upgraded = true;
					const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
					socket.write(
						`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
					);
				},
			},
		});
		try {
			const socket = connection({
				url: `ws://127.0.0.1:${silent.port}/responses`,
				heartbeat: { intervalMs: 10, pongTimeoutMs: 40 },
			});
			await socket.connect();
			const reader = socket.streamRequest({ send: { type: "response.create" } }, {});
			await expect(reader.next()).rejects.toMatchObject({ reason: "pong-timeout" });
		} finally {
			silent.stop(true);
		}
	});

	it("reports first-event deadlines without closing or replaying the request", async () => {
		onMessage = () => {};
		const socket = connection();
		await socket.connect();
		const reader = socket.streamRequest({ send: { type: "response.create" } }, { firstEventTimeoutMs: 10 });
		await expect(reader.next()).rejects.toMatchObject({
			reason: "timeout",
			phase: "first-event",
			message: "timeout waiting for first websocket event (last event: none; last progress: none)",
		});
		expect(sent).toHaveLength(1);
		expect(socket.isOpen()).toBe(true);
		expect(socket.hasActiveRequest()).toBe(false);
	});

	it("reports rejected-upgrade metadata and releases a streaming rejection without consuming its body", async () => {
		const cancelled = Promise.withResolvers<void>();
		rejectedBody = new ReadableStream<Uint8Array>({
			start(controller) {
				// Leave the body unfinished: connect must not wait for its tail.
				controller.enqueue(new TextEncoder().encode("upgrade "));
			},
			cancel() {
				cancelled.resolve();
			},
		});
		const closed: Error[] = [];
		const socket = connection({
			url: `ws://127.0.0.1:${server.port}/reject`,
			inspectUpgradeResponse: true,
			controlFrames: { consume: () => false, closed: error => closed.push(error) },
		});
		const controller = new AbortController();
		let rejection: ResponsesWebSocketTransportError | undefined;
		try {
			await socket.connect(controller.signal);
			throw new Error("expected rejected upgrade");
		} catch (error) {
			expect(error).toBeInstanceOf(ResponsesWebSocketTransportError);
			if (!(error instanceof ResponsesWebSocketTransportError)) throw error;
			rejection = error;
			expect(error).toMatchObject({
				reason: "upgrade",
				phase: "connect",
				status: 426,
				message: "websocket upgrade rejected (HTTP 426)",
			});
			expect(error.headers?.get("x-upgrade-reason")).toBe("unsupported");
		}
		await cancelled.promise;
		controller.abort(new Error("consumer cancelled after rejection"));
		socket.close("released");
		socket.close("again");
		expect(socket.isOpen()).toBe(false);
		expect(socket.isConnecting()).toBe(false);
		expect(closed).toEqual([rejection]);
		expect(sent).toHaveLength(0);
		await expect(socket.connect()).rejects.toBe(rejection);
	});
});

describe("outbound raw-frame observer", () => {
	/** Records each payload the client socket is handed as `handoff <payload>`; with `failure`, the handoff throws it. */
	function recordHandoffs(events: string[], failure?: Error): void {
		const wireSend = WebSocket.prototype.send;
		vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
			events.push(`handoff ${String(data)}`);
			if (failure) throw failure;
			return wireSend.call(this, data);
		});
	}

	/** A raw-stream observer recording each outbound frame it is told of as `observer <payload>`, then running `then`. */
	function outboundObserver(events: string[], then?: () => void): (event: RawSseEvent) => void {
		return event => {
			if (!event.raw[0]?.startsWith(": ws →")) return;
			events.push(`observer ${event.data}`);
			then?.();
		};
	}

	const CREATE = '{"type":"response.create"}';
	const STEER = '{"type":"response.steer"}';

	// Failure mode: the outbound observer runs between the final admission and the socket handoff, so an observer that
	// closes the gate (clears memory, aborts) changes the state the admission just checked before the frame leaves.
	it("hands a payload frame to the socket before telling the observer, which then closes the admission gate", async () => {
		const events: string[] = [];
		recordHandoffs(events);
		const socket = connection();
		await socket.connect();
		let open = true;
		const refusal = new RangeError("admission gate closed");
		const admit = () => {
			events.push(`admit ${open ? "open" : "closed"}`);
			if (!open) throw refusal;
		};
		const observer = outboundObserver(events, () => {
			open = false;
		});
		const frames = await Array.fromAsync(
			socket.streamRequest({ send: { type: "response.create" } }, {}, undefined, observer, undefined, admit),
		);
		expect(events).toEqual(["admit open", `handoff ${CREATE}`, `observer ${CREATE}`]);
		expect(frames).toEqual([{ type: "response.completed", response: { id: "resp_1" } }]);
		// The next request's admission sees the gate the observer closed, and nothing more is sent.
		const next = socket.streamRequest(
			{ send: { type: "response.create" } },
			{},
			undefined,
			observer,
			undefined,
			admit,
		);
		await expect(next.next()).rejects.toBe(refusal);
		expect(events.at(-1)).toBe("admit closed");
		expect(sent).toEqual([{ type: "response.create" }]);
	});

	// Failure mode: a steer control frame is announced to the observer before the socket takes it, so the observer's
	// effects precede the frame on the wire.
	it("hands a steer control frame to the socket before telling the observer", async () => {
		const events: string[] = [];
		recordHandoffs(events);
		const created = Promise.withResolvers<void>();
		onMessage = (serverSocket, frame) => {
			if (frame.type === "response.create") created.resolve();
			else serverSocket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_1" } }));
		};
		const socket = connection();
		await socket.connect();
		const reader = socket.streamRequest(
			{ send: { type: "response.create" } },
			{},
			undefined,
			outboundObserver(events),
		);
		const first = reader.next();
		await created.promise;
		socket.sendControl({ type: "response.steer" });
		expect((await first).value).toEqual({ type: "response.completed", response: { id: "resp_1" } });
		await reader.return(undefined);
		expect(events).toEqual([`handoff ${CREATE}`, `observer ${CREATE}`, `handoff ${STEER}`, `observer ${STEER}`]);
		expect(sent).toEqual([{ type: "response.create" }, { type: "response.steer" }]);
	});

	// Failure mode: a frame the socket refused synchronously is announced to the observer as sent.
	it("tells the observer nothing of a frame whose socket handoff throws", async () => {
		const events: string[] = [];
		recordHandoffs(events, new Error("socket buffer full"));
		const socket = connection();
		await socket.connect();
		const reader = socket.streamRequest(
			{ send: { type: "response.create" } },
			{},
			undefined,
			outboundObserver(events),
		);
		const outcome = await reader.next().catch((error: unknown) => error);
		expect(events).toEqual([`handoff ${CREATE}`]);
		expect(outcome).toMatchObject({ reason: "send", message: "websocket send failed: socket buffer full" });
		expect(socket.hasActiveRequest()).toBe(false);
	});

	// Failure mode: moving the notification after the handoff drops it, repeats it, or tells it of a frame the request
	// did not send.
	it("tells the observer of each delivered request frame once", async () => {
		const notified: string[] = [];
		const observer = outboundObserver(notified);
		// Each response carries its own id: the channel skips a replayed frame of the previous response.
		onMessage = (serverSocket, frame) =>
			serverSocket.send(
				JSON.stringify({ type: "response.completed", response: { id: `resp_${String(frame.instructions)}` } }),
			);
		const socket = connection();
		await socket.connect();
		for (const instructions of ["first", "second"]) {
			const frames = await Array.fromAsync(
				socket.streamRequest({ send: { type: "response.create", instructions } }, {}, undefined, observer),
			);
			expect(frames).toEqual([{ type: "response.completed", response: { id: `resp_${instructions}` } }]);
		}
		expect(notified).toEqual([
			'observer {"type":"response.create","instructions":"first"}',
			'observer {"type":"response.create","instructions":"second"}',
		]);
		expect(sent).toEqual([
			{ type: "response.create", instructions: "first" },
			{ type: "response.create", instructions: "second" },
		]);
	});

	// Failure mode: an observer that throws on the outbound frame fails the request it observes.
	it("delivers a request whose outbound observer throws", async () => {
		const socket = connection();
		await socket.connect();
		const observer = (event: RawSseEvent) => {
			if (event.raw[0]?.startsWith(": ws →")) throw new Error("observer failed");
		};
		const frames = await Array.fromAsync(
			socket.streamRequest({ send: { type: "response.create" } }, {}, undefined, observer),
		);
		expect(frames).toEqual([{ type: "response.completed", response: { id: "resp_1" } }]);
		expect(sent).toEqual([{ type: "response.create" }]);
	});
});
