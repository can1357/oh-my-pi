/**
 * Live diagnostics of a session's main-loop provider requests, drawn by the
 * transcript's connection line.
 *
 * The main stream function begins a {@link RequestTrace} as each request goes
 * out and routes the request's stream hooks through it: response headers,
 * every raw frame, and the provider's own retries. The trace ends at the
 * reply's `message_end`, where {@link RequestMonitor.finish} records its
 * retries and any long silence on the message. While live, a trace can fail
 * its attempt as a stream stall ({@link RequestTrace.restart}) so the
 * session's automatic retry resends it.
 *
 * Counters update per frame without notifying; listeners hear only
 * milestones (headers, first frame, retry, restart, end), and a live view
 * re-reads the counters on its own clock.
 */
import type {
	AssistantMessage,
	Model,
	ProviderResponseMetadata,
	ProviderRetry,
	RawSseEvent,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";

/** Silence (ms) a settled reply keeps as `longestSilenceMs`. */
export const SILENCE_RECORD_MS = 60_000;
/** Seconds of frame-rate history a trace keeps. */
const RATE_WINDOW_S = 60;

/** A request's response headers as they arrived. */
export interface RequestResponse {
	/** Epoch ms the headers arrived. */
	readonly at: number;
	readonly status: number;
	readonly requestId: string | undefined;
	/** `websocket` for a WebSocket handshake, else `http`. */
	readonly transport: "http" | "websocket";
	/** Response headers (lowercased names), without `set-cookie`. */
	readonly headers: Readonly<Record<string, string>>;
}

/** The stream hooks a trace observes, plus the signal that fails the request as a stall. */
export type TracedStreamOptions = Pick<
	SimpleStreamOptions,
	"onResponse" | "onSseEvent" | "onProviderRetry" | "stallSignal"
>;

/** Identity of a request's trace: the model it goes to, and the id it is published under. */
export interface RequestTraceIdentity {
	readonly id: number;
	readonly provider: string;
	readonly model: string;
	readonly host: string | undefined;
}

/**
 * Plain-data copy of a {@link RequestTrace}, as sent from the thread the
 * request runs on to a mirror of it (see {@link RequestMonitor.mirror}).
 */
export interface RequestTraceState extends RequestTraceIdentity {
	readonly upstreamModel?: string;
	readonly upstreamProvider?: string;
	readonly ttft?: number;
	readonly startedAt: number;
	readonly retries: readonly ProviderRetry[];
	readonly response: RequestResponse | undefined;
	readonly firstFrameAt: number | undefined;
	readonly lastFrameAt: number | undefined;
	readonly lastPingAt: number | undefined;
	readonly lastEvent: string | undefined;
	readonly frames: number;
	readonly pings: number;
	readonly chars: number;
	readonly longestGapMs: number;
	readonly endedAt: number | undefined;
	readonly restarting: boolean;
	/** Frames per second over the last {@link RATE_WINDOW_S} seconds, oldest first. */
	readonly rate: readonly number[];
	/** Epoch second of the rate ring's newest bucket. */
	readonly rateSecond: number;
}

/** Source of trace ids; a mirror carries the id its home thread published. */
let traceSeq = 0;

/**
 * One main-loop provider request, from the moment it is handed to the
 * provider to its reply's `message_end`. Attempt-scoped facts (response,
 * frame times) reset when the provider retries; counts span every attempt.
 */
export class RequestTrace {
	/** The trace's id, shared with the mirror a remote thread keeps of it. */
	readonly id: number;
	readonly provider: string;
	readonly model: string;
	/** Host of the model's base URL; undefined when it has none. */
	readonly host: string | undefined;
	/** Epoch ms the request was handed to the provider. */
	readonly startedAt: number;
	/** Retries the provider made on its own, oldest first. */
	readonly retries: ProviderRetry[] = [];
	#upstreamModel: string | undefined;
	#upstreamProvider: string | undefined;
	#ttft: number | undefined;
	#response: RequestResponse | undefined;
	#firstFrameAt: number | undefined;
	#lastFrameAt: number | undefined;
	#lastPingAt: number | undefined;
	#lastEvent: string | undefined;
	#frames = 0;
	#pings = 0;
	#chars = 0;
	#longestGapMs = 0;
	#endedAt: number | undefined;
	#restartPending = false;
	/** Set on a mirror: asks the thread the request runs on to fail the attempt as a stall. */
	#restartHome: (() => void) | undefined;
	readonly #stall = new AbortController();
	readonly #listeners = new Set<() => void>();
	/** Data frames per epoch second, a ring indexed by `second % RATE_WINDOW_S`. */
	readonly #rate = new Uint32Array(RATE_WINDOW_S);
	/** Epoch second of the ring's newest bucket. */
	#rateSecond: number;

	constructor(identity: RequestTraceIdentity, now = Date.now()) {
		this.id = identity.id;
		this.provider = identity.provider;
		this.model = identity.model;
		this.host = identity.host;
		this.startedAt = now;
		this.#rateSecond = Math.floor(now / 1000);
	}

	/** A trace of `model`, as {@link RequestMonitor.begin} starts one. */
	static forModel(model: Model, now = Date.now()): RequestTrace {
		return new RequestTrace(
			{ id: ++traceSeq, provider: model.provider, model: model.id, host: hostOf(model.baseUrl) },
			now,
		);
	}

	/** A trace following one running on another thread, as {@link RequestMonitor.mirror} keeps one. */
	static mirror(state: RequestTraceState, restartHome: () => void): RequestTrace {
		const trace = new RequestTrace(state, state.startedAt);
		trace.#restartHome = restartHome;
		trace.sync(state);
		return trace;
	}

	/** Model reported by the upstream after the reply finishes, when known. */
	get upstreamModel(): string | undefined {
		return this.#upstreamModel;
	}

	/** Provider that served the finished reply, when reported by the router. */
	get upstreamProvider(): string | undefined {
		return this.#upstreamProvider;
	}

	/** Time to first token in ms, when reported on the finished reply. */
	get ttft(): number | undefined {
		return this.#ttft;
	}

	/** The current attempt's response headers, once they arrived. */
	get response(): RequestResponse | undefined {
		return this.#response;
	}

	/** Epoch ms of the current attempt's first data frame (keepalive pings excluded). */
	get firstFrameAt(): number | undefined {
		return this.#firstFrameAt;
	}

	/** Epoch ms of the current attempt's latest data frame. */
	get lastFrameAt(): number | undefined {
		return this.#lastFrameAt;
	}

	/** Epoch ms of the current attempt's latest keepalive ping. */
	get lastPingAt(): number | undefined {
		return this.#lastPingAt;
	}

	/** SSE event name of the latest data frame, when frames carry one. */
	get lastEvent(): string | undefined {
		return this.#lastEvent;
	}

	/** Data frames received across attempts. */
	get frames(): number {
		return this.#frames;
	}

	/** Keepalive pings received across attempts. */
	get pings(): number {
		return this.#pings;
	}

	/** Characters of frame data received across attempts (about the bytes of an ASCII stream). */
	get chars(): number {
		return this.#chars;
	}

	/** Epoch ms the current attempt began: the request, or the end of the latest retry wait. */
	get attemptStartedAt(): number {
		const retry = this.retries.at(-1);
		return retry ? retry.at + retry.delayMs : this.startedAt;
	}

	/** Epoch ms the reply ended; undefined while the request is live. */
	get endedAt(): number | undefined {
		return this.#endedAt;
	}

	/** A restart was asked for and the reply has not ended yet. */
	get restarting(): boolean {
		return this.#endedAt === undefined && (this.#restartPending || this.#stall.signal.aborted);
	}

	/** Longest silence between data frames up to `now`, the open one (since the last frame or the headers) included. */
	longestSilence(now = Date.now()): number {
		const since = this.#silentSince;
		const open = since === undefined ? 0 : (this.#endedAt ?? now) - since;
		return Math.max(this.#longestGapMs, open);
	}

	/**
	 * Since when the open stream has been silent: its latest data frame, or its
	 * response headers when no frame followed them (a stream that answered and
	 * then hung). The wait from headers to a first frame is the first-token time,
	 * not silence.
	 */
	get #silentSince(): number | undefined {
		return this.#lastFrameAt ?? this.#response?.at;
	}

	/** Data frames per second over the last `seconds` (at most 60) whole seconds up to `now`, oldest first. */
	rate(seconds: number, now = Date.now()): number[] {
		const newest = Math.floor((this.#endedAt ?? now) / 1000);
		const out: number[] = [];
		for (let second = newest - Math.min(seconds, RATE_WINDOW_S) + 1; second <= newest; second++) {
			const held = second <= this.#rateSecond && second > this.#rateSecond - RATE_WINDOW_S;
			out.push(held ? this.#rate[second % RATE_WINDOW_S]! : 0);
		}
		return out;
	}

	/** `options`' response, frame and retry hooks observed by this trace, plus its stall signal. */
	instrument(options: SimpleStreamOptions): TracedStreamOptions {
		const { onResponse, onSseEvent, onProviderRetry } = options;
		return {
			onResponse: (response, model, signal) => {
				this.#recordResponse(response);
				return onResponse?.(response, model, signal);
			},
			onSseEvent: (event, model) => {
				this.#recordFrame(event);
				onSseEvent?.(event, model);
			},
			onProviderRetry: (retry, model) => {
				this.#recordRetry(retry);
				onProviderRetry?.(retry, model);
			},
			stallSignal: this.#stall.signal,
		};
	}

	/**
	 * Fail the current attempt as a stream stall: the provider ends it with its
	 * retryable stall error and the session's automatic retry resends the request.
	 * False once the reply ended or a restart is already pending; on a mirror,
	 * the request's own thread does it.
	 */
	restart(): boolean {
		if (this.#endedAt !== undefined || this.restarting) return false;
		if (this.#restartHome) {
			this.#restartPending = true;
			this.#notify();
			this.#restartHome();
			return true;
		}
		this.#stall.abort();
		this.#notify();
		return true;
	}

	/** Calls `listener` at each milestone (headers, first frame, retry, restart, end); returns the unsubscribe. */
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Record the reply's facts before `end()` publishes the final state to mirrors. */
	finish(message: AssistantMessage): void {
		this.#upstreamModel = message.upstreamModel;
		this.#upstreamProvider = message.upstreamProvider;
		this.#ttft = message.ttft;
		this.end();
	}

	/** Stop observing: the reply ended (or the session let the request go). */
	end(now = Date.now()): void {
		if (this.#endedAt !== undefined) return;
		this.#endedAt = now;
		this.#notify();
		this.#listeners.clear();
	}

	/** Plain-data copy of every fact, for a mirror of this trace on another thread. */
	capture(): RequestTraceState {
		return {
			id: this.id,
			provider: this.provider,
			model: this.model,
			upstreamModel: this.upstreamModel,
			upstreamProvider: this.upstreamProvider,
			ttft: this.ttft,
			host: this.host,
			startedAt: this.startedAt,
			retries: [...this.retries],
			response: this.#response,
			firstFrameAt: this.#firstFrameAt,
			lastFrameAt: this.#lastFrameAt,
			lastPingAt: this.#lastPingAt,
			lastEvent: this.#lastEvent,
			frames: this.#frames,
			pings: this.#pings,
			chars: this.#chars,
			longestGapMs: this.#longestGapMs,
			endedAt: this.#endedAt,
			restarting: this.restarting,
			rate: this.rate(RATE_WINDOW_S),
			rateSecond: this.#rateSecond,
		};
	}

	/** Replace every fact with a state captured on the request's own thread (mirrors only). */
	sync(state: RequestTraceState): void {
		this.#response = state.response;
		this.#upstreamModel = state.upstreamModel;
		this.#upstreamProvider = state.upstreamProvider;
		this.#ttft = state.ttft;
		this.#firstFrameAt = state.firstFrameAt;
		this.#lastFrameAt = state.lastFrameAt;
		this.#lastPingAt = state.lastPingAt;
		this.#lastEvent = state.lastEvent;
		this.#frames = state.frames;
		this.#pings = state.pings;
		this.#chars = state.chars;
		this.#longestGapMs = state.longestGapMs;
		this.#endedAt = state.endedAt;
		this.#restartPending = state.restarting;
		this.retries.length = 0;
		this.retries.push(...state.retries);
		for (let second = 0; second < RATE_WINDOW_S; second++) this.#rate[second] = state.rate[second] ?? 0;
		this.#rateSecond = state.rateSecond;
		this.#notify();
	}

	#recordResponse(response: ProviderResponseMetadata): void {
		if (this.#endedAt !== undefined) return;
		const headers: Record<string, string> = {};
		for (const name in response.headers) {
			const key = name.toLowerCase();
			if (key !== "set-cookie") headers[key] = response.headers[name]!;
		}
		this.#response = {
			at: Date.now(),
			status: response.status,
			requestId: response.requestId ?? undefined,
			transport: response.metadata?.transport === "websocket" ? "websocket" : "http",
			headers,
		};
		this.#notify();
	}

	#recordFrame(event: RawSseEvent): void {
		if (this.#endedAt !== undefined) return;
		const now = Date.now();
		this.#chars += event.data.length;
		// Anthropic's `ping` events and SSE keep-alive comments hold the socket open without data.
		if (event.event === "ping" || event.comment !== undefined) {
			this.#pings++;
			this.#lastPingAt = now;
			return;
		}
		this.#frames++;
		this.#lastEvent = event.event ?? undefined;
		this.#countFrame(now);
		const last = this.#lastFrameAt;
		this.#lastFrameAt = now;
		if (last === undefined) {
			this.#firstFrameAt = now;
			this.#notify();
		} else {
			this.#longestGapMs = Math.max(this.#longestGapMs, now - last);
		}
	}

	#recordRetry(retry: ProviderRetry): void {
		if (this.#endedAt !== undefined) return;
		// The failed attempt's last silence counts; the next attempt starts clean.
		const since = this.#silentSince;
		if (since !== undefined) this.#longestGapMs = Math.max(this.#longestGapMs, retry.at - since);
		this.retries.push(retry);
		this.#response = undefined;
		this.#firstFrameAt = undefined;
		this.#lastFrameAt = undefined;
		this.#lastPingAt = undefined;
		this.#notify();
	}

	#countFrame(now: number): void {
		const second = Math.floor(now / 1000);
		const elapsed = second - this.#rateSecond;
		if (elapsed > 0) {
			for (let step = 1; step <= Math.min(elapsed, RATE_WINDOW_S); step++) {
				this.#rate[(this.#rateSecond + step) % RATE_WINDOW_S] = 0;
			}
			this.#rateSecond = second;
		}
		this.#rate[second % RATE_WINDOW_S]!++;
	}

	#notify(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("Request trace listener threw", { error: String(error) });
			}
		}
	}
}

/**
 * The session's main-loop request in flight. The main stream function calls
 * {@link begin} as it sends each request; the session calls {@link finish} at
 * the reply's `message_end`.
 */
export class RequestMonitor {
	#live: RequestTrace | undefined;
	#last: RequestTrace | undefined;
	readonly #listeners = new Set<(trace: RequestTrace) => void>();

	/** The request in flight, until its reply's `message_end`. */
	get live(): RequestTrace | undefined {
		return this.#live;
	}

	/** The latest request, in flight or ended (`/debug request` shows it). */
	get last(): RequestTrace | undefined {
		return this.#last;
	}

	/** Start tracing a request the main loop is sending to `model`; ends a trace still open. */
	begin(model: Model): RequestTrace {
		this.#live?.end();
		const trace = RequestTrace.forModel(model);
		this.#live = trace;
		this.#last = trace;
		for (const listener of this.#listeners) {
			try {
				listener(trace);
			} catch (error) {
				logger.warn("Request monitor listener threw", { error: String(error) });
			}
		}
		return trace;
	}

	/**
	 * End the live request at its reply's `message_end` and record on `message`
	 * the provider's retries and a silence of at least {@link SILENCE_RECORD_MS}.
	 * A reply no request produced (a gate stop) finds no live request.
	 */
	finish(message: AssistantMessage): void {
		const trace = this.#live;
		if (!trace) return;
		this.#live = undefined;
		trace.finish(message);
		if (trace.retries.length > 0) message.providerRetries = [...trace.retries];
		const silence = trace.longestSilence();
		if (silence >= SILENCE_RECORD_MS) message.longestSilenceMs = silence;
	}

	/** Calls `listener` with each request as it begins; returns the unsubscribe. */
	subscribe(listener: (trace: RequestTrace) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * Follow a trace running on another thread: a state for a trace not yet
	 * followed begins its mirror (`restartHome` asks that thread to fail the
	 * attempt as a stall) and notifies subscribers, a state for the trace already
	 * followed syncs it, and a state that has ended drops it out of `live`.
	 * A trace that ended before the first state only lands in `last`.
	 */
	mirror(state: RequestTraceState, restartHome: () => void): void {
		if (this.#last?.id === state.id) {
			this.#last.sync(state);
			if (this.#live === this.#last && state.endedAt !== undefined) this.#live = undefined;
			return;
		}
		// The request before this one ended while the trace was unobserved: its mirror is gone.
		this.#live?.end();
		this.#live = undefined;
		const trace = RequestTrace.mirror(state, restartHome);
		this.#last = trace;
		if (state.endedAt !== undefined) return;
		this.#live = trace;
		for (const listener of this.#listeners) {
			try {
				listener(trace);
			} catch (error) {
				logger.warn("Request monitor listener threw", { error: String(error) });
			}
		}
	}

	/**
	 * End the live request without recording it: its loop ended before the
	 * reply's `message_end` (a request that threw), so nothing is in flight.
	 */
	release(): void {
		this.#live?.end();
		this.#live = undefined;
	}

	/** Release the live request and drop every listener (session teardown). */
	dispose(): void {
		this.release();
		this.#last = undefined;
		this.#listeners.clear();
	}
}

function hostOf(baseUrl: string | undefined): string | undefined {
	if (!baseUrl) return undefined;
	try {
		return new URL(baseUrl).host || undefined;
	} catch {
		return undefined;
	}
}
