/**
 * Server side of the `omp-tunnel.v1` WebSocket tunnel for the auth-gateway.
 *
 * Each `REQ` is rebuilt into the body an HTTP client would have POSTed and run
 * through the gateway's own routes as a virtual request, so a tunneled turn is
 * authenticated, dispatched, logged and accounted exactly like an HTTP one.
 * The only state is the anchor: the last rebuilt body and the tail of its
 * response, held in this process for as long as the socket lives and zeroed
 * when it goes. Payloads, bodies and `sum` are never logged.
 */
import * as zlib from "node:zlib";
import { logger } from "@oh-my-pi/pi-utils";
import {
	decodeTunnelDeltaAsync,
	decodeTunnelFrame,
	encodeTunnelFrame,
	TUNNEL_DEFAULT_MAX_FRAME,
	TUNNEL_PAYLOAD_SLACK,
	TUNNEL_RESPONSE_DICTIONARY_BYTES,
	TUNNEL_SUBPROTOCOL,
	type TunnelAnchor,
	TunnelCloseCode,
	TunnelDeltaError,
	type TunnelFrame,
	TunnelProtocolError,
	type TunnelRequestHeader,
	TUNNEL_TURN_HEADERS,
} from "../providers/delta-tunnel-frame";
import type { AuthGatewayClientScope } from "./clients";

/** Limits a tunnel announces in `HELLO` and enforces. */
export interface AuthGatewayTunnelLimits {
	/** A socket without a `REQ` for this long is closed and its anchor dropped. Default 5 min. */
	idleMs: number;
	/** A socket older than this is told to go away. Default 60 min. */
	lifetimeMs: number;
	/** Largest rebuilt body. Default 16 MiB. */
	maxBody: number;
	/** Largest binary message. Default 256 KiB. */
	maxFrame: number;
	/** zstd decodes in flight across all sockets; further requests wait for one to settle. Default 4. */
	maxConcurrentDecodes: number;
}

const DEFAULT_LIMITS: AuthGatewayTunnelLimits = {
	idleMs: 5 * 60_000,
	lifetimeMs: 60 * 60_000,
	maxBody: 16 * 1024 * 1024,
	maxFrame: TUNNEL_DEFAULT_MAX_FRAME,
	maxConcurrentDecodes: 4,
};
/** Response bytes are flushed to the client at this size or after this delay, whichever comes first. */
const FLUSH_BYTES = 4096;
const FLUSH_DELAY_MS = 15;
const NO_BYTES = new Uint8Array(0);
/** Response headers that describe the HTTP hop, not the answer. */
const HOP_HEADERS: Record<string, true> = {
	connection: true,
	"content-encoding": true,
	"content-length": true,
	"keep-alive": true,
	"transfer-encoding": true,
};

/** The caller of one turn, re-admitted from the socket's credential. */
export interface AuthGatewayTunnelAdmission {
	client?: AuthGatewayClientScope;
	/** Ends the turn's claim on `client`. */
	release(): void;
}

/** What the transport knows about a socket's caller. */
export interface AuthGatewayTunnelCaller {
	/** Names the caller in logs. */
	peer: string;
	/** Origin the upgrade arrived on; virtual requests are addressed to it. */
	origin: string;
	/** Upgrade headers every virtual request carries (credentials, client identity). */
	headers: Record<string, string>;
	/** Re-checks the socket's credential for one turn; undefined once it no longer authenticates. */
	admit(): AuthGatewayTunnelAdmission | undefined;
}

interface Turn {
	seq: number;
	abort: AbortController;
}

/** Per-socket state; the value of `ws.data`. */
export class AuthGatewayTunnelSocket {
	anchor?: TunnelAnchor;
	lastSeq = 0;
	assembling?: { seq: number; header: TunnelRequestHeader; chunks: Uint8Array[]; received: number };
	turn?: Turn;
	/** Set once the socket must close after the turn in flight. */
	closing?: { code: TunnelCloseCode; reason: string };
	idleTimer?: NodeJS.Timeout;
	lifetimeTimer?: NodeJS.Timeout;
	drained?: () => void;

	constructor(readonly caller: AuthGatewayTunnelCaller) {}
}

type TunnelWebSocket = Bun.ServerWebSocket<AuthGatewayTunnelSocket>;

/** Routes one virtual request; the gateway router's `route`. */
export type AuthGatewayTunnelRoute = (req: Request, peer: string, client?: AuthGatewayClientScope) => Promise<Response>;

export class AuthGatewayTunnel {
	#route: AuthGatewayTunnelRoute;
	#paths: ReadonlySet<string>;
	#limits: AuthGatewayTunnelLimits;
	#sockets = new Set<TunnelWebSocket>();
	#decoding = 0;
	/** Requests waiting for a decode slot, oldest first; calling one hands it the slot. */
	#decodeWaiters = new Set<() => void>();

	/**
	 * @param route Answers a rebuilt request.
	 * @param paths Pathnames a `REQ` may name.
	 */
	constructor(route: AuthGatewayTunnelRoute, paths: Iterable<string>, limits?: Partial<AuthGatewayTunnelLimits>) {
		this.#route = route;
		this.#paths = new Set(paths);
		this.#limits = { ...DEFAULT_LIMITS, ...limits };
	}

	/** Whether `req` asks for this tunnel's subprotocol over a WebSocket upgrade. */
	static accepts(req: Request): boolean {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return false;
		const offered = req.headers.get("sec-websocket-protocol") ?? "";
		return offered.split(",").some(protocol => protocol.trim() === TUNNEL_SUBPROTOCOL);
	}

	/** Handlers for `Bun.serve({ websocket })`. */
	get websocket(): Bun.WebSocketHandler<AuthGatewayTunnelSocket> {
		return {
			// The library answers an oversized message with 1009, which clients treat like 4009.
			maxPayloadLength: this.#limits.maxFrame,
			perMessageDeflate: false,
			open: ws => this.#open(ws),
			message: (ws, message) => this.#message(ws, message),
			drain: ws => {
				const drained = ws.data.drained;
				ws.data.drained = undefined;
				drained?.();
			},
			close: (ws, code) => this.#closed(ws, code),
		};
	}

	/** Tells every socket to go away: idle ones close now, busy ones after their turn. */
	drain(): void {
		for (const ws of this.#sockets) this.#goAway(ws, "drain", TunnelCloseCode.GoingAway);
	}

	#send(ws: TunnelWebSocket, frame: TunnelFrame): number {
		return ws.send(encodeTunnelFrame(frame));
	}

	#dropAnchor(socket: AuthGatewayTunnelSocket): void {
		const anchor = socket.anchor;
		if (!anchor) return;
		socket.anchor = undefined;
		anchor.body.fill(0);
		anchor.resp.fill(0);
	}

	#idle(ws: TunnelWebSocket): void {
		const { closing } = ws.data;
		if (closing) return ws.close(closing.code, closing.reason);
		clearTimeout(ws.data.idleTimer);
		ws.data.idleTimer = setTimeout(() => this.#goAway(ws, "idle", TunnelCloseCode.Idle), this.#limits.idleMs);
		ws.data.idleTimer.unref();
	}

	#open(ws: TunnelWebSocket): void {
		this.#sockets.add(ws);
		const limits = this.#limits;
		this.#send(ws, {
			type: "hello",
			lane: 0,
			seq: 0,
			hello: {
				v: 1,
				max_body: limits.maxBody,
				max_frame: limits.maxFrame,
				idle_ms: limits.idleMs,
				lifetime_ms: limits.lifetimeMs,
				anchors: true,
				lanes: 1,
			},
		});
		this.#idle(ws);
		ws.data.lifetimeTimer = setTimeout(
			() => this.#goAway(ws, "lifetime", TunnelCloseCode.Lifetime),
			limits.lifetimeMs,
		);
		ws.data.lifetimeTimer.unref();
	}

	#goAway(ws: TunnelWebSocket, reason: "drain" | "lifetime" | "idle", code: TunnelCloseCode): void {
		const socket = ws.data;
		if (socket.closing) return;
		socket.closing = { code, reason };
		this.#send(ws, { type: "goaway", lane: 0, seq: 0, reason });
		if (!socket.turn) ws.close(code, reason);
	}

	#closed(ws: TunnelWebSocket, code: number): void {
		const socket = ws.data;
		this.#sockets.delete(ws);
		clearTimeout(socket.idleTimer);
		clearTimeout(socket.lifetimeTimer);
		socket.turn?.abort.abort();
		socket.assembling = undefined;
		this.#dropAnchor(socket);
		socket.drained?.();
		logger.debug("auth-gateway tunnel closed", { peer: socket.caller.peer, code, lastSeq: socket.lastSeq });
	}

	#fail(ws: TunnelWebSocket, code: TunnelCloseCode, reason: string): void {
		ws.data.closing ??= { code, reason };
		ws.close(code, reason);
	}

	#refuse(ws: TunnelWebSocket, seq: number, code: string): void {
		this.#send(ws, { type: "res_err", lane: 0, seq, code, started: false });
	}

	#message(ws: TunnelWebSocket, message: string | Buffer): void {
		const socket = ws.data;
		if (typeof message === "string") return this.#fail(ws, TunnelCloseCode.Protocol, "text message");
		if (message.length > this.#limits.maxFrame) return this.#fail(ws, TunnelCloseCode.TooLarge, "frame too large");
		let frame: TunnelFrame;
		try {
			frame = decodeTunnelFrame(message);
		} catch (error) {
			if (!(error instanceof TunnelProtocolError)) throw error;
			return this.#fail(ws, TunnelCloseCode.Protocol, "bad frame");
		}
		switch (frame.type) {
			case "req": {
				if (frame.seq <= socket.lastSeq || (socket.lastSeq === 0 && frame.seq !== 1) || socket.assembling) {
					return this.#fail(ws, TunnelCloseCode.Protocol, "bad seq");
				}
				socket.lastSeq = frame.seq;
				if (frame.header.plen > this.#limits.maxBody + TUNNEL_PAYLOAD_SLACK) {
					return this.#fail(ws, TunnelCloseCode.TooLarge, "payload too large");
				}
				socket.assembling = { seq: frame.seq, header: frame.header, chunks: [], received: 0 };
				return this.#assemble(ws, frame.chunk);
			}
			case "req_more":
				if (socket.assembling?.seq !== frame.seq) return this.#fail(ws, TunnelCloseCode.Protocol, "stray chunk");
				return this.#assemble(ws, frame.chunk);
			case "cancel":
				if (socket.assembling?.seq === frame.seq) {
					socket.assembling = undefined;
					this.#refuse(ws, frame.seq, "cancelled");
				} else if (socket.turn?.seq === frame.seq) socket.turn.abort.abort();
				return;
			default:
				return this.#fail(ws, TunnelCloseCode.Protocol, "unexpected frame");
		}
	}

	#assemble(ws: TunnelWebSocket, chunk: Uint8Array): void {
		const socket = ws.data;
		const assembling = socket.assembling;
		if (!assembling) return;
		// The message buffer belongs to the socket library; keep a copy.
		assembling.chunks.push(chunk.slice());
		assembling.received += chunk.length;
		if (assembling.received > assembling.header.plen)
			return this.#fail(ws, TunnelCloseCode.Protocol, "payload overrun");
		if (assembling.received < assembling.header.plen) return;
		socket.assembling = undefined;
		const payload = assembling.chunks.length === 1 ? assembling.chunks[0] : Buffer.concat(assembling.chunks);
		const { seq, header } = assembling;
		// A request that raced GOAWAY moves to a new socket; one overlapping a turn goes over HTTP.
		if (socket.turn) return this.#refuse(ws, seq, socket.closing ? "draining" : "busy");
		clearTimeout(socket.idleTimer);
		void this.#serve(ws, seq, header, payload).catch(error => {
			logger.error("auth-gateway tunnel turn crashed", { peer: socket.caller.peer, seq, error: String(error) });
			this.#fail(ws, TunnelCloseCode.Protocol, "internal error");
		});
	}

	/** Takes a decode slot, waiting for one if need be; false once `signal` aborts the wait. */
	async #acquireDecode(signal: AbortSignal): Promise<boolean> {
		if (this.#decoding < this.#limits.maxConcurrentDecodes) {
			this.#decoding++;
			return true;
		}
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const grant = (): void => {
			signal.removeEventListener("abort", leave);
			resolve(true);
		};
		const leave = (): void => {
			this.#decodeWaiters.delete(grant);
			resolve(false);
		};
		signal.addEventListener("abort", leave, { once: true });
		this.#decodeWaiters.add(grant);
		return promise;
	}

	#releaseDecode(): void {
		for (const grant of this.#decodeWaiters) {
			this.#decodeWaiters.delete(grant);
			return grant();
		}
		this.#decoding--;
	}

	/**
	 * Rebuilds a request's body against the socket's anchor; undefined when `signal` aborted before
	 * the decode began. A failed decode drops the anchor.
	 */
	async #decode(
		ws: TunnelWebSocket,
		header: TunnelRequestHeader,
		payload: Uint8Array,
		signal: AbortSignal,
	): Promise<Uint8Array | undefined> {
		if (!(await this.#acquireDecode(signal))) return undefined;
		const socket = ws.data;
		// zstd reads the anchor off this thread: detached, a closing socket cannot zero it underneath.
		const anchor = socket.anchor;
		socket.anchor = undefined;
		let body: Uint8Array | undefined;
		try {
			body = await decodeTunnelDeltaAsync(header, payload, anchor);
			return body;
		} finally {
			this.#releaseDecode();
			socket.anchor = anchor;
			if (!body || ws.readyState !== WebSocket.OPEN) this.#dropAnchor(socket);
		}
	}

	/** Rebuilds one request, routes it, and streams the response back. */
	async #serve(ws: TunnelWebSocket, seq: number, header: TunnelRequestHeader, payload: Uint8Array): Promise<void> {
		const socket = ws.data;
		const wireBytes = payload.length;
		const query = header.path.indexOf("?");
		const pathname = query === -1 ? header.path : header.path.slice(0, query);
		const turn: Turn = { seq, abort: new AbortController() };
		socket.turn = turn;
		let refusal: string | undefined;
		let body: Uint8Array | undefined;
		let admission: AuthGatewayTunnelAdmission | undefined;
		if (!this.#paths.has(pathname)) refusal = "unsupported_path";
		else if (header.len > this.#limits.maxBody) refusal = "too_large";
		else if (socket.closing) refusal = "draining";
		else {
			admission = socket.caller.admit();
			if (!admission) {
				socket.turn = undefined;
				return this.#fail(ws, TunnelCloseCode.Unauthenticated, "unauthorized");
			}
			try {
				body = await this.#decode(ws, header, payload, turn.abort.signal);
			} catch (error) {
				if (!(error instanceof TunnelDeltaError)) {
					admission.release();
					socket.turn = undefined;
					throw error;
				}
				refusal = error.code;
			}
		}
		if (ws.readyState !== WebSocket.OPEN) {
			admission?.release();
			socket.turn = undefined;
			return;
		}
		if (turn.abort.signal.aborted) refusal = "cancelled";
		if (refusal !== undefined || !body || !admission) {
			admission?.release();
			socket.turn = undefined;
			logger.debug("auth-gateway tunnel refused", { peer: socket.caller.peer, seq, code: refusal, wireBytes });
			this.#refuse(ws, seq, refusal ?? "bad_delta");
			return this.#idle(ws);
		}

		const hit = header.base !== 0;
		this.#dropAnchor(socket);
		const anchor: TunnelAnchor = { seq, body, resp: NO_BYTES };
		socket.anchor = anchor;
		const requestHeaders = { ...socket.caller.headers };
		for (const name of TUNNEL_TURN_HEADERS) {
			if (Object.hasOwn(header.h, name)) requestHeaders[name] = header.h[name];
		}
		let sent = 0;
		let complete = false;
		try {
			const response = await this.#route(
				new Request(new URL(header.path, socket.caller.origin).href, {
					method: "POST",
					headers: requestHeaders,
					// Shared with the anchor, which is only zeroed under a turn when the socket is already gone.
					body,
					signal: turn.abort.signal,
				}),
				socket.caller.peer,
				admission.client,
			);
			const headers: Record<string, string> = {};
			response.headers.forEach((value, name) => {
				if (!Object.hasOwn(HOP_HEADERS, name)) headers[name] = value;
			});
			this.#send(ws, { type: "res_head", lane: 0, seq, status: response.status, h: headers });
			const outcome = await this.#streamBody(ws, seq, response, turn.abort.signal, anchor);
			sent = outcome.bytes;
			complete = outcome.complete;
		} finally {
			admission.release();
			socket.turn = undefined;
		}
		if (ws.readyState !== WebSocket.OPEN) return;
		this.#send(ws, { type: "res_end", lane: 0, seq, complete, bytes: sent });
		logger.debug("auth-gateway tunnel turn", {
			peer: socket.caller.peer,
			seq,
			wireBytes,
			rebuiltBytes: header.len,
			keep: header.keep,
			anchorHit: hit,
			responseBytes: sent,
			complete,
		});
		this.#idle(ws);
	}

	/**
	 * Sends the response body as one zstd stream and records its tail on
	 * `anchor` when it ran to completion.
	 */
	async #streamBody(
		ws: TunnelWebSocket,
		seq: number,
		response: Response,
		signal: AbortSignal,
		anchor: TunnelAnchor,
	): Promise<{ bytes: number; complete: boolean }> {
		const source = response.body;
		if (!source) return { bytes: 0, complete: true };
		const socket = ws.data;
		const maxChunk = this.#limits.maxFrame - 16;
		const compressor = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });
		let pending: Buffer[] = [];
		compressor.on("data", (chunk: Buffer) => pending.push(chunk));
		compressor.on("error", () => {});
		const sendPending = async (): Promise<void> => {
			if (pending.length === 0) return;
			const data = pending.length === 1 ? pending[0] : Buffer.concat(pending);
			pending = [];
			for (let offset = 0; offset < data.length; offset += maxChunk) {
				if (ws.readyState !== WebSocket.OPEN) return;
				const status = this.#send(ws, {
					type: "res_data",
					lane: 0,
					seq,
					chunk: data.subarray(offset, offset + maxChunk),
				});
				if (status === -1) {
					// The socket's buffer is full: wait for it to drain before reading more of the body.
					const { promise, resolve } = Promise.withResolvers<void>();
					socket.drained = resolve;
					await promise;
				}
			}
		};
		// Flushes run one at a time, in order, so frames leave in stream order.
		let flushing = Promise.resolve();
		const flush = (): Promise<void> => {
			flushing = flushing.then(async () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				compressor.flush(zlib.constants.ZSTD_e_flush, () => resolve());
				await promise;
				await sendPending();
			});
			return flushing;
		};
		const tail: Uint8Array[] = [];
		let tailBytes = 0;
		let bytes = 0;
		let unflushed = 0;
		let timer: NodeJS.Timeout | undefined;
		let complete = false;
		const reader = source.getReader();
		const onAbort = (): void => void reader.cancel().catch(() => {});
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value.length === 0) continue;
				bytes += value.length;
				tail.push(value);
				tailBytes += value.length;
				while (tail.length > 1 && tailBytes - tail[0].length >= TUNNEL_RESPONSE_DICTIONARY_BYTES) {
					tailBytes -= tail[0].length;
					tail.shift();
				}
				compressor.write(value);
				unflushed += value.length;
				if (unflushed >= FLUSH_BYTES) {
					clearTimeout(timer);
					timer = undefined;
					unflushed = 0;
					await flush();
				} else
					timer ??= setTimeout(() => {
						timer = undefined;
						unflushed = 0;
						void flush();
					}, FLUSH_DELAY_MS);
			}
			complete = !signal.aborted;
		} catch {
			// A route whose stream breaks mid-body ends the turn incomplete; the client sees a cut response.
			logger.debug("auth-gateway tunnel response broke", { peer: socket.caller.peer, seq });
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		}
		await flushing;
		if (bytes === 0) {
			compressor.destroy();
			return { bytes: 0, complete };
		}
		if (complete) {
			// The frame's last block arrives after the writable side finishes.
			const { promise, resolve } = Promise.withResolvers<void>();
			compressor.once("end", () => resolve());
			compressor.end();
			await promise;
			await sendPending();
			const joined = Buffer.concat(tail);
			if (socket.anchor === anchor) {
				anchor.resp = joined.subarray(Math.max(0, joined.length - TUNNEL_RESPONSE_DICTIONARY_BYTES));
			}
		} else {
			await flush();
			compressor.destroy();
		}
		return { bytes, complete };
	}

	/** Closes every socket and frees its anchor, cutting any turn still in flight. */
	close(): void {
		for (const ws of this.#sockets) {
			this.#goAway(ws, "drain", TunnelCloseCode.GoingAway);
			// 4000 promises the client nothing was dispatched; a cut turn must not carry it.
			if (ws.data.turn) ws.close(1001, "shutdown");
		}
	}
}
