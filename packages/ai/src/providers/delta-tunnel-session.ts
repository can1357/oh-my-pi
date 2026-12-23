/**
 * Client side of the `omp-tunnel.v1` WebSocket tunnel: one socket per logical
 * session, one request in flight, and a socket-local anchor so each request
 * after the first sends only what changed.
 */
import * as zlib from "node:zlib";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import {
	decodeTunnelFrame,
	encodeTunnelDeltaAsync,
	encodeTunnelFrame,
	TUNNEL_DEFAULT_MAX_FRAME,
	TUNNEL_PAYLOAD_SLACK,
	TUNNEL_RESPONSE_DICTIONARY_BYTES,
	TUNNEL_SUBPROTOCOL,
	type TunnelAnchor,
	TunnelCloseCode,
	type TunnelFrame,
	type TunnelHello,
	tunnelBodySum,
	tunnelRequestFrames,
	tunnelRequestOverhead,
} from "./delta-tunnel-frame";
import {
	ResponsesWebSocketConnection,
	type ResponsesWebSocketFrameCodec,
	ResponsesWebSocketTransportError,
} from "./responses-websocket-connection";

/** A socket idle longer than this is closed; the server drops its anchor at the same age. */
const IDLE_REUSE_MS = 5 * 60_000;
/** Margin under the server's own idle limit, so the client closes first. */
const IDLE_MARGIN_MS = 5_000;
/** Consecutive rejected anchors before a logical session stops sending deltas. */
const STALE_ANCHOR_LIMIT = 3;
/** Consecutive connect failures that never reached the server before a logical session sticks to HTTP. */
const CONNECT_FAILURE_LIMIT = 2;
/** How long an origin is not asked for new sockets after refusing an upgrade without `Retry-After`. */
const ORIGIN_COOLDOWN_MS = 5 * 60_000;
/** How long a cancelled turn may take to end before the socket is dropped. */
const CANCEL_DRAIN_MS = 2_000;
/**
 * How long a request waits for its session's previous turn to end on the wire before it goes over
 * HTTP. A consumer returns at the terminal event, a moment before `RES_END` arrives, and the next
 * turn must not lose the anchor to that race. The bound sits just past the 2.5 s a provider drains
 * a finished response before aborting it, so a stuck stream costs a caller this much at most.
 * Only a request that continues the turn in flight waits; an unrelated one gains nothing from it.
 */
const BUSY_WAIT_MS = 3_000;
const HEARTBEAT = { intervalMs: 20_000, pongTimeoutMs: 60_000 };
const NO_BYTES = new Uint8Array(0);

const TUNNEL_CODEC: ResponsesWebSocketFrameCodec = {
	encode: frame => encodeTunnelFrame(frame as unknown as TunnelFrame),
	decode: data => {
		if (typeof data === "string") throw new Error("tunnel frames are binary");
		return decodeTunnelFrame(data) as unknown as Record<string, unknown>;
	},
	isTerminal: frame => frame.type === "res_end" || frame.type === "res_err",
};

/** One request as the HTTP transport would have sent it. */
export interface DeltaTunnelRequest {
	/** Path with optional query. */
	path: string;
	/** Per-turn headers, lower-case names. */
	headers: Record<string, string>;
	/** Owned by the session once the server accepted it: kept as the anchor and zeroed when that is dropped. */
	body: Uint8Array;
	signal?: AbortSignal;
}

export interface DeltaTunnelResponse {
	status: number;
	headers: Record<string, string>;
	body: ReadableStream<Uint8Array>;
}

/**
 * The tunnel did not dispatch the request: nothing reached a provider, so the
 * caller may send it another way.
 */
export class DeltaTunnelUnsentError extends Error {
	constructor(
		/**
		 * `connect` counts against the session's connect-failure limit. `socket`
		 * means this socket was going away and a fresh one may take the request.
		 * `too_slow` means the upload missed the server's assembly deadline.
		 */
		readonly reason: "connect" | "socket" | "too_large" | "refused" | "too_slow",
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "DeltaTunnelUnsentError";
	}
}

function closeCodeOf(error: unknown): number | undefined {
	if (!(error instanceof ResponsesWebSocketTransportError)) return undefined;
	const cause = error.cause;
	return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "number"
		? cause.code
		: undefined;
}

function zeroAnchor(anchor: TunnelAnchor): void {
	anchor.body.fill(0);
	anchor.resp.fill(0);
}

/** One tunnel socket and the anchor it shares with the server. */
export class DeltaTunnelSession {
	readonly connection: ResponsesWebSocketConnection;
	#hello = Promise.withResolvers<TunnelHello>();
	#limits?: TunnelHello;
	#anchor?: TunnelAnchor;
	#encoding?: TunnelAnchor;
	#seq = 0;
	#state: "open" | "draining" | "closed" = "open";
	#onClosed?: () => void;
	#turnEnd?: PromiseWithResolvers<void>;
	#turnBody?: Uint8Array;
	#helloTimeoutMs: number;

	constructor(
		url: string,
		readonly headers: Record<string, string>,
		proxy: string | undefined,
		connectTimeoutMs: number,
	) {
		this.#helloTimeoutMs = connectTimeoutMs;
		// A socket that dies before HELLO rejects with nobody awaiting it yet.
		this.#hello.promise.catch(() => {});
		this.connection = new ResponsesWebSocketConnection({
			url,
			headers,
			proxy,
			connectTimeoutMs,
			// Pongs refresh the last-inbound stamp, so an idle socket stays provably alive.
			maxIdleReuseMs: HEARTBEAT.pongTimeoutMs,
			messageQueueCapacity: 4096,
			heartbeat: HEARTBEAT,
			inspectUpgradeResponse: true,
			protocols: [TUNNEL_SUBPROTOCOL],
			codec: TUNNEL_CODEC,
			controlFrames: {
				consume: record => {
					const frame = record as unknown as TunnelFrame;
					if (frame.type === "hello") {
						this.#limits = frame.hello;
						this.#hello.resolve(frame.hello);
						return true;
					}
					if (frame.type === "goaway") {
						if (this.#state === "open") this.#state = "draining";
						return true;
					}
					if (frame.type === "anchor_drop") {
						if (this.#anchor?.seq === frame.seq) this.#dropAnchor();
						return true;
					}
					return false;
				},
				closed: error => {
					this.#hello.reject(error);
					this.#dropAnchor();
				},
			},
		});
	}

	/** Whether a request is connecting, in flight, or still streaming its response. */
	get busy(): boolean {
		return this.#turnEnd !== undefined;
	}

	/** Resolves when the turn in flight has ended and the socket is free again; undefined while idle. */
	get turnEnd(): Promise<void> | undefined {
		return this.#turnEnd?.promise;
	}

	#endTurn(): void {
		this.#turnEnd?.resolve();
		this.#turnEnd = undefined;
		this.#turnBody = undefined;
	}

	/**
	 * Whether `body` may continue the turn in flight, so it would travel as a delta once that turn
	 * ends. A follow-up turn resends the conversation and is at least about as large; a side request
	 * (title, classifier) is a fraction of it and gains nothing from waiting. Not a prefix test: a
	 * moved cache marker can change the first message while the delta stays small.
	 */
	continuesTurn(body: Uint8Array): boolean {
		const turn = this.#turnBody;
		return turn !== undefined && body.length * 2 >= turn.length;
	}

	/** `HELLO`, or a connect failure when an open socket stays silent past the connect timeout. */
	async #awaitHello(): Promise<TunnelHello> {
		const silent = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => silent.reject(new ResponsesWebSocketTransportError("timeout", "connect", "tunnel sent no HELLO")),
			this.#helloTimeoutMs,
		);
		try {
			return await Promise.race([this.#hello.promise, silent.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Whether the socket can take another request. */
	get reusable(): boolean {
		return !this.#turnEnd && this.#state === "open" && this.connection.isHealthyForReuse();
	}

	#closedError(): ResponsesWebSocketTransportError {
		return (
			this.connection.closedError ??
			new ResponsesWebSocketTransportError("closed", "stream", "websocket closed (released)")
		);
	}

	#assertOpenForSend(): void {
		if (this.#state === "closed") throw this.#closedError();
		if (this.#state === "draining" || !this.connection.isOpen()) {
			throw new DeltaTunnelUnsentError(
				"socket",
				this.#state === "draining" ? "tunnel socket is draining" : "tunnel socket closed",
				{ cause: this.connection.closedError },
			);
		}
	}

	#encode(
		body: Uint8Array,
		anchor: TunnelAnchor | undefined,
		signal: AbortSignal | undefined,
	): Promise<{ base: number; keep: number; payload: Uint8Array }> {
		if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
		if (this.#state === "closed") return Promise.reject(this.#closedError());
		this.#encoding = anchor;
		const result = Promise.withResolvers<{ base: number; keep: number; payload: Uint8Array }>();
		let settled = false;
		const cleanup = (): void => {
			signal?.removeEventListener("abort", onAbort);
			if (this.#onClosed === onClosed) this.#onClosed = undefined;
		};
		const onAbort = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
			result.reject(signal?.reason ?? new Error("aborted"));
		};
		const onClosed = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
			result.reject(signal?.aborted ? (signal.reason ?? new Error("aborted")) : this.#closedError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#onClosed = onClosed;
		void encodeTunnelDeltaAsync(body, anchor).then(
			delta => {
				if (this.#encoding === anchor) this.#encoding = undefined;
				if (anchor && this.#anchor !== anchor) zeroAnchor(anchor);
				if (settled) return;
				settled = true;
				cleanup();
				if (signal?.aborted) result.reject(signal.reason ?? new Error("aborted"));
				else result.resolve(delta);
			},
			error => {
				if (this.#encoding === anchor) this.#encoding = undefined;
				if (anchor && this.#anchor !== anchor) zeroAnchor(anchor);
				if (settled) {
					logger.debug("delta tunnel encode rejected after interruption", { error: String(error) });
					return;
				}
				settled = true;
				cleanup();
				result.reject(signal?.aborted ? (signal.reason ?? error) : error);
			},
		);
		return result.promise;
	}

	/** How long the server keeps this socket without a request; undefined before `HELLO`. */
	get idleMs(): number | undefined {
		return this.#limits?.idle_ms;
	}

	/** Bytes of the anchor body, for tests and diagnostics; never the content. */
	get anchorBytes(): number {
		return this.#anchor?.body.length ?? 0;
	}

	#dropAnchor(): void {
		const anchor = this.#anchor;
		this.#anchor = undefined;
		if (anchor && anchor !== this.#encoding) zeroAnchor(anchor);
	}

	/**
	 * Sends `request` and resolves once the server answered `RES_HEAD`.
	 *
	 * @param options.anchors Whether to encode against the socket's anchor.
	 * @param options.onAnchorResult Told whether a sent anchor was accepted or refused as stale.
	 * @param options.onSend Told the bytes each attempt put on the wire.
	 * @throws DeltaTunnelUnsentError when the server provably dispatched nothing.
	 * @throws ResponsesWebSocketTransportError when the socket failed after the request was sent.
	 */
	async request(
		request: DeltaTunnelRequest,
		options: {
			anchors: boolean;
			onAnchorResult?: (accepted: boolean) => void;
			onSend?: (wireBytes: number) => void;
		},
	): Promise<DeltaTunnelResponse> {
		if (this.#turnEnd) throw new DeltaTunnelUnsentError("refused", "tunnel request already in progress");
		this.#turnEnd = Promise.withResolvers<void>();
		this.#turnBody = request.body;
		let handedOff = false;
		const signal = request.signal;
		// Before RES_HEAD an abort drops the socket: the server cancels with it and nothing is left to drain.
		const onAbort = (): void => this.close();
		try {
			let limits: TunnelHello;
			try {
				await this.connection.connect(signal);
				signal?.addEventListener("abort", onAbort, { once: true });
				limits = await this.#awaitHello();
			} catch (error) {
				if (signal?.aborted) throw signal.reason ?? error;
				if (this.#state === "closed") throw error;
				throw new DeltaTunnelUnsentError("connect", "tunnel connection failed", { cause: error });
			}
			this.#assertOpenForSend();
			if (request.body.length > limits.max_body) {
				throw new DeltaTunnelUnsentError("too_large", "request body exceeds the tunnel limit");
			}
			const maxFrame = limits.max_frame > 0 ? limits.max_frame : TUNNEL_DEFAULT_MAX_FRAME;
			let anchor = options.anchors && limits.anchors ? this.#anchor : undefined;
			for (;;) {
				const seq = ++this.#seq;
				const { base, keep, payload } = await this.#encode(request.body, anchor, signal);
				if (signal?.aborted) throw signal.reason ?? new Error("aborted");
				this.#assertOpenForSend();
				// A server closes on a larger payload outright, which would leave the request ambiguous.
				if (payload.length > limits.max_body + TUNNEL_PAYLOAD_SLACK) {
					throw new DeltaTunnelUnsentError("too_large", "request payload exceeds the tunnel limit");
				}
				const frames = tunnelRequestFrames(
					seq,
					{
						path: request.path,
						h: request.headers,
						base,
						keep,
						len: request.body.length,
						sum: tunnelBodySum(request.body),
					},
					payload,
					maxFrame,
				);
				let wireBytes = 0;
				for (const frame of frames) {
					if (frame.type === "req") wireBytes += tunnelRequestOverhead(seq, frame.header) + frame.chunk.length;
					else if (frame.type === "req_more") wireBytes += tunnelRequestOverhead(seq) + frame.chunk.length;
				}
				options.onSend?.(wireBytes);
				const [head, ...more] = frames as unknown as Record<string, unknown>[];
				const events = this.connection.streamRequest({ send: head, more }, {});
				let first: TunnelFrame;
				try {
					const next = await events.next();
					if (next.done) throw new ResponsesWebSocketTransportError("closed", "before-terminal", "tunnel closed");
					first = next.value as unknown as TunnelFrame;
				} catch (error) {
					await events.return(undefined);
					if (signal?.aborted) throw signal.reason ?? error;
					if (error instanceof ResponsesWebSocketTransportError) {
						// Nothing left the socket, or the server refused the message itself.
						if (error.reason === "unavailable") {
							throw new DeltaTunnelUnsentError("socket", "tunnel socket is unavailable", { cause: error });
						}
						if (error.reason === "send" || error.reason === "busy") {
							throw new DeltaTunnelUnsentError("connect", "tunnel socket is unavailable", { cause: error });
						}
						// A size close (1009/4009) is ambiguous here: this request's messages respect the limits,
						// so the close is not provably about it, and it may have been dispatched. It falls through.
						const code = closeCodeOf(error);
						// The server closes with these only while no turn is in flight: the request raced the close.
						if (
							code === TunnelCloseCode.GoingAway ||
							code === TunnelCloseCode.Idle ||
							code === TunnelCloseCode.Lifetime
						) {
							throw new DeltaTunnelUnsentError("socket", "tunnel socket went away", { cause: error });
						}
					}
					this.close();
					throw error;
				}
				if (first.type === "res_err" && first.seq === seq) {
					await events.return(undefined);
					if (first.started) {
						this.close();
						throw new ResponsesWebSocketTransportError(
							"protocol",
							"stream",
							`tunnel refused a request it may have started (${first.code})`,
						);
					}
					if (first.code === "base_unknown" || first.code === "bad_delta") {
						this.#dropAnchor();
						if (anchor) {
							options.onAnchorResult?.(false);
							// The server dispatched nothing: one full resend is exact, not a replay.
							anchor = undefined;
							continue;
						}
					}
					if (first.code === "draining") {
						if (this.#state === "open") this.#state = "draining";
						throw new DeltaTunnelUnsentError("socket", "tunnel socket is draining");
					}
					if (first.code === "upload_timeout") {
						this.close();
						throw new DeltaTunnelUnsentError("too_slow", "tunnel upload missed the server's deadline");
					}
					throw new DeltaTunnelUnsentError("refused", `tunnel refused the request (${first.code})`);
				}
				if (first.type !== "res_head" || first.seq !== seq) {
					await events.return(undefined);
					this.close();
					throw new ResponsesWebSocketTransportError("protocol", "stream", "unexpected tunnel frame");
				}
				if (anchor) options.onAnchorResult?.(true);
				// Both ends now hold this body; the response tail joins it at RES_END.
				this.#dropAnchor();
				const installed: TunnelAnchor | undefined = limits.anchors
					? { seq, body: request.body, resp: NO_BYTES }
					: undefined;
				this.#anchor = installed;
				handedOff = true;
				signal?.removeEventListener("abort", onAbort);
				return {
					status: first.status,
					headers: first.h,
					body: this.#responseBody(seq, events, installed, signal),
				};
			}
		} finally {
			if (!handedOff) {
				signal?.removeEventListener("abort", onAbort);
				this.#endTurn();
			}
		}
	}

	/** The turn's response bytes; the session is busy until this stream settles. */
	#responseBody(
		seq: number,
		events: AsyncGenerator<Record<string, unknown>>,
		anchor: TunnelAnchor | undefined,
		signal: AbortSignal | undefined,
	): ReadableStream<Uint8Array> {
		let cancelled = false;
		let cancelTimer: NodeJS.Timeout | undefined;
		const cancel = (): void => {
			if (cancelled) return;
			cancelled = true;
			try {
				this.connection.sendControl({ type: "cancel", lane: 0, seq });
			} catch {
				// Socket already gone; the pump sees the close.
			}
			cancelTimer = setTimeout(() => this.close(), CANCEL_DRAIN_MS);
			cancelTimer.unref();
		};
		let onAbort: (() => void) | undefined;
		return new ReadableStream<Uint8Array>({
			start: controller => {
				onAbort = () => {
					if (cancelled) return;
					cancel();
					controller.error(signal?.reason);
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) onAbort();
				const decoder = zlib.createZstdDecompress();
				const tail: Uint8Array[] = [];
				let tailBytes = 0;
				let decoded = 0;
				let sawData = false;
				let failure: unknown;
				decoder.on("data", (chunk: Buffer) => {
					decoded += chunk.length;
					if (anchor) {
						tail.push(chunk);
						tailBytes += chunk.length;
						while (tail.length > 1 && tailBytes - tail[0].length >= TUNNEL_RESPONSE_DICTIONARY_BYTES) {
							tailBytes -= tail[0].length;
							tail.shift();
						}
					}
					if (!cancelled) controller.enqueue(chunk);
				});
				decoder.on("error", error => {
					failure ??= error;
				});
				const write = (chunk: Uint8Array): Promise<void> => {
					const { promise, resolve } = Promise.withResolvers<void>();
					decoder.write(chunk, () => resolve());
					return promise;
				};
				const pump = async (): Promise<void> => {
					let end: Extract<TunnelFrame, { type: "res_end" }> | undefined;
					try {
						for await (const record of events) {
							const frame = record as unknown as TunnelFrame;
							if (frame.seq !== seq)
								throw new ResponsesWebSocketTransportError(
									"protocol",
									"stream",
									"tunnel frame for another request",
								);
							if (frame.type === "res_data") {
								sawData = true;
								await write(frame.chunk);
								if (failure) throw failure;
							} else if (frame.type === "res_end") end = frame;
							else throw new ResponsesWebSocketTransportError("protocol", "stream", "unexpected tunnel frame");
						}
						if (!end)
							throw new ResponsesWebSocketTransportError(
								"closed",
								"before-terminal",
								"tunnel closed before the response ended",
							);
						if (end.complete && sawData) {
							const ended = Promise.withResolvers<void>();
							decoder.once("end", () => ended.resolve());
							decoder.once("error", () => ended.resolve());
							decoder.end();
							await ended.promise;
							if (failure) throw failure;
						} else decoder.destroy();
						if (anchor && this.#anchor === anchor && end.complete && decoded === end.bytes) {
							const joined = Buffer.concat(tail);
							anchor.resp = joined.subarray(Math.max(0, joined.length - TUNNEL_RESPONSE_DICTIONARY_BYTES));
						}
						if (cancelled) return;
						if (end.complete) controller.close();
						else
							controller.error(
								new ResponsesWebSocketTransportError(
									"closed",
									"before-terminal",
									"tunnel response was cut short",
								),
							);
					} catch (error) {
						decoder.destroy();
						this.close();
						if (!cancelled) controller.error(error);
					} finally {
						clearTimeout(cancelTimer);
						if (onAbort) signal?.removeEventListener("abort", onAbort);
						this.#endTurn();
						this.onIdle?.();
					}
				};
				void pump();
			},
			cancel,
		});
	}

	/** Called when a turn's response settled and the socket may be reused. */
	onIdle?: () => void;

	close(): void {
		this.#state = "closed";
		this.#dropAnchor();
		this.connection.close("released");
		const onClosed = this.#onClosed;
		this.#onClosed = undefined;
		onClosed?.();
	}
}

/** Where a logical session's tunnel lives. */
export interface DeltaTunnelScope {
	/** `ws(s)://` URL of the tunnel route. */
	url: string;
	sessionId: string;
	/**
	 * Optional sub-pool key within `(url, sessionId)` (for example, a provider id when multiple
	 * `pi-native` providers share one gateway URL under different routing headers) so switching
	 * between them does not tear down each other's sockets and anchors.
	 */
	lane?: string;
	/** Credential and routing headers sent on the upgrade; a change replaces the socket. */
	headers: Record<string, string>;
	proxy?: string;
	connectTimeoutMs: number;
}

interface PooledSession {
	session: DeltaTunnelSession;
	timer?: NodeJS.Timeout;
}

interface LogicalSession {
	sessionId: string;
	released: boolean;
	httpOnly: boolean;
	connectFailures: number;
	staleAnchors: number;
	anchorsDisabled: boolean;
	pooled?: PooledSession;
}

function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
	const names = Object.keys(a);
	return names.length === Object.keys(b).length && names.every(name => a[name] === b[name]);
}

/** What a refused upgrade cools down: this origin for these credentials; a refreshed token is a new key. */
function cooldownKey(origin: string, headers: Record<string, string>): string {
	return JSON.stringify([origin, ...Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
}

/** The refusal's `Retry-After` in whole seconds, capped at the default cool-down. */
function cooldownMs(headers: Headers | undefined): number {
	const seconds = Number(headers?.get("retry-after") ?? Number.NaN);
	return Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds * 1_000, ORIGIN_COOLDOWN_MS) : ORIGIN_COOLDOWN_MS;
}

/** Per-process pool: which logical sessions use the tunnel, and their sockets. */
export class DeltaTunnelSessions {
	#sessions = new Map<string, LogicalSession>();
	#cooldownUntil = new Map<string, number>();
	#unregisterCleanup?: () => void;

	/** @param busyWaitMs How long a request waits for its session's previous turn to end before using HTTP. */
	constructor(readonly busyWaitMs = BUSY_WAIT_MS) {}

	/** Wire bytes of the requests sent so far, for diagnostics and tests. */
	wireRequestBytes = 0;

	/**
	 * Sends `request` through the tunnel of `scope`'s session.
	 *
	 * @returns undefined when the tunnel dispatched nothing and the caller must use HTTP.
	 * @throws ResponsesWebSocketTransportError when the socket failed after the request was sent.
	 */
	async fetch(scope: DeltaTunnelScope, request: DeltaTunnelRequest): Promise<DeltaTunnelResponse | undefined> {
		const origin = new URL(scope.url).origin;
		const key = JSON.stringify([scope.url, scope.sessionId, scope.lane ?? null]);
		let entry = this.#sessions.get(key);
		if (!entry) {
			entry = {
				sessionId: scope.sessionId,
				released: false,
				httpOnly: false,
				connectFailures: 0,
				staleAnchors: 0,
				anchorsDisabled: false,
			};
			this.#sessions.set(key, entry);
		}
		if (entry.httpOnly) return undefined;
		// A request that raced a closing socket gets one more socket, not HTTP.
		return (await this.#attempt(entry, origin, scope, request, true)) ?? undefined;
	}

	/** One try on the session's socket; null asks for HTTP. */
	async #attempt(
		entry: LogicalSession,
		origin: string,
		scope: DeltaTunnelScope,
		request: DeltaTunnelRequest,
		mayRetry: boolean,
	): Promise<DeltaTunnelResponse | null> {
		const turnEnd = entry.pooled?.session.turnEnd;
		if (turnEnd && entry.pooled?.session.continuesTurn(request.body)) {
			// A session's turns follow one another: the previous one is finished for its consumer, or
			// just cancelled, and its end is about to arrive. Waiting keeps the socket and its anchor.
			const signal = request.signal;
			signal?.throwIfAborted();
			const bound = Promise.withResolvers<void>();
			const timer = setTimeout(bound.resolve, this.busyWaitMs);
			const onAbort = (): void => bound.reject(signal?.reason);
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				await Promise.race([turnEnd, bound.promise]);
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		}
		if (entry.released) {
			throw new ResponsesWebSocketTransportError("closed", "stream", "websocket closed (released)");
		}
		let pooled = entry.pooled;
		if (pooled) {
			// Still streaming past the bound, or taken by another waiter: a concurrent request goes over HTTP.
			if (pooled.session.busy) return null;
			clearTimeout(pooled.timer);
			if (!pooled.session.reusable || !sameHeaders(pooled.session.headers, scope.headers)) {
				pooled.session.close();
				if (entry.pooled === pooled) entry.pooled = undefined;
				pooled = entry.pooled;
			}
		}
		const cooling = cooldownKey(origin, scope.headers);
		if (!pooled) {
			// A cool-down only holds back new sockets; a session keeps the one it has.
			const until = this.#cooldownUntil.get(cooling);
			if (until !== undefined) {
				if (until > Date.now()) return null;
				this.#cooldownUntil.delete(cooling);
			}
			pooled = {
				session: new DeltaTunnelSession(scope.url, scope.headers, scope.proxy, scope.connectTimeoutMs),
			};
			entry.pooled = pooled;
			this.#unregisterCleanup ??= postmortem.register("delta-tunnel", () => this.close());
		}
		const owned = entry;
		const leased = pooled;
		leased.session.onIdle = () => {
			if (owned.released || owned.pooled !== leased) return;
			if (!leased.session.reusable) {
				leased.session.close();
				owned.pooled = undefined;
				return;
			}
			const idle = Math.min(IDLE_REUSE_MS, (leased.session.idleMs ?? IDLE_REUSE_MS) - IDLE_MARGIN_MS);
			leased.timer = setTimeout(
				() => {
					if (owned.pooled === leased) owned.pooled = undefined;
					leased.session.close();
				},
				Math.max(0, idle),
			);
			leased.timer.unref();
		};
		try {
			const response = await leased.session.request(request, {
				anchors: !owned.anchorsDisabled,
				onSend: bytes => {
					this.wireRequestBytes += bytes;
				},
				onAnchorResult: accepted => {
					if (accepted) owned.staleAnchors = 0;
					else if (++owned.staleAnchors >= STALE_ANCHOR_LIMIT) owned.anchorsDisabled = true;
				},
			});
			owned.connectFailures = 0;
			return response;
		} catch (error) {
			if (!(error instanceof DeltaTunnelUnsentError)) {
				// Something on the path refuses messages this session's requests need: don't fail every turn on it.
				const code = closeCodeOf(error);
				if (code === 1009 || code === TunnelCloseCode.TooLarge) owned.httpOnly = true;
				throw error;
			}
			if (error.reason === "socket") {
				leased.session.close();
				if (owned.pooled === leased) owned.pooled = undefined;
				if (owned.released) {
					throw new ResponsesWebSocketTransportError("closed", "stream", "websocket closed (released)");
				}
				return mayRetry ? this.#attempt(entry, origin, scope, request, false) : null;
			}
			if (error.reason === "too_slow") {
				// This link can't deliver the session's full request within the server's deadline, and
				// without one the session never gets an anchor to send deltas against.
				if (owned.pooled === leased) owned.pooled = undefined;
				owned.httpOnly = true;
				return null;
			}
			if (error.reason === "connect") {
				leased.session.close();
				if (owned.pooled === leased) owned.pooled = undefined;
				const cause = error.cause;
				const refusal = cause instanceof ResponsesWebSocketTransportError && cause.reason === "upgrade";
				// A status proves the path reaches the server; the refusal (expired token, old release, socket
				// cap, restart) is the server's state for these credentials and passes, so it never makes the
				// session HTTP-only. Only a path that never reaches the server counts toward that.
				if (!refusal || cause.status === undefined) {
					if (++owned.connectFailures >= CONNECT_FAILURE_LIMIT) owned.httpOnly = true;
				}
				if (refusal) {
					const now = Date.now();
					for (const [stale, until] of this.#cooldownUntil) if (until <= now) this.#cooldownUntil.delete(stale);
					this.#cooldownUntil.set(cooling, now + cooldownMs(cause.headers));
				}
				logger.debug("delta tunnel connect failed", { origin, httpOnly: owned.httpOnly });
			} else leased.session.onIdle?.();
			return null;
		}
	}

	/** Closes the sockets of `sessionId`, or of every session. */
	releaseSession(sessionId?: string): void {
		for (const [key, entry] of this.#sessions) {
			if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
			entry.released = true;
			clearTimeout(entry.pooled?.timer);
			entry.pooled?.session.close();
			this.#sessions.delete(key);
		}
	}

	close(): void {
		this.releaseSession();
		this.#cooldownUntil.clear();
		this.#unregisterCleanup?.();
		this.#unregisterCleanup = undefined;
	}
}
