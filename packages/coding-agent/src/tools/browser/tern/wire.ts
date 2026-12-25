/**
 * Client for the Tern session daemon (or any {@link TernTransport}: omp's WebKit host speaks the same protocol over
 * stdio), Tern's JSON script protocol (`crates/tern/src/daemon/json.rs` in stencil): frames of a `u32` LE length then
 * one UTF-8 JSON object. omp greets `{"hello":{}}` and waits for `{"welcome":{"ops":[…]}}` listing the request kinds
 * this Tern answers (an older Tern lists none and answers only `browser`). Requests are `{"id":N,KIND:REQUEST}`,
 * answered `{"id":N,KIND:ANSWER}` with ANSWER `{"ok": result}` or `{"error": {"kind", "message"}}`:
 * - `browser`: Tern's browser op protocol, REQUEST `{"op": …}`.
 * - `fork`: REQUEST `{"block":P,"dir":"right"|"down","tab":true}` opens `omp --fork` of pane P beside it, or in a tab
 *   of its own after P's (a Tern from before `tab` splits instead); result `{"block":M}`, plus `"tab":T`.
 * - `stencil`: REQUEST `{}` asks for an access token of the Stencil account Tern is signed in to; result
 *   `{"token":T,"expires":E}` (Unix seconds), or a `signed_out` error.
 * Unknown members and message kinds are skipped, so omp is not tied to a Tern build.
 */
import * as net from "node:net";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { ToolError } from "../../tool-errors";

/** Frames larger than this are a protocol error (the daemon's own cap). */
const MAX_FRAME_BYTES = 256 << 20;
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Abandoned ops whose late answers are still of interest, at most this many. */
const ABANDONED_LIMIT = 256;

/** The protocol's `error.kind` values (`unresponsive`: omp's WebKit host, the page's web process stopped answering). */
const PROTOCOL_ERROR_KINDS = [
	"invalid",
	"not_found",
	"not_agent",
	"no_window",
	"window_closed",
	"unsupported",
	"js",
	"failed",
	"unresponsive",
	"signed_out",
] as const;

/** Error kinds a Tern request answers with, plus the client's own failures. */
export type TernErrorKind = (typeof PROTOCOL_ERROR_KINDS)[number] | "connect" | "closed" | "timeout" | "protocol";

/** Error kinds meaning "this Tern cannot host a browser for omp right now". */
const UNAVAILABLE_KINDS: Partial<Record<TernErrorKind, true>> = { no_window: true, unsupported: true, connect: true };

/** A failed Tern request or connection. Its `name` stays `ToolError`: omp's WebKit host raises these too. */
export class TernError extends ToolError {
	constructor(
		readonly kind: TernErrorKind,
		message: string,
	) {
		super(message);
	}
}

/** A navigation ran out of time after its document had committed: the block shows that page, still loading. */
export class TernPageUnfinishedError extends ToolError {
	constructor(
		message: string,
		/** Address of the committed document. */
		readonly url: string,
	) {
		super(message);
	}
}

/** Whether `error` says Tern cannot host a browser at all (auto mode falls back to Chromium). */
export function isTernUnavailable(error: unknown): error is TernError {
	return error instanceof TernError && UNAVAILABLE_KINDS[error.kind] === true;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** `message` as a frame: `u32` LE length then its JSON. Throws what `JSON.stringify` throws (cycles, bigints). */
function encodeTernFrame(message: object): Uint8Array {
	const text = JSON.stringify(message);
	const frame = new Uint8Array(4 + Buffer.byteLength(text, "utf8"));
	const { written } = UTF8_ENCODER.encodeInto(text, frame.subarray(4));
	new DataView(frame.buffer).setUint32(0, written, true);
	return frame;
}

/** Request kinds whose answers the client correlates by id. */
export type TernChannel = "browser" | "fork" | "stencil";

/** A reply the client understands; a kind it does not know (a newer Tern's) is `other`. */
export type TernReply =
	| { type: "welcome"; ops: string[]; revision?: number }
	| { type: TernChannel; id: number; answer: unknown }
	| { type: "other" };

/** Decode one reply payload; throws a `protocol` error (naming `product`) when it is not a JSON object or lacks an id. */
export function decodeTernReply(payload: Uint8Array, product = "Tern"): TernReply {
	let reply: unknown;
	try {
		reply = JSON.parse(UTF8_DECODER.decode(payload));
	} catch (error) {
		throw new TernError("protocol", `${product} sent a frame that is not JSON: ${errorMessage(error)}`);
	}
	if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
		throw new TernError("protocol", `${product} sent a frame that is not a JSON object`);
	}
	if ("welcome" in reply) {
		const welcome = reply.welcome;
		if (!welcome || typeof welcome !== "object") return { type: "welcome", ops: [] };
		const ops =
			"ops" in welcome && Array.isArray(welcome.ops)
				? welcome.ops.filter((op): op is string => typeof op === "string")
				: [];
		if ("revision" in welcome && typeof welcome.revision === "number") {
			return { type: "welcome", ops, revision: welcome.revision };
		}
		return { type: "welcome", ops };
	}
	const channel =
		"browser" in reply ? "browser" : "fork" in reply ? "fork" : "stencil" in reply ? "stencil" : undefined;
	if (!channel) return { type: "other" };
	const id = "id" in reply ? reply.id : undefined;
	if (typeof id !== "number") throw new TernError("protocol", `${product} sent a ${channel} answer without an id`);
	return { type: channel, id, answer: (reply as Record<string, unknown>)[channel] };
}

/**
 * Incremental splitter of the byte stream into frame payloads. Chunks are queued and each frame assembled once when
 * complete, so a large frame arriving in many chunks costs linear, not quadratic, copying.
 */
export class TernFrameReader {
	readonly #chunks: Uint8Array[] = [];
	/** Bytes of `#chunks[0]` already consumed. */
	#head = 0;
	#buffered = 0;
	/** The current frame's payload length once its header was consumed. */
	#length: number | undefined;

	/** `product` names the sender in the error for an oversized frame. */
	constructor(readonly product = "Tern") {}

	/** Append `chunk` and return every complete payload it finished. */
	push(chunk: Uint8Array): Uint8Array[] {
		if (chunk.length > 0) {
			this.#chunks.push(chunk);
			this.#buffered += chunk.length;
		}
		const payloads: Uint8Array[] = [];
		for (;;) {
			if (this.#length === undefined) {
				if (this.#buffered < 4) break;
				const header = this.#take(4);
				const length = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, true);
				if (length > MAX_FRAME_BYTES) {
					throw new TernError(
						"protocol",
						`${this.product} sent a ${length}-byte frame (limit ${MAX_FRAME_BYTES})`,
					);
				}
				this.#length = length;
			}
			if (this.#buffered < this.#length) break;
			payloads.push(this.#take(this.#length));
			this.#length = undefined;
		}
		return payloads;
	}

	/** Consume `count` buffered bytes (a view when they sit in one chunk, else one copy). */
	#take(count: number): Uint8Array {
		this.#buffered -= count;
		let out: Uint8Array | undefined;
		let filled = 0;
		while (filled < count) {
			const chunk = this.#chunks[0]!;
			const end = Math.min(chunk.length, this.#head + count - filled);
			const part = chunk.subarray(this.#head, end);
			if (!out && part.length === count) {
				out = part;
			} else {
				out ??= new Uint8Array(count);
				out.set(part, filled);
			}
			filled += part.length;
			this.#head = end;
			if (end === chunk.length) {
				this.#chunks.shift();
				this.#head = 0;
			}
		}
		return out ?? new Uint8Array(0);
	}
}

/** Options for one request. */
export interface TernRequestOptions {
	/** Give up after this long (default 30 s); the daemon never times out itself. */
	timeoutMs?: number;
	/** Abandon the op when this aborts. */
	signal?: AbortSignal;
	/** Called with the `ok` result of an answer arriving after the op was abandoned, to undo effects nobody awaits. */
	onLateAnswer?: (value: unknown) => void;
}

/** A `fork` request: open `omp --fork` of pane `block`'s session beside it (`dir`, default `right`) or in a tab. */
export interface TernForkRequest {
	block: number;
	dir?: "right" | "down";
	tab?: boolean;
}

/** Where Tern opened a fork: its block, and the tab when it opened one. */
export interface TernForked {
	block: number;
	tab?: number;
}

/** An access token of the Stencil account Tern is signed in to. */
export interface TernStencilToken {
	token: string;
	/** When it expires, in Unix seconds. */
	expires: number;
}

interface PendingOp {
	channel: TernChannel;
	/** Names the request in errors, e.g. `browser open`. */
	label: string;
	resolve(value: unknown): void;
	reject(error: unknown): void;
	timer: NodeJS.Timeout;
	cleanup(): void;
	onLateAnswer?: (value: unknown) => void;
}

/** What a {@link TernTransport} reports to the client that started it. */
export interface TernTransportEvents {
	/** The stream takes writes: the client greets now. */
	open(): void;
	data(chunk: Uint8Array): void;
	/** The stream is gone: `reason` says what failed, none when the peer just closed it. Later calls are ignored. */
	close(reason?: string): void;
}

/** The byte stream a {@link TernSocketClient} speaks frames over; it only moves bytes and reports when it is gone. */
export interface TernTransport {
	/** The backend's one-word display name (`Tern`, `WebKit`) every user-facing message names it by. */
	readonly product: string;
	/** The peer as errors name it, after "the": `Tern daemon at /run/tern.sock`. */
	readonly peer: string;
	/** Whether the peer holds an `events` call with `wait: true` until an event (omp's WebKit host does). */
	readonly waitsForEvents: boolean;
	/** Why a peer may hang up before greeting, appended to that error. */
	readonly greetingHint?: string;
	/** How long the peer may take to answer the greeting; {@link CONNECT_TIMEOUT_MS} when unset. */
	readonly greetingTimeoutMs?: number;
	/** Open the stream. Called once; a throw is a failed connection. */
	start(events: TernTransportEvents): void;
	/** Send one frame. A throw is a dropped connection. */
	write(frame: Uint8Array): void;
	close(): void;
}

/** The Tern daemon's Unix socket. */
class TernSocketTransport implements TernTransport {
	readonly product = "Tern";
	readonly waitsForEvents = false;
	readonly greetingHint = "a Tern without omp's JSON protocol cannot read its hello (update Tern)";
	readonly peer: string;
	#socket: net.Socket | undefined;

	constructor(readonly socketPath: string) {
		this.peer = `Tern daemon at ${socketPath}`;
	}

	start(events: TernTransportEvents): void {
		const socket = net.createConnection({ path: this.socketPath });
		this.#socket = socket;
		socket.on("connect", () => events.open());
		socket.on("data", chunk => events.data(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
		socket.on("error", error => events.close(error.message));
		socket.on("close", () => events.close());
	}

	write(frame: Uint8Array): void {
		if (!this.#socket) throw new Error("the socket is closed");
		this.#socket.write(frame);
	}

	close(): void {
		this.#socket?.destroy();
		this.#socket = undefined;
	}
}

/** The answer's `ok` result; its `error` (or a malformed answer) throws a {@link TernError} naming `product`. */
function answerOf(product: string, label: string, answer: unknown): unknown {
	if (answer && typeof answer === "object") {
		if ("ok" in answer) return answer.ok;
		if ("error" in answer && answer.error && typeof answer.error === "object") {
			const error = answer.error;
			const kind = "kind" in error && typeof error.kind === "string" ? error.kind : "failed";
			const message = "message" in error && typeof error.message === "string" ? error.message : "failed";
			throw new TernError(
				(PROTOCOL_ERROR_KINDS as readonly string[]).includes(kind) ? (kind as TernErrorKind) : "failed",
				`${product} ${label} failed (${kind}): ${message}`,
			);
		}
	}
	throw new TernError("protocol", `${product} answered ${label} without "ok" or "error"`);
}

/**
 * One connection to the Tern daemon (or another {@link TernTransport}). `connect` greets and waits for the welcome;
 * `request` (browser op) and `fork` resolve their `ok` result or reject with a {@link TernError}. Requests run
 * concurrently; closing rejects everything pending.
 */
export class TernSocketClient {
	readonly #transport: TernTransport;
	#connecting: Promise<void> | undefined;
	#welcomed = false;
	#ops: ReadonlySet<string> = new Set();
	#revision = 0;
	#closed = false;
	#closeError: TernError | undefined;
	#nextId = 1;
	readonly #pending = new Map<number, PendingOp>();
	readonly #abandoned = new Map<number, { label: string; onLateAnswer: (value: unknown) => void }>();
	readonly #reader: TernFrameReader;
	#greeting: { resolve(): void; reject(error: unknown): void } | undefined;

	/** `socketPath` is the Tern daemon's Unix socket; `transport` is any other stream speaking the protocol. */
	constructor(opts: { socketPath: string } | { transport: TernTransport }) {
		this.#transport = "transport" in opts ? opts.transport : new TernSocketTransport(opts.socketPath);
		this.#reader = new TernFrameReader(this.#transport.product);
	}

	/** The backend's display name ({@link TernTransport.product}). */
	get product(): string {
		return this.#transport.product;
	}

	/** {@link TernTransport.waitsForEvents}. */
	get waitsForEvents(): boolean {
		return this.#transport.waitsForEvents;
	}

	/** Whether the connection is up and welcomed. */
	get connected(): boolean {
		return this.#welcomed && !this.#closed;
	}

	/** Protocol revision advertised by the host; hosts that omit it are revision 0. */
	get protocolRevision(): number {
		return this.#revision;
	}

	/** Whether the welcome listed request kind `op` (an older Tern lists none, yet answers `browser`). */
	supports(op: string): boolean {
		return this.#ops.has(op);
	}

	/** Open the stream and greet; resolves once the peer welcomed omp. */
	async connect(): Promise<void> {
		this.#throwIfClosed();
		if (this.#welcomed) return;
		this.#connecting ??= this.#open();
		try {
			await this.#connecting;
		} finally {
			this.#connecting = undefined;
		}
	}

	/** Send browser `op` (an object with an `op` field) and resolve its `ok` result. */
	async request(op: Record<string, unknown>, opts: TernRequestOptions = {}): Promise<unknown> {
		return await this.#send("browser", op, `browser ${typeof op.op === "string" ? op.op : "op"}`, opts);
	}

	/** Send a fork request and resolve where the fork opened. Only a Tern that {@link supports} `fork` answers it. */
	async fork(request: TernForkRequest, opts: TernRequestOptions = {}): Promise<TernForked> {
		const result = await this.#send("fork", request, "fork", opts);
		if (!result || typeof result !== "object" || !("block" in result) || typeof result.block !== "number") {
			throw new TernError("protocol", `${this.product} answered fork without a "block"`);
		}
		const tab = "tab" in result && typeof result.tab === "number" ? result.tab : undefined;
		return tab === undefined ? { block: result.block } : { block: result.block, tab };
	}

	/**
	 * Ask for an access token of the Stencil account Tern is signed in to. Only a Tern that {@link supports}
	 * `stencil` answers it; a signed-out Tern rejects with kind `signed_out`.
	 */
	async stencilToken(opts: TernRequestOptions = {}): Promise<TernStencilToken> {
		const result = await this.#send("stencil", {}, "stencil token", opts);
		if (
			!result ||
			typeof result !== "object" ||
			!("token" in result) ||
			typeof result.token !== "string" ||
			!("expires" in result) ||
			typeof result.expires !== "number"
		) {
			throw new TernError("protocol", `${this.product} answered stencil without a "token" and "expires"`);
		}
		return { token: result.token, expires: result.expires };
	}

	#throwIfClosed(): void {
		if (this.#closed) throw this.#closeError ?? new TernError("closed", `${this.product} connection closed`);
	}

	async #send(channel: TernChannel, body: object, label: string, opts: TernRequestOptions): Promise<unknown> {
		const { signal } = opts;
		signal?.throwIfAborted();
		await this.connect();
		signal?.throwIfAborted();
		this.#throwIfClosed();
		const id = this.#nextId++;
		let frameBytes: Uint8Array;
		try {
			frameBytes = encodeTernFrame({ id, [channel]: body });
		} catch (error) {
			throw new TernError(
				"invalid",
				`${this.product} ${label} has arguments that are not JSON: ${errorMessage(error)}`,
			);
		}
		const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const onAbort = (): void => this.#abandon(id, signal?.reason ?? new DOMException("Aborted", "AbortError"));
		const timer = setTimeout(() => {
			this.#abandon(id, new TernError("timeout", `${this.product} ${label} timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref();
		const cleanup = () => signal?.removeEventListener("abort", onAbort);
		this.#pending.set(id, { channel, label, resolve, reject, timer, cleanup, onLateAnswer: opts.onLateAnswer });
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			this.#transport.write(frameBytes);
		} catch (error) {
			this.#take(id)?.reject(new TernError("closed", `${this.product} connection failed: ${errorMessage(error)}`));
		}
		return await promise;
	}

	/** Close the connection; every pending op rejects. */
	close(): void {
		this.#fail(new TernError("closed", `${this.product} connection closed`));
	}

	async #open(): Promise<void> {
		const transport = this.#transport;
		const greeting = Promise.withResolvers<void>();
		this.#greeting = greeting;
		const timer = setTimeout(() => {
			this.#fail(new TernError("connect", `The ${transport.peer} did not answer the greeting in time`));
		}, transport.greetingTimeoutMs ?? CONNECT_TIMEOUT_MS);
		timer.unref();
		// A stream that drops before the welcome never connected (`connect`); after it, the connection dropped (`closed`).
		const drop = (reason: string | undefined): void => {
			let error: TernError;
			if (this.#welcomed) {
				error = new TernError(
					"closed",
					reason
						? `Connection to the ${transport.peer} failed: ${reason}`
						: `The ${transport.peer} closed the connection`,
				);
			} else if (reason) {
				error = new TernError("connect", `Cannot reach the ${transport.peer}: ${reason}`);
			} else {
				const hint = transport.greetingHint ? `: ${transport.greetingHint}` : "";
				error = new TernError("connect", `The ${transport.peer} closed the connection before greeting${hint}`);
			}
			this.#fail(error);
		};
		try {
			transport.start({
				open: () => {
					if (this.#closed) return;
					try {
						transport.write(encodeTernFrame({ hello: {} }));
					} catch (error) {
						drop(errorMessage(error));
					}
				},
				data: chunk => {
					if (!this.#closed) this.#onData(chunk);
				},
				close: drop,
			});
		} catch (error) {
			drop(errorMessage(error));
		}
		try {
			await greeting.promise;
		} finally {
			clearTimeout(timer);
			this.#greeting = undefined;
		}
	}

	#onData(chunk: Uint8Array): void {
		let payloads: Uint8Array[];
		try {
			payloads = this.#reader.push(chunk);
		} catch (error) {
			this.#fail(error as TernError);
			return;
		}
		for (const payload of payloads) {
			let reply: TernReply;
			try {
				reply = decodeTernReply(payload, this.product);
			} catch (error) {
				this.#fail(error as TernError);
				return;
			}
			if (reply.type === "welcome") {
				this.#ops = new Set(reply.ops);
				this.#revision = reply.revision ?? 0;
				this.#welcomed = true;
				this.#greeting?.resolve();
			} else if (reply.type !== "other") {
				this.#onAnswer(reply.type, reply.id, reply.answer);
			}
		}
	}

	#onAnswer(channel: TernChannel, id: number, answer: unknown): void {
		const pending = this.#take(id);
		if (!pending) {
			const abandoned = this.#abandoned.get(id);
			if (!abandoned) return;
			this.#abandoned.delete(id);
			let value: unknown;
			try {
				value = answerOf(this.product, abandoned.label, answer);
			} catch {
				return;
			}
			abandoned.onLateAnswer(value);
			return;
		}
		if (pending.channel !== channel) {
			pending.reject(
				new TernError("protocol", `${this.product} answered ${pending.label} with a ${channel} answer`),
			);
			return;
		}
		let value: unknown;
		try {
			value = answerOf(this.product, pending.label, answer);
		} catch (error) {
			pending.reject(error);
			return;
		}
		pending.resolve(value);
	}

	#take(id: number): PendingOp | undefined {
		const pending = this.#pending.get(id);
		if (!pending) return undefined;
		this.#pending.delete(id);
		clearTimeout(pending.timer);
		pending.cleanup();
		return pending;
	}

	/** Reject an op nobody waits for any more, remembering it when its late answer matters. */
	#abandon(id: number, error: unknown): void {
		const pending = this.#take(id);
		if (!pending) return;
		if (pending.onLateAnswer) {
			this.#abandoned.set(id, { label: pending.label, onLateAnswer: pending.onLateAnswer });
			if (this.#abandoned.size > ABANDONED_LIMIT) this.#abandoned.delete(this.#abandoned.keys().next().value!);
		}
		pending.reject(error);
	}

	#fail(error: TernError): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#closeError = error;
		this.#abandoned.clear();
		this.#greeting?.reject(error);
		// Taking deletes the entry; a Map's iteration skips deleted entries safely.
		for (const id of this.#pending.keys()) this.#take(id)?.reject(error);
		this.#transport.close();
	}
}
