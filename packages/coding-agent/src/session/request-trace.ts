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

/** Silence (ms) after which the connection line reports that no data is arriving. */
export const SILENCE_NOTICE_MS = 10_000;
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

/**
 * One main-loop provider request, from the moment it is handed to the
 * provider to its reply's `message_end`. Attempt-scoped facts (response,
 * frame times) reset when the provider retries; counts span every attempt.
 */
export class RequestTrace {
	readonly provider: string;
	readonly model: string;
	/** Host of the model's base URL; undefined when it has none. */
	readonly host: string | undefined;
	/** Epoch ms the request was handed to the provider. */
	readonly startedAt: number;
	/** Retries the provider made on its own, oldest first. */
	readonly retries: ProviderRetry[] = [];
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
	readonly #stall = new AbortController();
	readonly #listeners = new Set<() => void>();
	/** Data frames per epoch second, a ring indexed by `second % RATE_WINDOW_S`. */
	readonly #rate = new Uint32Array(RATE_WINDOW_S);
	/** Epoch second of the ring's newest bucket. */
	#rateSecond: number;

	constructor(model: Model, now = Date.now()) {
		this.provider = model.provider;
		this.model = model.id;
		this.host = hostOf(model.baseUrl);
		this.startedAt = now;
		this.#rateSecond = Math.floor(now / 1000);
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
		return this.#stall.signal.aborted && this.#endedAt === undefined;
	}

	/** Longest silence between data frames up to `now`, the open one included. */
	longestSilence(now = Date.now()): number {
		const end = this.#endedAt ?? now;
		const open = this.#lastFrameAt === undefined ? 0 : end - this.#lastFrameAt;
		return Math.max(this.#longestGapMs, open);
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
	 * False once the reply ended or a restart is already pending.
	 */
	restart(): boolean {
		if (this.#endedAt !== undefined || this.#stall.signal.aborted) return false;
		this.#stall.abort();
		this.#notify();
		return true;
	}

	/** Calls `listener` at each milestone (headers, first frame, retry, restart, end); returns the unsubscribe. */
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Stop observing: the reply ended (or the session let the request go). */
	end(now = Date.now()): void {
		if (this.#endedAt !== undefined) return;
		this.#endedAt = now;
		this.#notify();
		this.#listeners.clear();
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
		// Anthropic's `ping` events and bare SSE comments keep the socket warm without data.
		if (event.event === "ping" || (event.event === null && event.data === "")) {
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
		if (this.#lastFrameAt !== undefined) {
			this.#longestGapMs = Math.max(this.#longestGapMs, retry.at - this.#lastFrameAt);
		}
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
		const trace = new RequestTrace(model);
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
		trace.end();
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
