import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as zlib from "node:zlib";
import { AuthGatewayTunnel, type AuthGatewayTunnelLimits, AuthGatewayTunnelSocket } from "@oh-my-pi/pi-ai/auth-gateway";
import {
	decodeTunnelDelta,
	decodeTunnelDeltaAsync,
	decodeTunnelFrame,
	encodeTunnelDelta,
	encodeTunnelDeltaAsync,
	encodeTunnelFrame,
	TUNNEL_MIN_BUN_VERSION,
	TUNNEL_SUBPROTOCOL,
	type TunnelFrame,
	type TunnelHello,
	type TunnelRequestHeader,
	tunnelBodySum,
	tunnelRequestFrames,
} from "@oh-my-pi/pi-ai/providers/delta-tunnel-frame";
import { DeltaTunnelSession, DeltaTunnelSessions } from "@oh-my-pi/pi-ai/providers/delta-tunnel-session";
import { ResponsesWebSocketTransportError } from "@oh-my-pi/pi-ai/providers/responses-websocket-connection";
import { complete, completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { tunnelFetch } from "@oh-my-pi/pi-ai/utils/tunnel-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createInitialAssistantMessage } from "../src/providers/assistant-stream";
import { GW_TOKEN, startGateway } from "./helpers/tai7";
import { textEvents } from "./helpers/tai10-anthropic";
import { chatSse, responsesSse } from "./helpers/tai12";

const ENCODER = new TextEncoder();
// `tunnelFetch` stays on HTTP on Bun older than TUNNEL_MIN_BUN_VERSION (package engines still permit 1.4.4).
// Gate on the version floor rather than `tunnelZstdSupported()` so a probe regression on >= 1.4.5 still fails.
const tunnelUnsupported = Bun.semver.order(Bun.version, TUNNEL_MIN_BUN_VERSION) < 0;
const describeTunnel = describe.skipIf(tunnelUnsupported);
const itTunnel = it.skipIf(tunnelUnsupported);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let seed = 0x9e3779b9;
function random(): number {
	seed ^= seed << 13;
	seed ^= seed >>> 17;
	seed ^= seed << 5;
	return (seed >>> 0) / 0x1_0000_0000;
}
const between = (low: number, high: number) => Math.floor(low + random() * (high - low));
const WORDS =
	"anchor body cache delta frame gateway header index journal kernel lane marker node offset payload queue request stream token upstream vector window the of and to in is that for with as on by this be at from or an are not function return const await import export string number boolean".split(
		" ",
	);
function prose(length: number): string {
	let text = "";
	while (text.length < length) text += WORDS[between(0, WORDS.length)] + (random() < 0.1 ? ";\n\t" : " ");
	return text.slice(0, length);
}
/** Incompressible text, like a thinking signature or a base64 image. */
function opaque(length: number): string {
	const bytes = new Uint8Array(Math.ceil((length * 3) / 4));
	for (let index = 0; index < bytes.length; index++) bytes[index] = between(0, 256);
	return Buffer.from(bytes).toString("base64").slice(0, length);
}

interface Block {
	type: string;
	[key: string]: unknown;
}
interface Message {
	role: "user" | "assistant";
	content: Block[];
}
const SYSTEM = [{ type: "text", text: prose(12_000) }];
const TOOLS = Array.from({ length: 24 }, (_, index) => ({
	name: `tool_${index}`,
	description: prose(between(400, 1500)),
	input_schema: { type: "object", properties: { path: { type: "string", description: prose(120) } } },
}));

function assistantMessage(): Message {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: prose(between(300, 1500)), signature: opaque(between(600, 1400)) },
			{ type: "text", text: prose(between(80, 700)) },
			{
				type: "tool_use",
				id: `toolu_${opaque(22).replace(/[^A-Za-z0-9]/g, "A")}`,
				name: "tool_3",
				input: { path: prose(30) },
			},
		],
	};
}
function toolResult(call: Message, content: unknown): Message {
	const use = call.content.find(block => block.type === "tool_use");
	return { role: "user", content: [{ type: "tool_result", tool_use_id: use?.id, content }] };
}
/** cache_control on the two newest user messages, where the Anthropic client moves it every turn. */
function requestBody(messages: Message[]): string {
	const out = messages.map(message => ({ role: message.role, content: message.content.map(block => ({ ...block })) }));
	const users = out.flatMap((message, index) => (message.role === "user" ? [index] : []));
	for (const index of users.slice(-2)) {
		const content = out[index].content;
		content[content.length - 1].cache_control = { type: "ephemeral" };
	}
	return JSON.stringify({
		model: "claude-test",
		messages: out,
		max_tokens: 32_000,
		system: SYSTEM,
		tools: TOOLS,
		stream: true,
	});
}
/** The SSE a provider streams for `message`, in small deltas. */
function sseFor(message: Message): string[] {
	const events: string[] = [];
	const event = (name: string, data: unknown) => events.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
	event("message_start", { type: "message_start", message: { id: `msg_${opaque(16)}`, content: [] } });
	message.content.forEach((block, index) => {
		const text =
			typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
		for (let offset = 0; offset < text.length;) {
			const size = between(8, 40);
			event("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: { text: text.slice(offset, offset + size) },
			});
			offset += size;
		}
		if (typeof block.signature === "string") {
			event("content_block_delta", { type: "content_block_delta", index, delta: { signature: block.signature } });
		}
		if (block.type === "tool_use") {
			event("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: { partial_json: JSON.stringify(block.input) },
			});
		}
	});
	event("message_stop", { type: "message_stop" });
	return events;
}

interface Endpoint {
	url: string;
	/** Request bodies the provider route received, in order. */
	bodies: Uint8Array[];
	/** Headers of the routed requests. */
	headers: Headers[];
	/** Paths of the routed requests, query included. */
	paths: string[];
	/** Headers of the tunnel upgrade requests. */
	upgradeHeaders: Headers[];
	/** Replies the provider streams, one per request. */
	replies: string[][];
	httpCalls: number;
	upgrades: number;
	/** Bytes of every WebSocket message clients sent. */
	wsBytes: number;
	/** Abort signals of the routed requests. */
	signals: AbortSignal[];
	/** A reply to a request arriving while this is set stops after its first event until it resolves: keeps a turn in flight. */
	gate?: Promise<void>;
	/** Overrides turn admission when set; returning undefined simulates a revoked credential. */
	admit?: () => { release(): void } | undefined;
	tunnel: AuthGatewayTunnel;
	socket?: Bun.ServerWebSocket<AuthGatewayTunnelSocket>;
}

function aborted(signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal.aborted) resolve();
	else signal.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

/** A provider endpoint serving inference routes over HTTP and through the gateway's tunnel server. */
function startEndpoint(limits?: Partial<AuthGatewayTunnelLimits>, requests?: TunnelRequestHeader[]): Endpoint {
	const route = async (req: Request): Promise<Response> => {
		const gate = endpoint.gate;
		endpoint.bodies.push(new Uint8Array(await req.arrayBuffer()));
		endpoint.signals.push(req.signal);
		endpoint.headers.push(req.headers);
		const routedUrl = new URL(req.url);
		endpoint.paths.push(routedUrl.pathname + routedUrl.search);
		const events = endpoint.replies.shift() ?? ["event: message_stop\ndata: {}\n\n"];
		let emitted = 0;
		const stream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (emitted > 0 && gate) await gate;
				const next = events[emitted++];
				if (next === undefined) return controller.close();
				controller.enqueue(ENCODER.encode(next));
			},
		});
		return new Response(stream, { headers: { "content-type": "text/event-stream" } });
	};
	const tunnel = new AuthGatewayTunnel(
		route,
		["/v1/messages", "/v1/responses", "/v1/chat/completions", "/v1/pi/stream"],
		limits,
	);
	const handlers = tunnel.websocket;
	const server = Bun.serve<AuthGatewayTunnelSocket>({
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			...handlers,
			message: (ws, message) => {
				endpoint.socket = ws;
				endpoint.wsBytes += message.length;
				if (requests && typeof message !== "string") {
					const frame = decodeTunnelFrame(message);
					if (frame.type === "req") requests.push(frame.header);
				}
				return handlers.message?.(ws, message);
			},
		},
		fetch: (req, bunServer) => {
			const url = new URL(req.url);
			if (url.pathname === "/v1/tunnel") {
				endpoint.upgrades++;
				endpoint.upgradeHeaders.push(req.headers);
				const data = new AuthGatewayTunnelSocket({
					peer: "test",
					origin: url.origin,
					headers: { authorization: req.headers.get("authorization") ?? "none" },
					admit: () => (endpoint.admit ? endpoint.admit() : { release: () => {} }),
				});
				return bunServer.upgrade(req, { data, headers: { "Sec-WebSocket-Protocol": TUNNEL_SUBPROTOCOL } })
					? undefined
					: new Response("upgrade failed", { status: 400 });
			}
			endpoint.httpCalls++;
			return route(req);
		},
	});
	const endpoint: Endpoint = {
		url: `http://127.0.0.1:${server.port}`,
		bodies: [],
		headers: [],
		paths: [],
		upgradeHeaders: [],
		replies: [],
		httpCalls: 0,
		upgrades: 0,
		wsBytes: 0,
		signals: [],
		tunnel,
	};
	cleanups.push(() => {
		tunnel.close();
		return server.stop(true);
	});
	return endpoint;
}

/** A tunneled fetch with its own pool, targeting the tunnel of whichever origin a request names. */
function tunneled(base: FetchImpl = fetch): { fetch: FetchImpl; sessions: DeltaTunnelSessions } {
	const sessions = new DeltaTunnelSessions();
	cleanups.push(() => sessions.close());
	const byOrigin = new Map<string, FetchImpl>();
	const routed: FetchImpl = (input, init) => {
		const origin = new URL(input instanceof Request ? input.url : input).origin;
		let tunnel = byOrigin.get(origin);
		if (!tunnel) {
			tunnel = tunnelFetch(base, { url: `${origin}/v1/tunnel` }, sessions);
			byOrigin.set(origin, tunnel);
		}
		return tunnel(input, init);
	};
	return { fetch: routed, sessions };
}

function post(
	fetchImpl: FetchImpl,
	url: string,
	body: string,
	init?: { signal?: AbortSignal; session?: string; authorization?: string },
) {
	return fetchImpl(`${url}/v1/messages`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
			"x-session-id": init?.session ?? "session-1",
			authorization: init?.authorization ?? "Bearer test",
		},
		body,
		signal: init?.signal,
	});
}

describeTunnel("delta tunnel against the gateway tunnel server", () => {
	it("uploads at most 2% of the HTTP bytes over 60 turns and delivers identical bodies and responses", async () => {
		const endpoint = startEndpoint();
		const client = tunneled();
		const messages: Message[] = [{ role: "user", content: [{ type: "text", text: prose(900) }] }];
		const sent: string[] = [];
		let httpBytes = 0;
		for (let turn = 0; turn < 60; turn++) {
			const body = requestBody(messages);
			const reply = assistantMessage();
			const events = sseFor(reply);
			endpoint.replies.push([...events]);
			sent.push(body);
			httpBytes += Buffer.byteLength(body);
			const response = await post(client.fetch, endpoint.url, body);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/event-stream");
			expect(await response.text()).toBe(events.join(""));
			messages.push(reply, toolResult(reply, prose(between(1_500, 14_000))));
		}
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgrades).toBe(1);
		expect(endpoint.bodies.length).toBe(60);
		endpoint.bodies.forEach((received, index) => {
			expect(Buffer.from(received).equals(Buffer.from(sent[index]))).toBe(true);
		});
		// The last body alone is several hundred KB; the whole session's upload stays far below one of them.
		expect(Buffer.byteLength(sent[59])).toBeGreaterThan(400_000);
		expect(endpoint.wsBytes).toBe(client.sessions.wireRequestBytes);
		expect(endpoint.wsBytes).toBeLessThanOrEqual(httpBytes * 0.02);
	});

	it("pays only for the change when markers move, history is compacted, an image arrives or a turn is edited", async () => {
		const endpoint = startEndpoint();
		const client = tunneled();
		const messages: Message[] = [{ role: "user", content: [{ type: "text", text: prose(900) }] }];
		const turn = async (): Promise<{ wire: number; body: number }> => {
			const body = requestBody(messages);
			const reply = assistantMessage();
			endpoint.replies.push(sseFor(reply));
			const before = endpoint.wsBytes;
			const response = await post(client.fetch, endpoint.url, body);
			await response.arrayBuffer();
			expect(Buffer.from(endpoint.bodies.at(-1) ?? []).equals(Buffer.from(body))).toBe(true);
			messages.push(reply);
			return { wire: endpoint.wsBytes - before, body: Buffer.byteLength(body) };
		};
		const push = (content: unknown) => messages.push(toolResult(messages.at(-1) as Message, content));

		await turn();
		for (let index = 0; index < 8; index++) {
			push(prose(6_000));
			// Every one of these moves cache_control off two older messages.
			const moved = await turn();
			expect(moved.wire).toBeLessThan(moved.body * 0.05);
		}

		push([
			{ type: "text", text: "screenshot" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: opaque(300_000) } },
		]);
		const image = await turn();
		expect(image.wire).toBeGreaterThan(200_000);
		push(prose(2_000));
		const afterImage = await turn();
		expect(afterImage.wire).toBeLessThan(6_000);

		// An early user turn is rewritten: everything after it is reused from the anchor.
		messages[0] = { role: "user", content: [{ type: "text", text: prose(1_200) }] };
		push(prose(2_000));
		const edited = await turn();
		expect(edited.wire).toBeLessThan(8_000);

		// Compaction: a new summary replaces the history, the last four messages survive.
		const kept = messages.splice(-3);
		messages.length = 0;
		messages.push({ role: "user", content: [{ type: "text", text: `<summary>${prose(5_000)}</summary>` }] }, ...kept);
		push(prose(2_000));
		const compacted = await turn();
		expect(compacted.body).toBeGreaterThan(40_000);
		expect(compacted.wire).toBeLessThan(8_000);
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgrades).toBe(1);
	});

	it("cancels the routed request on abort, then reuses the socket and its anchor", async () => {
		const endpoint = startEndpoint();
		const client = tunneled();
		const body = requestBody([{ role: "user", content: [{ type: "text", text: prose(20_000) }] }]);
		endpoint.gate = Promise.withResolvers<void>().promise;
		endpoint.replies.push(["data: first\n\n", "data: never\n\n"]);
		const abort = new AbortController();
		const response = await post(client.fetch, endpoint.url, body, { signal: abort.signal });
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		expect(Buffer.from((await reader.read()).value ?? []).toString()).toBe("data: first\n\n");
		const full = endpoint.wsBytes;
		abort.abort(new Error("stop"));
		await expect(reader.read()).rejects.toThrow("stop");
		await aborted(endpoint.signals[0]);

		endpoint.gate = undefined;
		endpoint.replies.push(["data: again\n\n"]);
		// Sent while the cancelled turn is still ending: it waits for the socket instead of leaving the tunnel.
		const again = await post(client.fetch, endpoint.url, body);
		expect(await again.text()).toBe("data: again\n\n");
		expect(endpoint.upgrades).toBe(1);
		expect(endpoint.httpCalls).toBe(0);
		// The anchor outlived the cancelled turn: the identical body costs a few dozen bytes.
		expect(endpoint.wsBytes - full).toBeLessThan(full / 20);
	});

	it("waits for the session's previous response to end instead of leaving the tunnel, when its consumer stopped reading", async () => {
		const endpoint = startEndpoint();
		const client = tunneled();
		const body = requestBody([{ role: "user", content: [{ type: "text", text: prose(20_000) }] }]);
		const end = Promise.withResolvers<void>();
		endpoint.gate = end.promise;
		endpoint.replies.push(["data: terminal\n\n"]);
		const first = await post(client.fetch, endpoint.url, body);
		const reader = (first.body as ReadableStream<Uint8Array>).getReader();
		expect(Buffer.from((await reader.read()).value ?? []).toString()).toBe("data: terminal\n\n");
		// The consumer is done with the turn here: it neither reads on nor cancels.
		const full = client.sessions.wireRequestBytes;

		endpoint.gate = undefined;
		endpoint.replies.push(["data: next\n\n"]);
		const next = post(client.fetch, endpoint.url, body);
		await new Promise(resolve => setImmediate(resolve));
		end.resolve();
		expect(await (await next).text()).toBe("data: next\n\n");
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgrades).toBe(1);
		expect(client.sessions.wireRequestBytes - full).toBeLessThan(400);
	});

	it("sends a turn over HTTP once the previous response has stayed open past the bound", async () => {
		const endpoint = startEndpoint();
		// A real timer: the bound itself is what this covers, shortened from 3 s.
		const sessions = new DeltaTunnelSessions(30);
		cleanups.push(() => sessions.close());
		const fetchImpl = tunnelFetch(fetch, { url: `${endpoint.url}/v1/tunnel` }, sessions);
		endpoint.gate = Promise.withResolvers<void>().promise;
		endpoint.replies.push(["data: streaming\n\n", "data: never\n\n"]);
		const streaming = await post(fetchImpl, endpoint.url, "{}");
		const reader = (streaming.body as ReadableStream<Uint8Array>).getReader();
		expect(Buffer.from((await reader.read()).value ?? []).toString()).toBe("data: streaming\n\n");

		endpoint.gate = undefined;
		endpoint.replies.push(["data: over http\n\n"]);
		const concurrent = await post(fetchImpl, endpoint.url, "{}");
		expect(await concurrent.text()).toBe("data: over http\n\n");
		expect(endpoint.httpCalls).toBe(1);
		expect(endpoint.upgrades).toBe(1);
	});

	it("sends a request unrelated to the turn in flight over HTTP at once, without the busy wait", async () => {
		const endpoint = startEndpoint();
		const client = tunneled();
		endpoint.gate = Promise.withResolvers<void>().promise;
		endpoint.replies.push(["data: streaming\n\n", "data: never\n\n"]);
		const body = requestBody([{ role: "user", content: [{ type: "text", text: prose(20_000) }] }]);
		const streaming = await post(client.fetch, endpoint.url, body);
		await (streaming.body as ReadableStream<Uint8Array>).getReader().read();

		endpoint.gate = undefined;
		endpoint.replies.push(["data: title\n\n"]);
		const started = Date.now();
		const title = await post(client.fetch, endpoint.url, JSON.stringify({ title: prose(200) }));
		expect(await title.text()).toBe("data: title\n\n");
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(endpoint.httpCalls).toBe(1);
		expect(endpoint.upgrades).toBe(1);
	});

	it("stops waiting for the previous response when the waiting request is aborted", async () => {
		const endpoint = startEndpoint();
		const client = tunneled();
		endpoint.gate = Promise.withResolvers<void>().promise;
		endpoint.replies.push(["data: streaming\n\n", "data: never\n\n"]);
		const streaming = await post(client.fetch, endpoint.url, "{}");
		const reader = (streaming.body as ReadableStream<Uint8Array>).getReader();
		await reader.read();

		const abort = new AbortController();
		const waiting = post(client.fetch, endpoint.url, "{}", { signal: abort.signal });
		abort.abort(new Error("gave up"));
		await expect(waiting).rejects.toThrow("gave up");
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.bodies.length).toBe(1);
	});
});

function gateZstd(method: "zstdCompress" | "zstdDecompress") {
	type Codec = (input: zlib.InputType, options: zlib.ZstdOptions, callback: zlib.CompressCallback) => void;
	const codecs: Record<typeof method, Codec> = zlib;
	const original = codecs[method];
	const pending = Promise.withResolvers<zlib.ZstdOptions>();
	const gate = Promise.withResolvers<Error | void>();
	const spy = spyOn(codecs, method).mockImplementation((input, options, callback) => {
		original(input, options, (error, result) => {
			pending.resolve(options);
			void gate.promise.then(forced => callback(forced instanceof Error ? forced : error, result));
		});
	});
	cleanups.push(() => {
		spy.mockRestore();
		gate.resolve();
	});
	return { pending: pending.promise, release: gate.resolve, spy };
}

/** A raw tunnel client, for driving a server frame by frame. */
async function rawClient(url: string): Promise<{
	socket: WebSocket;
	send(frame: TunnelFrame): void;
	next(): Promise<TunnelFrame>;
	closed: Promise<number>;
}> {
	const socket = new WebSocket(`${url.replace("http", "ws")}/v1/tunnel`, { protocols: [TUNNEL_SUBPROTOCOL] } as never);
	socket.binaryType = "arraybuffer";
	const frames: TunnelFrame[] = [];
	let waiter: (() => void) | undefined;
	const closed = Promise.withResolvers<number>();
	const opened = Promise.withResolvers<void>();
	socket.onopen = () => opened.resolve();
	socket.onerror = () => opened.reject(new Error("socket error"));
	socket.onmessage = event => {
		frames.push(decodeTunnelFrame(new Uint8Array(event.data as ArrayBuffer)));
		waiter?.();
	};
	socket.onclose = event => {
		closed.resolve(event.code);
		waiter?.();
	};
	await opened.promise;
	cleanups.push(() => socket.close());
	return {
		socket,
		send: frame => socket.send(encodeTunnelFrame(frame)),
		next: async () => {
			while (frames.length === 0) {
				if (socket.readyState !== WebSocket.OPEN) throw new Error("socket closed");
				const { promise, resolve } = Promise.withResolvers<void>();
				waiter = resolve;
				await promise;
			}
			return frames.shift() as TunnelFrame;
		},
		closed: closed.promise,
	};
}

function requestFrames(
	seq: number,
	body: string,
	anchor?: { seq: number; body: string },
	edit?: (header: Omit<TunnelRequestHeader, "plen">) => void,
): TunnelFrame[] {
	const bytes = ENCODER.encode(body);
	const { base, keep, payload } = encodeTunnelDelta(
		bytes,
		anchor && { seq: anchor.seq, body: ENCODER.encode(anchor.body), resp: new Uint8Array(0) },
	);
	const header = { path: "/v1/messages", h: {}, base, keep, len: bytes.length, sum: tunnelBodySum(bytes) };
	edit?.(header);
	return tunnelRequestFrames(seq, header, payload, 262_144);
}

describe("gateway tunnel server", () => {
	for (const outcome of ["success", "bad_delta"]) {
		it(`finishes a pending decode before closing for drain: ${outcome}`, async () => {
			const endpoint = startEndpoint();
			endpoint.replies.push(["data: one\n\n"]);
			const client = await rawClient(endpoint.url);
			await client.next();
			const decode = gateZstd("zstdDecompress");
			const body = '{"prompt":"hello"}';
			for (const frame of requestFrames(1, body, undefined, header => {
				if (outcome === "bad_delta") header.sum = tunnelBodySum(ENCODER.encode("{}"));
			})) {
				client.send(frame);
			}
			await decode.pending;
			endpoint.tunnel.drain();
			expect(await client.next()).toMatchObject({ type: "goaway", reason: "drain" });
			decode.release();
			if (outcome === "success") {
				expect(await client.next()).toMatchObject({ type: "res_head", seq: 1, status: 200 });
				expect(await client.next()).toMatchObject({ type: "res_data", seq: 1 });
				expect(await client.next()).toMatchObject({ type: "res_end", seq: 1, complete: true });
				expect(endpoint.bodies).toEqual([ENCODER.encode(body)]);
			} else {
				expect(await client.next()).toMatchObject({ type: "res_err", seq: 1, code: "bad_delta", started: false });
				expect(endpoint.bodies).toEqual([]);
			}
			expect(await client.closed).toBe(4000);
		});
	}

	it("does not dispatch a cancelled decode and accepts the next request", async () => {
		const endpoint = startEndpoint();
		const client = await rawClient(endpoint.url);
		await client.next();
		const decode = gateZstd("zstdDecompress");
		for (const frame of requestFrames(1, "{}")) client.send(frame);
		await decode.pending;
		client.send({ type: "cancel", lane: 0, seq: 1 });
		for (const frame of requestFrames(2, "{}")) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_err", seq: 2, code: "busy" });
		decode.release();
		expect(await client.next()).toMatchObject({ type: "res_err", seq: 1, code: "cancelled", started: false });
		for (const frame of requestFrames(3, "[]")) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 3 });
		expect(endpoint.bodies).toEqual([ENCODER.encode("[]")]);
	});

	it("defers zeroing the decoder's dictionary on close and never dispatches the turn", async () => {
		const endpoint = startEndpoint();
		endpoint.replies.push([]);
		const client = await rawClient(endpoint.url);
		await client.next();
		const first = '{"prompt":"private"}';
		for (const frame of requestFrames(1, first)) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 1 });
		expect(await client.next()).toMatchObject({ type: "res_end", seq: 1, complete: true });

		const decode = gateZstd("zstdDecompress");
		const writes = spyOn(endpoint.socket!, "send");
		cleanups.push(() => {
			writes.mockRestore();
		});
		for (const frame of requestFrames(2, ` ${first}`, { seq: 1, body: first })) client.send(frame);
		const { dictionary } = await decode.pending;
		for (const frame of requestFrames(3, "{}")) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_err", seq: 3, code: "busy" });
		client.socket.close();
		await client.closed;
		expect(dictionary).toEqual(ENCODER.encode(first));
		decode.release();
		const resumed = Promise.withResolvers<void>();
		setImmediate(resumed.resolve);
		await resumed.promise;
		expect(dictionary).toEqual(new Uint8Array(first.length));
		expect(endpoint.bodies).toEqual([ENCODER.encode(first)]);
		expect(writes).toHaveBeenCalledTimes(1);
		const frame = writes.mock.calls[0][0];
		if (!(frame instanceof Uint8Array)) throw new Error("Expected a binary tunnel frame");
		expect(decodeTunnelFrame(frame)).toMatchObject({ type: "res_err", seq: 3, code: "busy" });
	});

	it("queues requests past the decode limit, skips closed ones, and holds a slot until zstd settles after close", async () => {
		const endpoint = startEndpoint({ maxConcurrentDecodes: 1 });
		endpoint.replies.push([]);
		const first = await rawClient(endpoint.url);
		const abandoned = await rawClient(endpoint.url);
		const second = await rawClient(endpoint.url);
		for (const client of [first, abandoned, second]) await client.next();
		let admitted = Promise.withResolvers<void>();
		let released = Promise.withResolvers<void>();
		endpoint.admit = () => {
			admitted.resolve();
			return { release: () => released.resolve() };
		};

		const decode = gateZstd("zstdDecompress");
		for (const frame of requestFrames(1, '{"turn":1}')) first.send(frame);
		await decode.pending;

		admitted = Promise.withResolvers<void>();
		for (const frame of requestFrames(1, '{"turn":2}')) abandoned.send(frame);
		await admitted.promise;
		admitted = Promise.withResolvers<void>();
		for (const frame of requestFrames(1, '{"turn":3}')) second.send(frame);
		await admitted.promise;

		// A waiting request gives up its place, and its claim on the caller, with its socket.
		released = Promise.withResolvers<void>();
		abandoned.socket.close();
		await released.promise;
		first.socket.close();
		await first.closed;
		expect(decode.spy).toHaveBeenCalledTimes(1);

		decode.release();
		expect(await second.next()).toMatchObject({ type: "res_head", seq: 1 });
		expect(await second.next()).toMatchObject({ type: "res_end", seq: 1, complete: true });
		expect(decode.spy).toHaveBeenCalledTimes(2);
		expect(endpoint.bodies).toEqual([ENCODER.encode('{"turn":3}')]);
	});

	it("rejects revoked callers before starting async zstd decompression", async () => {
		const endpoint = startEndpoint();
		const client = await rawClient(endpoint.url);
		await client.next();
		endpoint.admit = () => undefined;

		const decode = gateZstd("zstdDecompress");
		for (const frame of requestFrames(1, '{"turn":1}')) client.send(frame);
		expect(await client.closed).toBe(4001);
		expect(decode.spy).toHaveBeenCalledTimes(0);
		expect(endpoint.bodies).toEqual([]);
	});

	it("refuses a bad delta, forgets the anchor, and serves the full resend", async () => {
		const endpoint = startEndpoint();
		const client = await rawClient(endpoint.url);
		const hello = await client.next();
		expect(hello.type).toBe("hello");
		const first = JSON.stringify({ messages: [prose(4_000)] });
		const second = JSON.stringify({ messages: [first, prose(500)] });

		for (const frame of requestFrames(1, first)) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 1, status: 200 });
		while ((await client.next()).type !== "res_end") {}

		// A delta whose sum belongs to another body.
		for (const frame of requestFrames(2, second, { seq: 1, body: first }, header => {
			header.sum = tunnelBodySum(ENCODER.encode(first));
		})) {
			client.send(frame);
		}
		expect(await client.next()).toEqual({
			type: "res_err",
			lane: 0,
			seq: 2,
			code: "bad_delta",
			started: false,
			message: undefined,
		});
		// The refusal dropped the anchor, so the same base is now unknown.
		for (const frame of requestFrames(3, second, { seq: 1, body: first })) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_err", seq: 3, code: "base_unknown", started: false });
		for (const frame of requestFrames(4, second)) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 4 });
		// Only the two requests that were rebuilt reached the provider.
		expect(endpoint.bodies.map(body => Buffer.from(body).toString())).toEqual([first, second]);
	});

	it("refuses a second request while one is in flight and a path it does not serve", async () => {
		const endpoint = startEndpoint();
		const gate = Promise.withResolvers<void>();
		endpoint.gate = gate.promise;
		endpoint.replies.push(["data: one\n\n", "data: two\n\n"]);
		const client = await rawClient(endpoint.url);
		await client.next();
		for (const frame of requestFrames(1, "{}")) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 1 });
		for (const frame of requestFrames(2, "{}")) client.send(frame);
		const seen: TunnelFrame[] = [];
		while (seen.at(-1)?.seq !== 2) seen.push(await client.next());
		expect(seen.at(-1)).toMatchObject({ type: "res_err", code: "busy", started: false });
		gate.resolve();
		while (seen.at(-1)?.type !== "res_end") seen.push(await client.next());
		expect(seen.at(-1)).toMatchObject({ type: "res_end", seq: 1, complete: true, bytes: 22 });

		for (const frame of requestFrames(3, "{}", undefined, header => {
			header.path = "/v1/usage";
		})) {
			client.send(frame);
		}
		expect(await client.next()).toMatchObject({ type: "res_err", seq: 3, code: "unsupported_path" });
		expect(endpoint.bodies.length).toBe(1);
	});

	it("closes on a text message, a reused seq and an oversized message", async () => {
		const endpoint = startEndpoint({ maxFrame: 4_096 });
		const text = await rawClient(endpoint.url);
		await text.next();
		text.socket.send("hello");
		expect(await text.closed).toBe(4010);

		const replay = await rawClient(endpoint.url);
		await replay.next();
		for (const frame of requestFrames(1, "{}")) replay.send(frame);
		while ((await replay.next()).type !== "res_end") {}
		for (const frame of requestFrames(1, "{}")) replay.send(frame);
		expect(await replay.closed).toBe(4010);

		// seq starts at 1 on every socket.
		const skipped = await rawClient(endpoint.url);
		await skipped.next();
		for (const frame of requestFrames(2, "{}")) skipped.send(frame);
		expect(await skipped.closed).toBe(4010);
		expect(endpoint.bodies.length).toBe(1);

		const big = await rawClient(endpoint.url);
		expect(((await big.next()) as { hello: TunnelHello }).hello.max_frame).toBe(4_096);
		big.send({ type: "req_more", lane: 0, seq: 1, chunk: new Uint8Array(8_192) });
		// Either the WebSocket library (1009) or the tunnel (4009) refuses it; clients treat both alike.
		expect([1009, 4009]).toContain(await big.closed);
	});

	it("routes a turn with the socket's credential and only the allowlisted turn headers", async () => {
		const endpoint = startEndpoint();
		const client = await rawClient(endpoint.url);
		await client.next();
		for (const frame of requestFrames(1, "{}", undefined, header => {
			header.h = { authorization: "Bearer forged", "x-forwarded-for": "10.0.0.1", "anthropic-beta": "flag" };
		})) {
			client.send(frame);
		}
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 1 });
		const routed = endpoint.headers[0];
		expect(routed.get("authorization")).toBe("none");
		expect(routed.get("x-forwarded-for")).toBeNull();
		expect(routed.get("anthropic-beta")).toBe("flag");
	});

	it("keeps the anchor body but not the response of a cancelled turn", async () => {
		const endpoint = startEndpoint();
		endpoint.gate = Promise.withResolvers<void>().promise;
		endpoint.replies.push(["data: one\n\n", "data: never\n\n"]);
		const client = await rawClient(endpoint.url);
		await client.next();
		const first = JSON.stringify({ messages: [prose(4_000)] });
		for (const frame of requestFrames(1, first)) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 1 });
		expect(await client.next()).toMatchObject({ type: "res_data", seq: 1 });
		client.send({ type: "cancel", lane: 0, seq: 1 });
		let end = await client.next();
		while (end.type !== "res_end") end = await client.next();
		expect(end).toEqual({ type: "res_end", lane: 0, seq: 1, complete: false, bytes: 11 });
		expect(endpoint.signals[0].aborted).toBe(true);

		endpoint.gate = undefined;
		// A delta against the cancelled turn's body, encoded with no response dictionary, still decodes.
		const second = JSON.stringify({ messages: [first, prose(300)] });
		for (const frame of requestFrames(2, second, { seq: 1, body: first })) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 2 });
		expect(Buffer.from(endpoint.bodies[1]).toString()).toBe(second);
	});

	it("answers a request that races GOAWAY during a turn with draining, then closes after the turn", async () => {
		const endpoint = startEndpoint();
		const gate = Promise.withResolvers<void>();
		endpoint.gate = gate.promise;
		endpoint.replies.push(["data: one\n\n", "data: two\n\n"]);
		const client = await rawClient(endpoint.url);
		await client.next();
		for (const frame of requestFrames(1, "{}")) client.send(frame);
		expect(await client.next()).toMatchObject({ type: "res_head", seq: 1 });
		endpoint.tunnel.drain();
		const seen: TunnelFrame[] = [];
		while (seen.at(-1)?.type !== "goaway") seen.push(await client.next());
		for (const frame of requestFrames(2, "{}")) client.send(frame);
		while (seen.at(-1)?.seq !== 2) seen.push(await client.next());
		expect(seen.at(-1)).toMatchObject({ type: "res_err", code: "draining", started: false });
		gate.resolve();
		expect(await client.closed).toBe(4000);
		expect(endpoint.bodies.length).toBe(1);
	});

	// The two limits below are real timers inside the server; the tests wait on the frames they cause.
	it("tells a socket past its lifetime to go away and closes it once idle", async () => {
		const endpoint = startEndpoint({ lifetimeMs: 30 });
		const client = await rawClient(endpoint.url);
		await client.next();
		expect(await client.next()).toEqual({ type: "goaway", lane: 0, seq: 0, reason: "lifetime" });
		expect(await client.closed).toBe(4060);
	});

	it("rearms the idle limit after refusing a request", async () => {
		const endpoint = startEndpoint({ idleMs: 30 });
		const client = await rawClient(endpoint.url);
		await client.next();
		for (const frame of requestFrames(1, "{}", undefined, header => {
			header.path = "/unsupported";
		})) {
			client.send(frame);
		}
		expect(await client.next()).toMatchObject({ type: "res_err", code: "unsupported_path", started: false });
		expect(await client.next()).toMatchObject({ type: "goaway", reason: "idle" });
		expect(await client.closed).toBe(4008);
	});

	it("closes a socket that sends no request for the idle limit", async () => {
		const endpoint = startEndpoint({ idleMs: 30 });
		const client = await rawClient(endpoint.url);
		expect(((await client.next()) as { hello: TunnelHello }).hello.idle_ms).toBe(30);
		expect(await client.next()).toEqual({ type: "goaway", lane: 0, seq: 0, reason: "idle" });
		expect(await client.closed).toBe(4008);
	});
});

interface Scripted {
	url: string;
	upgrades: number;
	httpCalls: number;
	/** Every REQ the server saw, in order. */
	requests: Array<{ seq: number; header: TunnelRequestHeader }>;
}
type ScriptSocket = Bun.ServerWebSocket<undefined>;

/** A server that answers each REQ however `onRequest` says, and plain HTTP with `http`. */
function startScripted(
	onRequest: (ws: ScriptSocket, seq: number, header: TunnelRequestHeader, index: number) => void,
	options: {
		upgradeStatus?: number;
		/** Refuses the upgrade with this response; undefined upgrades. */
		refuse?: (req: Request, upgrade: number) => Response | undefined;
		hello?: Partial<TunnelHello>;
		onOpen?: (ws: ScriptSocket) => void;
		onPong?: () => void;
		onClose?: (ws: ScriptSocket, code: number) => void;
		/** Serves the tunnel under this path prefix, as a proxy in front that strips it before the server. */
		mount?: string;
	} = {},
): Scripted {
	const hello: TunnelHello = {
		v: 1,
		max_body: 16_777_216,
		max_frame: 262_144,
		idle_ms: 300_000,
		lifetime_ms: 3_600_000,
		anchors: true,
		lanes: 1,
		...options.hello,
	};
	const server = Bun.serve<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			open: ws => {
				if (options.onOpen) return options.onOpen(ws);
				ws.send(encodeTunnelFrame({ type: "hello", lane: 0, seq: 0, hello }));
			},
			pong: () => options.onPong?.(),
			close: (ws, code) => {
				options.onClose?.(ws, code);
			},
			message: (ws, message) => {
				if (typeof message === "string") return;
				const frame = decodeTunnelFrame(message);
				if (frame.type !== "req") return;
				scripted.requests.push({ seq: frame.seq, header: frame.header });
				onRequest(ws, frame.seq, frame.header, scripted.requests.length - 1);
			},
		},
		fetch: (req, bunServer) => {
			if (new URL(req.url).pathname === `${options.mount ?? ""}/v1/tunnel`) {
				scripted.upgrades++;
				if (options.upgradeStatus !== undefined) return new Response("{}", { status: options.upgradeStatus });
				const refusal = options.refuse?.(req, scripted.upgrades);
				if (refusal) return refusal;
				return bunServer.upgrade(req, {
					data: undefined,
					headers: { "Sec-WebSocket-Protocol": TUNNEL_SUBPROTOCOL },
				})
					? undefined
					: new Response("upgrade failed", { status: 400 });
			}
			scripted.httpCalls++;
			return new Response("http", { status: 200 });
		},
	});
	const scripted: Scripted = { url: `http://127.0.0.1:${server.port}`, upgrades: 0, httpCalls: 0, requests: [] };
	cleanups.push(() => server.stop(true));
	return scripted;
}

function answer(ws: ScriptSocket, seq: number, text: string): void {
	ws.send(encodeTunnelFrame({ type: "res_head", lane: 0, seq, status: 200, h: { "content-type": "text/plain" } }));
	ws.send(encodeTunnelFrame({ type: "res_data", lane: 0, seq, chunk: zlib.zstdCompressSync(text) }));
	ws.send(encodeTunnelFrame({ type: "res_end", lane: 0, seq, complete: true, bytes: Buffer.byteLength(text) }));
}
function refuse(ws: ScriptSocket, seq: number, code: string): void {
	ws.send(encodeTunnelFrame({ type: "res_err", lane: 0, seq, code, started: false }));
}

describe("delta tunnel client", () => {
	const bodyOf = (turn: number) => JSON.stringify({ turn, text: prose(3_000) });

	itTunnel(
		"aborts immediately during gated encode with the caller's reason and zeroes the anchor once zstd settles",
		async () => {
			const endpoint = startEndpoint();
			endpoint.replies.push([]);
			const url = `${endpoint.url.replace("http", "ws")}/v1/tunnel`;
			const session = new DeltaTunnelSession(url, {}, undefined, 10_000);
			cleanups.push(() => session.close());
			const first = '{"prompt":"private"}';
			const request = { path: "/v1/messages", headers: {}, body: ENCODER.encode(first) };
			const response = await session.request(request, { anchors: true });
			expect(await new Response(response.body).text()).toBe("");

			const encode = gateZstd("zstdCompress");
			const abort = new AbortController();
			const next = session.request(
				{ ...request, body: ENCODER.encode(` ${first}`), signal: abort.signal },
				{ anchors: true },
			);
			await encode.pending;
			const reason = new Error("stop encoding");
			abort.abort(reason);
			await expect(next).rejects.toBe(reason);
			expect(request.body).toEqual(ENCODER.encode(first));
			encode.release(new Error("zstd failed late"));
			const settled = Promise.withResolvers<void>();
			setImmediate(settled.resolve);
			await settled.promise;
			expect(request.body).toEqual(new Uint8Array(first.length));
			expect(endpoint.bodies).toHaveLength(1);
		},
	);

	itTunnel("does not reopen a socket or send a request when releaseSession runs during gated encode", async () => {
		const server = startScripted((ws, seq, header) => answer(ws, seq, `base ${header.base}`));
		const client = tunneled();
		expect(await (await post(client.fetch, server.url, bodyOf(1))).text()).toBe("base 0");
		const bytesAfterFirst = client.sessions.wireRequestBytes;

		const encode = gateZstd("zstdCompress");
		const next = post(client.fetch, server.url, bodyOf(2));
		await encode.pending;
		client.sessions.releaseSession("session-1");
		await expect(next).rejects.toThrow("websocket closed (released)");
		encode.release();
		const settled = Promise.withResolvers<void>();
		setImmediate(settled.resolve);
		await settled.promise;

		expect(server.upgrades).toBe(1);
		expect(server.requests).toHaveLength(1);
		expect(server.httpCalls).toBe(0);
		expect(client.sessions.wireRequestBytes).toBe(bytesAfterFirst);
	});

	itTunnel(
		"retries peer close without GOAWAY during encode on a fresh socket without counting connect failures or wire bytes",
		async () => {
			let currentSocket: ScriptSocket | undefined;
			const server = startScripted((ws, seq, header) => {
				currentSocket = ws;
				answer(ws, seq, `base ${header.base}`);
			});
			const sessionsSeen: DeltaTunnelSession[] = [];
			const originalRequest = DeltaTunnelSession.prototype.request;
			const requestSpy = spyOn(DeltaTunnelSession.prototype, "request").mockImplementation(function (
				this: DeltaTunnelSession,
				request,
				options,
			) {
				sessionsSeen.push(this);
				return originalRequest.call(this, request, options);
			});
			cleanups.push(() => requestSpy.mockRestore());

			const client = tunneled();
			expect(await (await post(client.fetch, server.url, bodyOf(1))).text()).toBe("base 0");
			const singleFullWireBytes = client.sessions.wireRequestBytes;

			for (const turn of [2, 3]) {
				const encode = gateZstd("zstdCompress");
				const next = post(client.fetch, server.url, bodyOf(turn));
				await encode.pending;
				const activeSession = sessionsSeen.at(-1)!;
				currentSocket!.close(1001, "peer dropped");
				while (activeSession.connection.isOpen()) {
					const tick = Promise.withResolvers<void>();
					setImmediate(tick.resolve);
					await tick.promise;
				}
				const bytesBeforeRelease = client.sessions.wireRequestBytes;
				const streamCalls = spyOn(activeSession.connection, "streamRequest");
				encode.spy.mockRestore();
				encode.release();
				expect(await (await next).text()).toBe("base 0");
				expect(streamCalls).toHaveBeenCalledTimes(0);
				// The closed socket did not charge wire bytes; only the replacement socket's full request counted.
				expect(client.sessions.wireRequestBytes - bytesBeforeRelease).toBeLessThan(singleFullWireBytes + 64);
			}

			// Two peer closes during encode must not have made the logical session HTTP-only.
			expect(await (await post(client.fetch, server.url, bodyOf(4))).text()).toBe("base 1");
			expect(server.upgrades).toBe(3);
			expect(server.httpCalls).toBe(0);
			expect(server.requests.map(request => request.seq)).toEqual([1, 1, 1, 2]);

			// Direct session check: closing during encode throws retryable "socket" without invoking onSend.
			const direct = new DeltaTunnelSession(`${server.url.replace("http", "ws")}/v1/tunnel`, {}, undefined, 10_000);
			cleanups.push(() => direct.close());
			const initial = await direct.request(
				{ path: "/v1/messages", headers: {}, body: ENCODER.encode(bodyOf(5)) },
				{ anchors: true },
			);
			expect(await new Response(initial.body).text()).toBe("base 0");
			const encode = gateZstd("zstdCompress");
			let charged = 0;
			const failed = direct.request(
				{ path: "/v1/messages", headers: {}, body: ENCODER.encode(bodyOf(6)) },
				{
					anchors: true,
					onSend: bytes => {
						charged += bytes;
					},
				},
			);
			await encode.pending;
			currentSocket!.close(1001, "peer dropped");
			while (direct.connection.isOpen()) {
				const tick = Promise.withResolvers<void>();
				setImmediate(tick.resolve);
				await tick.promise;
			}
			encode.release();
			await expect(failed).rejects.toMatchObject({ name: "DeltaTunnelUnsentError", reason: "socket" });
			expect(charged).toBe(0);
		},
	);

	itTunnel("moves a request to a fresh socket without sending on the one that sent GOAWAY during encode", async () => {
		const peer = Promise.withResolvers<ScriptSocket>();
		const pong = Promise.withResolvers<void>();
		const server = startScripted(
			(ws, seq, header) => {
				peer.resolve(ws);
				answer(ws, seq, `base ${header.base}`);
			},
			{ onPong: () => pong.resolve() },
		);
		const client = tunneled();
		expect(await (await post(client.fetch, server.url, bodyOf(1))).text()).toBe("base 0");
		const ws = await peer.promise;
		const encode = gateZstd("zstdCompress");
		const next = post(client.fetch, server.url, bodyOf(2));
		await encode.pending;
		ws.send(encodeTunnelFrame({ type: "goaway", lane: 0, seq: 0, reason: "drain" }));
		ws.ping();
		await pong.promise;
		encode.release();
		expect(await (await next).text()).toBe("base 0");
		expect(server.requests.map(request => request.seq)).toEqual([1, 1]);
		expect(server.upgrades).toBe(2);
		expect(server.httpCalls).toBe(0);
	});

	itTunnel("resends in full on the same socket when the server no longer holds the anchor", async () => {
		const server = startScripted((ws, seq, header, index) => {
			if (index === 1) refuse(ws, seq, "base_unknown");
			else answer(ws, seq, `ok ${index} base ${header.base}`);
		});
		const client = tunneled();
		expect(await (await post(client.fetch, server.url, bodyOf(1))).text()).toBe("ok 0 base 0");
		expect(await (await post(client.fetch, server.url, bodyOf(2))).text()).toBe("ok 2 base 0");
		expect(server.requests.map(request => [request.seq, request.header.base])).toEqual([
			[1, 0],
			[2, 1],
			[3, 0],
		]);
		// The resend re-established an anchor: the next request is a delta against it.
		expect(await (await post(client.fetch, server.url, bodyOf(3))).text()).toBe("ok 3 base 3");
		expect(server.httpCalls).toBe(0);
		expect(server.upgrades).toBe(1);
	});

	itTunnel("stops sending deltas for a session after three rejected anchors in a row", async () => {
		const server = startScripted((ws, seq, header) => {
			if (header.base !== 0) refuse(ws, seq, "bad_delta");
			else answer(ws, seq, "ok");
		});
		const client = tunneled();
		for (let turn = 0; turn < 6; turn++)
			expect(await (await post(client.fetch, server.url, bodyOf(turn))).text()).toBe("ok");
		// Turns 2-4 each tried a delta and were refused; turns 5 and 6 go straight to a full body.
		expect(server.requests.map(request => request.header.base !== 0)).toEqual([
			false,
			true,
			false,
			true,
			false,
			true,
			false,
			false,
			false,
		]);
		expect(server.httpCalls).toBe(0);
	});

	itTunnel("starts over without an anchor when the server dropped it", async () => {
		// The next request may leave before ANCHOR_DROP is read; the server then refuses the stale base.
		const server = startScripted((ws, seq, header, index) => {
			if (header.base === 1) return refuse(ws, seq, "base_unknown");
			answer(ws, seq, `base ${header.base}`);
			if (index === 0) ws.send(encodeTunnelFrame({ type: "anchor_drop", lane: 0, seq }));
		});
		const client = tunneled();
		await (await post(client.fetch, server.url, bodyOf(1))).text();
		expect(await (await post(client.fetch, server.url, bodyOf(2))).text()).toBe("base 0");
		// The full resend is the new anchor.
		expect(await (await post(client.fetch, server.url, bodyOf(3))).text()).toMatch(/^base [23]$/);
		expect(server.upgrades).toBe(1);
		expect(server.httpCalls).toBe(0);
	});

	itTunnel("moves to a new socket after GOAWAY, and when a request races the server's idle close", async () => {
		const draining = new Set<ScriptSocket>();
		const goaway = startScripted((ws, seq, header) => {
			if (draining.has(ws)) return refuse(ws, seq, "draining");
			answer(ws, seq, `base ${header.base}`);
			if (draining.size === 0) {
				draining.add(ws);
				ws.send(encodeTunnelFrame({ type: "goaway", lane: 0, seq: 0, reason: "drain" }));
			}
		});
		const client = tunneled();
		await (await post(client.fetch, goaway.url, bodyOf(1))).text();
		expect(await (await post(client.fetch, goaway.url, bodyOf(2))).text()).toBe("base 0");
		expect(goaway.upgrades).toBe(2);
		expect(goaway.httpCalls).toBe(0);

		let closedOnce = false;
		const idle = startScripted((ws, seq, header) => {
			if (!closedOnce) {
				closedOnce = true;
				answer(ws, seq, "first");
				return void ws.close(4008, "idle");
			}
			answer(ws, seq, `base ${header.base}`);
		});
		await (await post(client.fetch, idle.url, bodyOf(1))).text();
		expect(await (await post(client.fetch, idle.url, bodyOf(2))).text()).toBe("base 0");
		expect(idle.upgrades).toBe(2);
		expect(idle.httpCalls).toBe(0);
	});

	itTunnel("rejects without replaying when the socket dies after the request was sent", async () => {
		const server = startScripted(ws => ws.close(1011, "boom"));
		const client = tunneled();
		await expect(post(client.fetch, server.url, bodyOf(1))).rejects.toBeInstanceOf(ResponsesWebSocketTransportError);
		expect(server.requests.length).toBe(1);
		expect(server.httpCalls).toBe(0);
	});

	itTunnel("fails the response body when the socket dies mid-response, then recovers on a new socket", async () => {
		const server = startScripted((ws, seq, header, index) => {
			if (index > 0) return answer(ws, seq, `base ${header.base}`);
			ws.send(encodeTunnelFrame({ type: "res_head", lane: 0, seq, status: 200, h: {} }));
			ws.close(1011, "boom");
		});
		const client = tunneled();
		const response = await post(client.fetch, server.url, bodyOf(1));
		expect(response.status).toBe(200);
		await expect(response.text()).rejects.toBeInstanceOf(ResponsesWebSocketTransportError);
		expect(await (await post(client.fetch, server.url, bodyOf(2))).text()).toBe("base 0");
		expect(server.upgrades).toBe(2);
		expect(server.httpCalls).toBe(0);
	});

	itTunnel("falls back to HTTP when the upgrade is refused and leaves the origin alone afterwards", async () => {
		const server = startScripted(() => {}, { upgradeStatus: 404 });
		const client = tunneled();
		expect(await (await post(client.fetch, server.url, bodyOf(1))).text()).toBe("http");
		expect(await (await post(client.fetch, server.url, bodyOf(2), { session: "session-2" })).text()).toBe("http");
		expect(server.upgrades).toBe(1);
		expect(server.httpCalls).toBe(2);
	});

	itTunnel("lets a refreshed token open a socket right after the expired one was refused", async () => {
		const server = startScripted((ws, seq) => answer(ws, seq, "tunnel"), {
			refuse: req =>
				req.headers.get("authorization") === "Bearer expired" ? new Response("{}", { status: 401 }) : undefined,
		});
		const client = tunneled();
		expect(await (await post(client.fetch, server.url, bodyOf(1), { authorization: "Bearer expired" })).text()).toBe(
			"http",
		);
		expect(await (await post(client.fetch, server.url, bodyOf(2), { authorization: "Bearer fresh" })).text()).toBe(
			"tunnel",
		);
		expect(server.upgrades).toBe(2);
	});

	itTunnel(
		"keeps the sockets it has, honours Retry-After, and never sticks a session to HTTP over refused upgrades",
		async () => {
			// The second and third upgrades hit a socket cap.
			const server = startScripted((ws, seq) => answer(ws, seq, "tunnel"), {
				refuse: (_req, upgrade) =>
					upgrade === 2 || upgrade === 3
						? new Response("{}", { status: 429, headers: { "retry-after": "1" } })
						: undefined,
			});
			const client = tunneled();
			expect(await (await post(client.fetch, server.url, bodyOf(1))).text()).toBe("tunnel");
			expect(await (await post(client.fetch, server.url, bodyOf(1), { session: "s2" })).text()).toBe("http");
			// The healthy session stays on its socket through the cool-down.
			expect(await (await post(client.fetch, server.url, bodyOf(2))).text()).toBe("tunnel");
			cleanups.push(() => {
				setSystemTime();
			});
			setSystemTime(Date.now() + 1_100);
			expect(await (await post(client.fetch, server.url, bodyOf(2), { session: "s2" })).text()).toBe("http");
			setSystemTime(Date.now() + 1_100);
			expect(await (await post(client.fetch, server.url, bodyOf(3), { session: "s2" })).text()).toBe("tunnel");
			expect(server.upgrades).toBe(4);
		},
	);

	it("goes over HTTP when an open socket never says HELLO", async () => {
		const server = startScripted(() => {}, { onOpen: () => {} });
		const sessions = new DeltaTunnelSessions();
		cleanups.push(() => sessions.close());
		const port = new URL(server.url).port;
		const scope = { url: `ws://127.0.0.1:${port}/v1/tunnel`, sessionId: "s", headers: {}, connectTimeoutMs: 100 };
		expect(await sessions.fetch(scope, { path: "/v1/messages", headers: {}, body: ENCODER.encode("{}") })).toBe(
			undefined,
		);
		expect(server.requests.length).toBe(0);
	});

	itTunnel("fails without a resend when a refusal does not say the request was unstarted", async () => {
		const server = startScripted((ws, seq) => {
			// `started` omitted, as a nonconforming peer might send it.
			ws.send(new Uint8Array([0x14, 0, seq, ...ENCODER.encode('{"code":"bad_delta"}')]));
		});
		const client = tunneled();
		await expect(post(client.fetch, server.url, bodyOf(1))).rejects.toBeInstanceOf(ResponsesWebSocketTransportError);
		expect(server.requests.length).toBe(1);
		expect(server.httpCalls).toBe(0);
	});

	itTunnel(
		"sends a request whose upload missed the server's deadline, and the session's later ones, over HTTP",
		async () => {
			const server = startScripted((ws, seq) => {
				refuse(ws, seq, "upload_timeout");
				ws.close(4010, "upload timeout");
			});
			const client = tunneled();
			expect(await (await post(client.fetch, server.url, bodyOf(1))).text()).toBe("http");
			expect(await (await post(client.fetch, server.url, bodyOf(2))).text()).toBe("http");
			expect(server.upgrades).toBe(1);
			expect(server.httpCalls).toBe(2);
		},
	);

	itTunnel("keeps a session on HTTP after two connections that never said HELLO", async () => {
		const server = startScripted(() => {}, { onOpen: ws => ws.close(1011, "no hello") });
		const client = tunneled();
		for (let turn = 0; turn < 4; turn++)
			expect(await (await post(client.fetch, server.url, bodyOf(turn))).text()).toBe("http");
		expect(server.upgrades).toBe(2);
		// Another session of the same origin still gets its own attempts.
		expect(await (await post(client.fetch, server.url, bodyOf(9), { session: "session-2" })).text()).toBe("http");
		expect(server.upgrades).toBe(3);
	});

	itTunnel(
		"sends a body over the server's limit over HTTP, and never resends one the server closed on as too large",
		async () => {
			const small = startScripted((ws, seq) => answer(ws, seq, "tunnel"), { hello: { max_body: 1_000 } });
			const client = tunneled();
			expect(await (await post(client.fetch, small.url, bodyOf(1))).text()).toBe("http");
			expect(small.requests.length).toBe(0);
			expect(await (await post(client.fetch, small.url, "{}")).text()).toBe("tunnel");

			// The request respected every limit, so the close may not be about it: it may have been dispatched.
			for (const code of [1009, 4009]) {
				const closing = startScripted(ws => ws.close(code, "too big"));
				await expect(post(client.fetch, closing.url, bodyOf(2))).rejects.toBeInstanceOf(
					ResponsesWebSocketTransportError,
				);
				expect(closing.httpCalls).toBe(0);
				// The path refuses this session's messages: its later requests go over HTTP.
				expect(await (await post(client.fetch, closing.url, bodyOf(3))).text()).toBe("http");
				expect(closing.upgrades).toBe(1);
			}
		},
	);

	it("leaves requests without a session id, and other routes, on HTTP", async () => {
		const server = startScripted((ws, seq) => answer(ws, seq, "tunnel"));
		const client = tunneled();
		const noSession = await client.fetch(`${server.url}/v1/messages`, { method: "POST", body: "{}" });
		expect(await noSession.text()).toBe("http");
		const otherRoute = await client.fetch(`${server.url}/v1/models`, {
			method: "POST",
			headers: { "x-session-id": "s" },
			body: "{}",
		});
		expect(await otherRoute.text()).toBe("http");
		expect(server.upgrades).toBe(0);
	});

	itTunnel(
		"keys on the caller's session id when the request names none, and never tunnels another origin",
		async () => {
			const server = startScripted((ws, seq) => answer(ws, seq, "tunnel"));
			const elsewhere = startScripted((ws, seq) => answer(ws, seq, "tunnel"));
			const sessions = new DeltaTunnelSessions();
			cleanups.push(() => sessions.close());
			const fetchImpl = tunnelFetch(fetch, { url: `${server.url}/v1/tunnel`, sessionId: "from-options" }, sessions);
			const init = { method: "POST", headers: { authorization: "Bearer secret" }, body: "{}" };
			expect(await (await fetchImpl(`${server.url}/v1/messages`, init)).text()).toBe("tunnel");
			expect(await (await fetchImpl(`${elsewhere.url}/v1/messages`, init)).text()).toBe("http");
			expect(server.upgrades).toBe(1);
			expect(elsewhere.upgrades).toBe(0);
		},
	);

	itTunnel("names a route without the mount prefix of a tunnel behind a path-routing proxy", async () => {
		const server = startScripted((ws, seq) => answer(ws, seq, "tunnel"), { mount: "/gw" });
		const sessions = new DeltaTunnelSessions();
		cleanups.push(() => sessions.close());
		const fetchImpl = tunnelFetch(fetch, { url: `${server.url}/gw/v1/tunnel`, sessionId: "mounted" }, sessions);
		const init = { method: "POST", body: "{}" };
		expect(await (await fetchImpl(`${server.url}/gw/v1/pi/stream`, init)).text()).toBe("tunnel");
		// Outside the mount is another service on the same origin.
		expect(await (await fetchImpl(`${server.url}/v1/pi/stream`, init)).text()).toBe("http");
		expect(server.requests.map(request => request.header.path)).toEqual(["/v1/pi/stream"]);
	});

	itTunnel("keeps credentials on the upgrade and sends only allowlisted headers with a turn", async () => {
		let upgradeAuth: string | null = null;
		const server = startScripted((ws, seq) => answer(ws, seq, "ok"));
		const recording: FetchImpl = async (input, init) => {
			upgradeAuth = "http";
			return fetch(input, init);
		};
		const client = tunneled(recording);
		await (
			await client.fetch(`${server.url}/v1/messages?beta=true`, {
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"x-api-key": "key",
					"x-session-id": "s",
					"anthropic-beta": "one,two",
					"x-client-request-id": "per-attempt",
					"content-type": "application/json",
				},
				body: "{}",
			})
		).text();
		expect(upgradeAuth).toBeNull();
		expect(server.requests[0].header.path).toBe("/v1/messages?beta=true");
		expect(server.requests[0].header.h).toEqual({
			"content-type": "application/json",
			"anthropic-beta": "one,two",
			"x-session-id": "s",
		});
	});

	itTunnel(
		"keeps custom headers off direct provider upgrades while forwarding them on pi-native upgrades",
		async () => {
			const requests: TunnelRequestHeader[] = [];
			const endpoint = startEndpoint(undefined, requests);
			const client = tunneled();
			await (
				await client.fetch(`${endpoint.url}/v1/messages`, {
					method: "POST",
					headers: {
						"x-session-id": "direct",
						"x-api-key": "provider-key",
						"x-tenant": "engineering",
						"x-account": "primary",
					},
					body: "{}",
				})
			).text();
			expect(endpoint.upgradeHeaders[0].get("x-api-key")).toBe("provider-key");
			expect(endpoint.upgradeHeaders[0].has("x-tenant")).toBe(false);
			expect(endpoint.upgradeHeaders[0].has("x-account")).toBe(false);

			await (
				await client.fetch(`${endpoint.url}/v1/pi/stream`, {
					method: "POST",
					headers: {
						"x-session-id": "native",
						authorization: "Bearer gateway-key",
						"x-tenant": "engineering",
						"x-account": "primary",
						"x-hop": "drop-me",
						"anthropic-beta": "nominated-hop",
						"content-type": "application/json",
						accept: "text/event-stream",
						connection: "close, X-Hop, Anthropic-Beta",
						"content-length": "999",
						"sec-websocket-protocol": "evil",
						"sec-websocket-extensions": "permessage-deflate",
					},
					body: "{}",
				})
			).text();
			const upgrade = endpoint.upgradeHeaders[1];
			expect(upgrade.get("authorization")).toBe("Bearer gateway-key");
			expect(upgrade.get("x-tenant")).toBe("engineering");
			expect(upgrade.get("x-account")).toBe("primary");
			expect(upgrade.has("x-hop")).toBe(false);
			expect(upgrade.has("anthropic-beta")).toBe(false);
			expect(upgrade.has("content-type")).toBe(false);
			expect(upgrade.has("accept")).toBe(false);
			expect(upgrade.has("content-length")).toBe(false);
			expect(upgrade.get("sec-websocket-protocol")).toBe(TUNNEL_SUBPROTOCOL);
			expect(requests[1].h["anthropic-beta"]).toBeUndefined();
			expect(requests[1].h["x-hop"]).toBeUndefined();
			expect(requests[1].h["content-type"]).toBe("application/json");
		},
	);
});

describeTunnel("pi-native provider delta tunnel", () => {
	const piNativeReply = (api: Api, provider: string, id: string, text: string) => {
		const message = createInitialAssistantMessage(api, provider, id);
		message.content.push({ type: "text", text });
		return `data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\n`;
	};

	it("forwards configured model headers on upgrade and opens a new socket when they change or disappear", async () => {
		const requests: TunnelRequestHeader[] = [];
		const endpoint = startEndpoint(undefined, requests);
		let routing: Record<string, string> = {
			"X-Tenant": "engineering",
			"X-Account": "id:1",
		};
		const model = buildModel({
			id: "claude-test",
			name: "claude-test",
			provider: "anthropic",
			api: "anthropic-messages",
			baseUrl: endpoint.url,
			transport: "pi-native",
			resolveHeaders: async () => ({ ...routing }),
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1024,
		});
		const messages: Context["messages"] = [];
		const turn = async (text: string) => {
			messages.push({ role: "user", content: `${text}: ${prose(2_000)}`, timestamp: messages.length });
			endpoint.replies.push([piNativeReply(model.api, model.provider, model.id, text)]);
			const reply = await completeSimple(
				model,
				{ messages },
				{ apiKey: "gw-token", sessionId: "pi-native-headers", deltaTunnel: true },
			);
			expect(reply.content).toEqual([{ type: "text", text }]);
			messages.push(reply);
		};

		await turn("one");
		await turn("two");
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgrades).toBe(1);
		expect(endpoint.upgradeHeaders[0].get("authorization")).toBe("Bearer gw-token");
		expect(endpoint.upgradeHeaders[0].get("x-tenant")).toBe("engineering");
		expect(endpoint.upgradeHeaders[0].get("x-account")).toBe("id:1");
		expect(requests[1].base).toBe(1);
		expect(requests[1].keep).toBeGreaterThan(0);
		expect(requests[1].h).toEqual({ "content-type": "application/json", accept: "text/event-stream" });

		// A changed routing header must establish a fresh socket and drop the previous anchor.
		routing = { "X-Tenant": "engineering", "X-Account": "id:2" };
		await turn("three");
		expect(endpoint.upgrades).toBe(2);
		expect(endpoint.upgradeHeaders[1].get("x-account")).toBe("id:2");
		expect(requests[2].base).toBe(0);

		// Removing a routing header must also establish a fresh socket without it.
		routing = { "X-Tenant": "engineering" };
		await turn("four");
		expect(endpoint.upgrades).toBe(3);
		expect(endpoint.upgradeHeaders[2].get("x-tenant")).toBe("engineering");
		expect(endpoint.upgradeHeaders[2].has("x-account")).toBe(false);
		expect(requests[3].base).toBe(0);
		expect(endpoint.httpCalls).toBe(0);
	});

	it("keeps separate sockets and anchors per provider when multiple pi-native providers share one gateway and session", async () => {
		const requests: TunnelRequestHeader[] = [];
		const endpoint = startEndpoint(undefined, requests);
		const modelFor = (provider: string, api: Api, account: string) =>
			buildModel({
				id: `${provider}-model`,
				name: `${provider}-model`,
				provider,
				api,
				baseUrl: endpoint.url,
				transport: "pi-native",
				headers: { "X-Tenant": "shared", "X-Account": account },
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 1024,
			});
		const codex = modelFor("openai-codex", "openai-codex-responses", "id:1");
		const claude = modelFor("anthropic", "anthropic-messages", "id:2");
		const sessionId = "shared-gateway-session";
		const codexMessages: Context["messages"] = [];
		const claudeMessages: Context["messages"] = [];
		const send = async (model: typeof codex, history: Context["messages"], label: string) => {
			history.push({ role: "user", content: `${label}: ${prose(2_000)}`, timestamp: history.length });
			endpoint.replies.push([piNativeReply(model.api, model.provider, model.id, label)]);
			const reply = await completeSimple(
				model,
				{ messages: history },
				{ apiKey: "gw-token", sessionId, deltaTunnel: true },
			);
			history.push(reply);
		};

		// Interleave providers under the same sessionId and gateway URL: each keeps its own socket and delta anchor.
		await send(codex, codexMessages, "codex-1");
		await send(claude, claudeMessages, "claude-1");
		await send(codex, codexMessages, "codex-2");
		await send(claude, claudeMessages, "claude-2");

		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgrades).toBe(2);
		expect(endpoint.upgradeHeaders.map(headers => headers.get("x-account"))).toEqual(["id:1", "id:2"]);
		expect(requests.map(request => request.base)).toEqual([0, 0, 1, 1]);
	});

	it("releases and closes all provider lanes for a session without colliding with unlaned session ids", async () => {
		const closed: ScriptSocket[] = [];
		const bothClosed = Promise.withResolvers<void>();
		const server = startScripted((ws, seq) => answer(ws, seq, "tunnel"), {
			onClose: ws => {
				closed.push(ws);
				if (closed.length === 2) bothClosed.resolve();
			},
		});
		const sessions = new DeltaTunnelSessions();
		cleanups.push(() => sessions.close());
		const fetchA = tunnelFetch(
			fetch,
			{ url: `${server.url}/v1/tunnel`, sessionId: "s-lanes", lane: "provider-a" },
			sessions,
		);
		const fetchB = tunnelFetch(
			fetch,
			{ url: `${server.url}/v1/tunnel`, sessionId: "s-lanes", lane: "provider-b" },
			sessions,
		);
		const fetchUnlaned = tunnelFetch(
			fetch,
			{ url: `${server.url}/v1/tunnel`, sessionId: "s-lanes\u0000provider-a" },
			sessions,
		);
		const initA = { method: "POST", headers: { "x-account": "a" }, body: "{}" };
		const initB = { method: "POST", headers: { "x-account": "b" }, body: "{}" };

		await (await fetchA(`${server.url}/v1/pi/stream`, initA)).text();
		await (await fetchB(`${server.url}/v1/pi/stream`, initB)).text();
		await (await fetchUnlaned(`${server.url}/v1/pi/stream`, initA)).text();
		expect(server.upgrades).toBe(3);

		sessions.releaseSession("s-lanes");
		await bothClosed.promise;
		expect(closed).toHaveLength(2);

		// The unlaned session whose id contains `\0` stays pooled and open, while both released lanes reconnect.
		await (await fetchUnlaned(`${server.url}/v1/pi/stream`, initA)).text();
		expect(server.upgrades).toBe(3);
		await (await fetchA(`${server.url}/v1/pi/stream`, initA)).text();
		await (await fetchB(`${server.url}/v1/pi/stream`, initB)).text();
		expect(server.upgrades).toBe(5);
	});
});

describeTunnel("stencil provider delta tunnel", () => {
	const ROUTES = [
		{
			id: "anthropic/claude-test",
			api: "anthropic-messages",
			reply: async () =>
				textEvents("hi")
					.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
					.join(""),
		},
		{ id: "openai/gpt-test", api: "openai-responses", reply: () => responsesSse("hi").text() },
		{ id: "vendor/chat-test", api: "openai-completions", reply: () => chatSse("hi").text() },
	] as const;

	/** A `stencil` row as discovery lays it out against `origin`. */
	const stencilModel = (origin: string, id: string, api: Api) =>
		buildModel({
			id,
			name: id,
			provider: "stencil",
			api,
			// The Anthropic client appends `/v1/messages`; the OpenAI clients append their route to `/v1`.
			baseUrl: api === "anthropic-messages" ? origin : `${origin}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1024,
		});

	for (const route of ROUTES) {
		it(`${route.api}: plain HTTP by default; with deltaTunnel the same body rides the tunnel under the stencil bearer`, async () => {
			const endpoint = startEndpoint();
			const model = stencilModel(endpoint.url, route.id, route.api);
			const context: Context = { messages: [{ role: "user", content: prose(2_000), timestamp: 1 }] };
			const options = { apiKey: "sk-omp-test", sessionId: `stencil-${route.api}` };

			endpoint.replies.push([await route.reply()]);
			const overHttp = await completeSimple(model, context, options);
			expect(overHttp.content).toMatchObject([{ type: "text", text: "hi" }]);
			expect(endpoint.httpCalls).toBe(1);
			expect(endpoint.upgrades).toBe(0);
			expect(endpoint.headers[0].get("authorization")).toBe("Bearer sk-omp-test");

			endpoint.replies.push([await route.reply()]);
			const overTunnel = await completeSimple(model, context, { ...options, deltaTunnel: true });
			expect(overTunnel.content).toEqual(overHttp.content);
			expect(endpoint.httpCalls).toBe(1);
			expect(endpoint.upgrades).toBe(1);
			expect(endpoint.upgradeHeaders[0].get("authorization")).toBe("Bearer sk-omp-test");
			// The session id every stencil request carries is what keys the socket and its anchor.
			expect(endpoint.headers[1].get("x-session-id")).toBe(options.sessionId);
			expect(endpoint.paths[1]).toBe(endpoint.paths[0]);
			expect(Buffer.from(endpoint.bodies[1]).equals(Buffer.from(endpoint.bodies[0]))).toBe(true);
		});
	}

	it("changes Stencil speed per turn without reopening the socket or inferring the served tier", async () => {
		const endpoint = startEndpoint();
		const model = {
			...stencilModel(endpoint.url, "openai/gpt-6.2-sol", "openai-responses"),
			serviceTiers: ["priority", "ultrafast"],
		};
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const turns = [
			["default", null, undefined, undefined],
			["priority", "fast", "standard", "default"],
			["ultrafast", "ultrafast", "fast", "priority"],
			["default", null, undefined, undefined],
			["priority", "fast", undefined, undefined],
			["ultrafast", "ultrafast", "ultrafast", "ultrafast"],
		] as const;
		for (const [serviceTier, header, echo, served] of turns) {
			endpoint.replies.push([await responsesSse("hi", echo).text()]);
			const options = { apiKey: "sk-omp-test", sessionId: "speed", deltaTunnel: true, serviceTier };
			const result =
				serviceTier === "ultrafast"
					? await complete(model, context, options)
					: await completeSimple(model, context, options);
			expect(result.stopReason).toBe("stop");
			expect(result.serviceTier).toBe(served);
			expect(result.usage.premiumRequests ?? 0).toBe(served === "priority" || served === "ultrafast" ? 1 : 0);
			expect(endpoint.headers.at(-1)?.get("x-stencil-speed")).toBe(header);
			const body = JSON.parse(Buffer.from(endpoint.bodies.at(-1)!).toString());
			expect(body).not.toHaveProperty("service_tier");
			expect(body).not.toHaveProperty("speed");
		}
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgradeHeaders.map(headers => headers.get("x-stencil-speed"))).toEqual([null]);
	});

	it("anthropic-messages: back-to-back turns all ride the tunnel, though the provider returns at message_stop before the response ends", async () => {
		const endpoint = startEndpoint();
		const model = stencilModel(endpoint.url, "anthropic/claude-test", "anthropic-messages");
		const sessions = new DeltaTunnelSessions();
		cleanups.push(() => sessions.close());
		let httpFallbacks = 0;
		const tunnel = tunnelFetch(
			(input, init) => {
				httpFallbacks++;
				return fetch(input, init);
			},
			{ url: `${endpoint.url}/v1/tunnel` },
			sessions,
		);
		const reply = textEvents("ok")
			.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join("");
		const context: Context = { messages: [] };
		const wire: number[] = [];
		let previousEnd: PromiseWithResolvers<void> | undefined;
		for (let turn = 1; turn <= 4; turn++) {
			// Each response stays open after `message_stop` until the test ends it.
			const end = Promise.withResolvers<void>();
			endpoint.gate = end.promise;
			endpoint.replies.push([reply]);
			context.messages.push({
				role: "user",
				content: `turn ${turn}: ${prose(turn === 1 ? 20_000 : 300)}`,
				timestamp: turn,
			});
			const dispatched = Promise.withResolvers<void>();
			const before = sessions.wireRequestBytes;
			const pending = completeSimple(model, context, {
				apiKey: "sk-omp-test",
				sessionId: "stencil-back-to-back",
				fetch: (input, init) => {
					dispatched.resolve();
					return tunnel(input, init);
				},
			});
			if (previousEnd) {
				// The request has reached a session whose previous response is still open; only now does that one end.
				await dispatched.promise;
				await new Promise(resolve => setImmediate(resolve));
				previousEnd.resolve();
			}
			const message = await pending;
			expect(message.content).toMatchObject([{ type: "text", text: "ok" }]);
			context.messages.push(message);
			wire.push(sessions.wireRequestBytes - before);
			previousEnd = end;
		}
		previousEnd?.resolve();

		expect(httpFallbacks).toBe(0);
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgrades).toBe(1);
		expect(endpoint.bodies.length).toBe(4);
		for (let turn = 1; turn < 4; turn++) {
			expect(endpoint.bodies[turn].length).toBeGreaterThan(20_000);
			expect(wire[turn]).toBeLessThan(1_000);
		}
	});

	it("uploads only the new messages on a session's second turn", async () => {
		const endpoint = startEndpoint();
		const model = stencilModel(endpoint.url, "vendor/chat-test", "openai-completions");
		const options = { apiKey: "sk-omp-test", sessionId: "stencil-growing", deltaTunnel: true };
		const messages: Context["messages"] = [{ role: "user", content: prose(30_000), timestamp: 1 }];
		endpoint.replies.push([await chatSse("first answer").text()]);
		const first = await completeSimple(model, { messages }, options);
		expect(first.content).toEqual([{ type: "text", text: "first answer" }]);
		const afterFirst = endpoint.wsBytes;

		messages.push(first, { role: "user", content: prose(400), timestamp: 2 });
		endpoint.replies.push([await chatSse("second answer").text()]);
		const second = await completeSimple(model, { messages }, options);
		expect(second.content).toEqual([{ type: "text", text: "second answer" }]);

		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgrades).toBe(1);
		expect(endpoint.bodies[1].length).toBeGreaterThan(30_000);
		expect(endpoint.wsBytes - afterFirst).toBeLessThan(1_500);
	});

	it("opens a new socket under the new bearer once the stencil token is refreshed", async () => {
		const endpoint = startEndpoint();
		const model = stencilModel(endpoint.url, "vendor/chat-test", "openai-completions");
		const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
		for (const apiKey of ["access-token-1", "access-token-2"]) {
			endpoint.replies.push([await chatSse("ok").text()]);
			await completeSimple(model, context, { apiKey, sessionId: "stencil-refresh", deltaTunnel: true });
		}
		expect(endpoint.httpCalls).toBe(0);
		expect(endpoint.upgradeHeaders.map(headers => headers.get("authorization"))).toEqual([
			"Bearer access-token-1",
			"Bearer access-token-2",
		]);
	});

	it("leaves a provider whose rule marks no tunnel on HTTP even when the request asks for it", async () => {
		const server = startScripted((ws, seq) => answer(ws, seq, "tunnel"));
		const send = async (provider: string, deltaTunnel?: { sessionId?: string }) => {
			const model = buildModel({
				...stencilModel(server.url, "vendor/chat-test", "openai-completions"),
				provider,
			});
			return (await post(transportFetch(model, undefined, undefined, deltaTunnel), server.url, "{}")).text();
		};
		expect(await send("tunnel-test", {})).toBe("http");
		expect(await send("stencil")).toBe("http");
		expect(server.upgrades).toBe(0);
		expect(await send("stencil", {})).toBe("tunnel");
		expect(server.upgrades).toBe(1);
	});
});

describeTunnel("auth-gateway tunnel route", () => {
	it("answers a tunneled chat request like the same request over HTTP, from the same upstream body", async () => {
		const chatModel = buildModel({
			id: "chat-model",
			name: "chat-model",
			provider: "mock",
			api: "openai-completions",
			baseUrl: "https://upstream.test/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 128,
		});
		const upstreamSse = [
			{ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "Hello" } }] },
			{ id: "c1", choices: [{ index: 0, delta: { content: " there" }, finish_reason: "stop" }] },
		]
			.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`)
			.concat("data: [DONE]\n\n")
			.join("");
		const gateway = await startGateway({
			keys: { mock: "upstream-key" },
			models: [chatModel],
			upstream: () => new Response(upstreamSse, { headers: { "content-type": "text/event-stream" } }),
		});
		cleanups.push(() => gateway.close());
		const body = JSON.stringify({ model: "chat-model", messages: [{ role: "user", content: "hi" }], stream: false });
		const headers = {
			authorization: `Bearer ${GW_TOKEN}`,
			"content-type": "application/json",
			"x-session-id": "gw-session",
		};
		const viaHttp = await fetch(`${gateway.url}/v1/chat/completions`, { method: "POST", headers, body });
		const client = tunneled();
		const viaTunnel = await client.fetch(`${gateway.url}/v1/chat/completions`, { method: "POST", headers, body });

		expect(viaHttp.status).toBe(200);
		expect(viaTunnel.status).toBe(200);
		expect(viaTunnel.headers.get("content-type")).toBe(viaHttp.headers.get("content-type"));
		const httpJson = (await viaHttp.json()) as { choices: unknown; id?: unknown; created?: unknown };
		const tunnelJson = (await viaTunnel.json()) as { choices: unknown; id?: unknown; created?: unknown };
		expect(tunnelJson.choices).toEqual(httpJson.choices);
		expect(client.sessions.wireRequestBytes).toBeGreaterThan(0);
		expect(gateway.calls.length).toBe(2);
		expect(gateway.calls[1].json).toEqual(gateway.calls[0].json);
	});

	it("refuses an upgrade without the gateway bearer, so the client's HTTP request gets the 401", async () => {
		const gateway = await startGateway();
		cleanups.push(() => gateway.close());
		const client = tunneled();
		const response = await client.fetch(`${gateway.url}/v1/chat/completions`, {
			method: "POST",
			headers: { authorization: "Bearer wrong", "x-session-id": "s", "content-type": "application/json" },
			body: "{}",
		});
		expect(response.status).toBe(401);
		expect(client.sessions.wireRequestBytes).toBe(0);
	});

	it("async delta encode/decode matches sync framing byte-for-byte", async () => {
		const anchor = {
			seq: 1,
			body: ENCODER.encode(
				`{"messages":[${Array.from({ length: 200 }, (_, i) => `{"i":${i},"t":"payload_${i}"}`).join(",")}]}`,
			),
			resp: ENCODER.encode('{"reply":"tail"}'),
		};
		const next = ENCODER.encode(
			`{"shifted":true,"messages":[${Array.from({ length: 201 }, (_, i) => `{"i":${i},"t":"payload_${i}"}`).join(",")}]}`,
		);
		const sync = encodeTunnelDelta(next, anchor);
		const asyncEncoded = await encodeTunnelDeltaAsync(next, anchor);
		expect(asyncEncoded.base).toBe(sync.base);
		expect(asyncEncoded.keep).toBe(sync.keep);
		expect(Buffer.compare(asyncEncoded.payload, sync.payload)).toBe(0);
		const header = {
			path: "/v1/pi/stream",
			h: {},
			base: asyncEncoded.base,
			keep: asyncEncoded.keep,
			len: next.length,
			sum: tunnelBodySum(next),
			plen: asyncEncoded.payload.length,
		};
		const syncDecoded = decodeTunnelDelta(header, asyncEncoded.payload, anchor);
		const asyncDecoded = await decodeTunnelDeltaAsync(header, asyncEncoded.payload, anchor);
		expect(Buffer.compare(asyncDecoded, syncDecoded)).toBe(0);
		expect(Buffer.compare(asyncDecoded, next)).toBe(0);
	});
});
