const trailingEvents = new WeakSet<ServerSentEvent>();

import { setImmediate } from "node:timers/promises";
import { abortableSource } from "./abortable";
import { parseStreamingJson } from "./json-parse";
import { isWhitespace } from "./json-lexer";

const LF = 0x0a;
const CR = 0x0d;

// Capacity above this is released once the buffered bytes no longer need it,
// so one oversized frame does not pin its peak buffer for the stream's life.
const CONCAT_SINK_RETAIN_BYTES = 1024 * 1024;

/** Thrown by {@link readLines} for any line longer than its `maxLineBytes`, terminated or not. */
export class LineTooLongError extends Error {
	constructor(readonly maxLineBytes: number) {
		super(`Line exceeds ${maxLineBytes} bytes`);
		this.name = "LineTooLongError";
	}
}

/**
 * Split a byte stream on LF boundaries.
 *
 * Every yielded line owns its bytes and remains unchanged after the generator
 * advances or drains. Line terminators are excluded. Set `requireTerminator`
 * for protocols that must not dispatch an incomplete final line. With
 * `maxLineBytes`, any line longer than it, terminated or not, throws
 * {@link LineTooLongError}; an unterminated overflow throws before the
 * overflowing chunk is buffered, so a peer cannot make the reader grow without bound.
 */
export async function* readLines(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	options?: { requireTerminator?: boolean; maxLineBytes?: number },
): AsyncGenerator<Uint8Array> {
	const maxLineBytes = options?.maxLineBytes;
	const buffer = new ConcatSink();
	const source = abortableSource(stream, signal);
	// Bytes of the line still open after the chunks seen so far.
	let pending = 0;
	try {
		for await (const chunk of source) {
			if (maxLineBytes !== undefined) {
				// Every line in the chunk counts, terminated or not: the first
				// segment extends the open line, later ones stand alone.
				let start = 0;
				for (let newline = chunk.indexOf(LF); newline !== -1; newline = chunk.indexOf(LF, start)) {
					if (pending + (newline - start) > maxLineBytes) throw new LineTooLongError(maxLineBytes);
					pending = 0;
					start = newline + 1;
				}
				pending += chunk.length - start;
				if (pending > maxLineBytes) throw new LineTooLongError(maxLineBytes);
			}
			for (const line of buffer.appendAndFlushLines(chunk)) {
				yield line;
			}
		}
		if (!options?.requireTerminator && !buffer.isEmpty) {
			const tail = buffer.flush();
			if (tail) {
				buffer.clear();
				yield tail;
			}
		}
	} catch (err) {
		// Abort errors are expected — just stop the generator.
		if (signal?.aborted) return;
		throw err;
	}
}

export async function* readJsonl<T>(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<T> {
	const buffer = new ConcatSink();
	const source = abortableSource(stream, signal);
	try {
		for await (const chunk of source) {
			yield* buffer.pullJSONL<T>(chunk, 0, chunk.length);
		}
		if (!buffer.isEmpty) {
			const tail = buffer.flush();
			if (tail) {
				buffer.clear();
				const { values, error, done } = Bun.JSONL.parseChunk(tail, 0, tail.length);
				if (values.length > 0) {
					yield* values as T[];
				}
				if (error) throw error;
				if (!done) {
					throw new Error("JSONL stream ended unexpectedly");
				}
			}
		}
	} catch (err) {
		// Abort errors are expected — just stop the generator.
		if (signal?.aborted) return;
		throw err;
	}
}

/**
 * Amortized byte accumulator for chunked stream readers.
 *
 * Holds the unconsumed tail of a stream in a single growing `Buffer` so that
 * appending N chunks costs O(total bytes) instead of re-copying the whole
 * prefix per chunk. Backs {@link readLines}, {@link readJsonl} and
 * {@link readSseEvents}; also usable directly when a reader needs its own
 * framing loop (see `consume` and `flush`).
 */
export class ConcatSink {
	#space?: Buffer;
	#length = 0;
	#skipLeadingLf = false;

	#ensureCapacity(size: number): Buffer {
		const space = this.#space;
		if (space && space.length >= size) return space;
		const nextSize = space ? Math.max(size, space.length * 2) : size;
		const next = Buffer.allocUnsafe(nextSize);
		if (space && this.#length > 0) {
			space.copy(next, 0, 0, this.#length);
		}
		this.#space = next;
		return next;
	}

	/** Drop or right-size an oversized buffer after the buffered length shrank. */
	#releaseCapacity(): void {
		const space = this.#space;
		if (!space || space.length <= CONCAT_SINK_RETAIN_BYTES) return;
		const length = this.#length;
		if (length === 0) {
			this.#space = undefined;
			return;
		}
		if (length * 4 > space.length) return;
		const next = Buffer.allocUnsafe(length);
		space.copy(next, 0, 0, length);
		this.#space = next;
	}

	append(chunk: Uint8Array) {
		const n = chunk.length;
		if (!n) return;
		const offset = this.#length;
		const space = this.#ensureCapacity(offset + n);
		space.set(chunk, offset);
		this.#length += n;
	}

	reset(chunk: Uint8Array) {
		this.#length = 0;
		this.#releaseCapacity();
		const n = chunk.length;
		if (!n) return;
		const space = this.#ensureCapacity(n);
		space.set(chunk, 0);
		this.#length = n;
	}

	get isEmpty(): boolean {
		return this.#length === 0;
	}

	/**
	 * The buffered bytes as a live view — invalidated by the next `append`,
	 * `reset` or `consume`.
	 */
	flush(): Uint8Array | undefined {
		if (!this.#length) return undefined;
		return this.#space!.subarray(0, this.#length);
	}

	/** Drop the first `count` buffered bytes, keeping the remainder. */
	consume(count: number) {
		if (count <= 0) return;
		if (count >= this.#length) {
			this.#length = 0;
		} else {
			this.#space!.copyWithin(0, count, this.#length);
			this.#length -= count;
		}
		this.#releaseCapacity();
	}

	clear() {
		this.#length = 0;
		this.#releaseCapacity();
	}

	/**
	 * Append a chunk and yield each complete LF-delimited line.
	 *
	 * Yielded lines are owned snapshots. Unlike {@link flush}, they remain
	 * valid after this sink or the input chunk is mutated.
	 */
	*appendAndFlushLines(chunk: Uint8Array): Generator<Uint8Array> {
		let pos = 0;
		while (pos < chunk.length) {
			const nl = chunk.indexOf(LF, pos);
			if (nl === -1) {
				this.append(chunk.subarray(pos));
				return;
			}
			const suffix = chunk.subarray(pos, nl);
			pos = nl + 1;
			if (this.isEmpty) {
				yield new Uint8Array(suffix);
			} else {
				this.append(suffix);
				const payload = this.flush();
				if (payload) {
					yield new Uint8Array(payload);
					this.clear();
				}
			}
		}
	}

	appendAndFlushText(chunk: Uint8Array, decoder: TextDecoder): string | undefined {
		let start = 0;
		if (this.#skipLeadingLf) {
			if (chunk.length === 0) return undefined;
			this.#skipLeadingLf = false;
			if (chunk[0] === LF) start = 1;
		}

		const lastLineEnd = Math.max(chunk.lastIndexOf(LF), chunk.lastIndexOf(CR));
		if (lastLineEnd < start) {
			if (start < chunk.length) this.append(chunk.subarray(start));
			return undefined;
		}

		const completeEnd = lastLineEnd + 1;
		this.#skipLeadingLf = chunk[lastLineEnd] === CR && completeEnd === chunk.length;
		let text: string;
		if (this.isEmpty) {
			const complete = start === 0 && completeEnd === chunk.length ? chunk : chunk.subarray(start, completeEnd);
			text = decoder.decode(complete);
		} else {
			this.append(chunk.subarray(start, completeEnd));
			text = decoder.decode(this.flush());
			this.clear();
		}
		if (completeEnd < chunk.length) {
			this.append(chunk.subarray(completeEnd));
		}
		return text;
	}
	*pullJSONL<T>(chunk: Uint8Array, beg: number, end: number) {
		const newline = chunk.indexOf(LF, beg);
		if (newline === -1 || newline >= end) {
			if (this.isEmpty) this.reset(chunk.subarray(beg, end));
			else this.append(chunk.subarray(beg, end));
			return;
		}

		if (this.isEmpty) {
			const { values, error, read, done } = Bun.JSONL.parseChunk(chunk, beg, end);
			if (values.length > 0) {
				yield* values as T[];
			}
			if (error) throw error;
			if (done) return;
			this.reset(chunk.subarray(read, end));
			return;
		}

		const offset = this.#length;
		const n = end - beg;
		const total = offset + n;
		const space = this.#ensureCapacity(total);
		space.set(chunk.subarray(beg, end), offset);
		this.#length = total;

		const { values, error, read, done } = Bun.JSONL.parseChunk(space, 0, total);
		if (values.length > 0) {
			yield* values as T[];
		}
		if (error) throw error;
		if (done) {
			this.#length = 0;
		} else {
			const rem = total - read;
			if (rem < total) {
				space.copyWithin(0, read, total);
			}
			this.#length = rem;
		}
		this.#releaseCapacity();
	}
}

// =============================================================================
// SSE (Server-Sent Events)
// =============================================================================

/**
 * Stream parsed JSON objects from SSE `data:` lines.
 *
 * Thin wrapper over {@link readSseEvents}: yields one parsed JSON value per
 * dispatched SSE event, skipping events with empty `data` and stopping at the
 * OpenAI-style `[DONE]` sentinel. If your consumer doesn't care about `event:`
 * names or doesn't need a custom parse step, use this; otherwise call
 * `readSseEvents` directly.
 *
 * @example
 * ```ts
 * for await (const obj of readSseJson(response.body!)) {
 *   console.log(obj);
 * }
 * ```
 */
export type SseEventObserver = (event: ServerSentEvent) => void;

function notifySseEventObserver(observer: SseEventObserver | undefined, event: ServerSentEvent): void {
	if (!observer) return;
	try {
		observer(event);
	} catch {
		// Diagnostic observers must never perturb provider stream consumption.
	}
}

function isRecoverableTrailingJson(data: string): boolean {
	const first = data.trimStart()[0];
	if (first !== "{" && first !== "[") return false;
	// Best-effort relaxed recovery via the shared streaming JSON parser: a
	// container-shaped final event that fails strict `JSON.parse` is treated as a
	// cut-off (or lightly malformed) stream tail and ends iteration cleanly instead
	// of throwing. Non-container final events (plain-text errors, bare scalars) are
	// not recoverable and still surface as a SyntaxError.
	const recovered = parseStreamingJson<unknown>(data);
	return typeof recovered === "object" && recovered !== null;
}

/**
 * One dispatched `data:` frame from {@link readSseFrames}: either the parsed JSON
 * value, or the text of a frame `JSON.parse` rejected together with the
 * `SyntaxError` it raised (so the strict reader can rethrow it unchanged).
 */
type SseFrame<T> = { ok: true; value: T } | { ok: false; raw: string; error: SyntaxError };

/**
 * Shared `data:`-line framing for {@link readSseJson} and
 * {@link readSseJsonOrText}: skips empty events, stops at the OpenAI `[DONE]`
 * sentinel (reporting it through `onDone`), notifies the diagnostic observer,
 * and treats a container-shaped stream tail as a clean end of iteration.
 */
async function* readSseFrames<T>(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	onEvent?: SseEventObserver,
	onDone?: () => void,
): AsyncGenerator<SseFrame<T>> {
	// The diagnostic observer is the only reader of `raw`; capture it exactly
	// when one is attached so the hot path stays allocation-free.
	const options: ReadSseEventsOptions | undefined = onEvent
		? { captureRaw: true, onComment: comment => notifySseEventObserver(onEvent, comment) }
		: undefined;
	for await (const sse of readSseEvents(stream, signal, options)) {
		const isTrailing = trailingEvents.has(sse);
		notifySseEventObserver(onEvent, sse);
		const data = sse.data;
		if (data === "" || data === "[DONE]") {
			if (data === "[DONE]") {
				onDone?.();
				return;
			}
			continue;
		}
		try {
			yield { ok: true, value: JSON.parse(data) as T };
		} catch (err) {
			if (err instanceof SyntaxError && isTrailing && isRecoverableTrailingJson(data)) {
				return;
			}
			if (err instanceof SyntaxError) {
				yield { ok: false, raw: data, error: err };
				continue;
			}
			throw err;
		}
	}
}

export async function* readSseJson<T>(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	onEvent?: SseEventObserver,
): AsyncGenerator<T> {
	for await (const frame of readSseFrames<T>(stream, signal, onEvent)) {
		if (!frame.ok) throw frame.error;
		yield frame.value;
	}
}

/**
 * Like {@link readSseJson}, but a `data:` frame that is not valid JSON is yielded
 * as its raw text instead of raising a `SyntaxError`. Cut-off container-shaped
 * stream tails stay recoverable, exactly as they are in {@link readSseJson}.
 *
 * Consumers that only understand objects must treat a `string` yield as a
 * transport-level failure (for example a `429 Too Many Requests` or an HTML
 * throttle page from a reverse proxy that already committed to the stream). This
 * exists because `readSseJson`'s baseline consumers span unrelated transports
 * whose error handling a text yield would subtly change; new call sites opt in.
 *
 * Note that the text lane is only the frames `JSON.parse` *rejected*: a frame
 * carrying a JSON-encoded string (`data: "429 Too Many Requests"`) parses, so it
 * is yielded as that string and is indistinguishable from a rejected frame by
 * type alone. Consumers branching on `typeof === "string"` therefore see both,
 * which is the safe direction — each is classified as text rather than trusted as
 * an event object.
 */
export async function* readSseJsonOrText<T>(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	onEvent?: SseEventObserver,
	/**
	 * Called when iteration ends on the OpenAI `[DONE]` sentinel. Lets a
	 * consumer tell a server-agreed end from a bare EOF without attaching an
	 * `onEvent` observer (which turns on per-line raw capture).
	 */
	onDone?: () => void,
): AsyncGenerator<T | string> {
	for await (const frame of readSseFrames<T>(stream, signal, onEvent, onDone)) {
		if (!frame.ok) yield frame.raw;
		else yield frame.value;
	}
}

/**
 * A single Server-Sent Event dispatched on a blank-line boundary.
 *
 * - `event` is the value of the most recent `event:` field, or `null` if none.
 * - `data` is the concatenation (joined by `\n`) of every `data:` field in the
 *   event, exactly as required by the SSE spec.
 * - `raw` is the list of decoded non-empty lines that made up the event,
 *   preserved for diagnostic context (error reporting, debugging). The
 *   dispatching blank line is not included.
 * - `id` and `retry` are present only when the event carried valid fields with
 *   those names. Control-only events are yielded so reconnecting transports can
 *   retain the cursor and server-requested retry interval.
 */
export interface ServerSentEvent {
	event: string | null;
	data: string;
	/**
	 * Decoded wire lines for this event (`event:`/`data:`/etc.), for the
	 * diagnostic pipeline. Populated only when the reader opts in via
	 * {@link ReadSseEventsOptions.captureRaw} (or attaches an `onSseEvent`
	 * observer to the JSON readers, which opt in automatically); otherwise a
	 * shared, frozen empty array — copy or reassign it, never mutate it in
	 * place. Direct `readSseEvents` callers that need wire text must pass
	 * `{ captureRaw: true }` — the field is allocation-free by default so
	 * the token path pays no per-frame array/slice cost.
	 */
	raw: readonly string[];
	id?: string;
	retry?: number;
	/**
	 * Set only on a comment line reported through {@link ReadSseEventsOptions.onComment}
	 * (a keep-alive such as `: keep-alive`): its text after the colon. `event` is
	 * null and `data` empty; such a line is never yielded as an event.
	 */
	comment?: string;
}

interface SseEventState {
	event: string | null;
	// `data` accumulates across multiple `data:` lines per the SSE spec, joined
	// by `\n`. We keep the running string here and append as lines arrive instead
	// of buffering an array and joining at flush. `null` means "no data: field
	// seen yet" (distinct from a `data:` field with an empty value).
	data: string | null;
	// Diagnostic wire lines, captured only when a reader asked for them (see
	// `readSseEventsOptions.captureRaw`): per-frame array+slice allocation on
	// the token path otherwise. `null` means capture is off.
	raw: string[] | null;
	id?: string;
	retry?: number;
	onComment?: (comment: ServerSentEvent) => void;
}

// Complete lines are decoded in one batch per source chunk. Each batch ends on
// an ASCII line-ending byte, which cannot split a multi-byte UTF-8 sequence.
const SSE_DECODER = new TextDecoder("utf-8");

/**
 * `raw` of every event dispatched with capture off. Shared instead of one
 * fresh array per event; frozen so an in-place mutation throws rather than
 * leaking lines into every other event (consumers copy or reassign `raw`).
 */
const EMPTY_RAW: readonly string[] = Object.freeze<string[]>([]);

function flushSseEvent(state: SseEventState): ServerSentEvent | null {
	if (state.event === null && state.data === null && state.id === undefined && state.retry === undefined) {
		if (state.raw !== null) state.raw = [];
		return null;
	}
	const event: ServerSentEvent = {
		event: state.event,
		data: state.data ?? "",
		raw: state.raw ?? EMPTY_RAW,
	};
	if (state.id !== undefined) event.id = state.id;
	if (state.retry !== undefined) event.retry = state.retry;
	state.event = null;
	state.data = null;
	if (state.raw !== null) state.raw = [];
	state.id = undefined;
	state.retry = undefined;
	return event;
}

function pushSseLine(line: string, state: SseEventState): ServerSentEvent | null {
	if (line.length === 0) return flushSseEvent(state);

	// Comment line: keep in `raw` for diagnostic context, skip parsing.
	if (line.charCodeAt(0) === 0x3a /* ':' */) {
		state.raw?.push(line);
		if (state.onComment) {
			const comment = line.charCodeAt(1) === 0x20 /* ' ' */ ? line.slice(2) : line.slice(1);
			state.onComment({ event: null, data: "", raw: [line], comment });
		}
		return null;
	}

	state.raw?.push(line);

	const colon = line.indexOf(":");
	const fieldName = colon === -1 ? line : line.slice(0, colon);
	let value = colon === -1 ? "" : line.slice(colon + 1);
	if (value.charCodeAt(0) === 0x20 /* ' ' */) value = value.slice(1);

	if (fieldName === "event") {
		state.event = value;
	} else if (fieldName === "data") {
		if (state.data === null) {
			state.data = value;
		} else {
			state.data += "\n";
			state.data += value;
		}
	} else if (fieldName === "id") {
		if (!value.includes("\0")) state.id = value;
	} else if (fieldName === "retry" && value.length > 0) {
		let valid = true;
		for (let index = 0; index < value.length; index++) {
			const code = value.charCodeAt(index);
			if (code < 0x30 || code > 0x39) {
				valid = false;
				break;
			}
		}
		if (valid) {
			const retry = Number(value);
			if (Number.isSafeInteger(retry)) state.retry = retry;
		}
	}
	return null;
}

/**
 * Stream raw Server-Sent Events from an HTTP response body.
 *
 * Yields one `ServerSentEvent` per blank-line dispatch. The consumer is
 * responsible for parsing `data` (e.g. JSON, plain text, error envelope).
 * Use `readSseJson` instead when every event is a single `data:` JSON object
 * and you don't need access to the `event:` field.
 *
 * Internally backed by a Buffer-based reader (`ConcatSink`) that batches all
 * complete lines in each source chunk into one UTF-8 decode.
 *
 * @example
 * ```ts
 * for await (const sse of readSseEvents(response.body!)) {
 *   if (sse.event === "ping") continue;
 *   const obj = JSON.parse(sse.data);
 * }
 * ```
 */
export interface ReadSseEventsOptions {
	/**
	 * Capture per-line wire text into `event.raw` for the diagnostic
	 * pipeline (`onSseEvent` observers, raw-SSE viewer). Off by default:
	 * every frame otherwise pays an array allocation plus one string slice
	 * per line on the token path.
	 */
	captureRaw?: boolean;
	/**
	 * Called with each comment line (`: keep-alive`), which dispatches no event:
	 * servers send them to hold an idle stream open, so a diagnostic observer can
	 * tell a quiet stream from a dead one. The comment is never yielded.
	 */
	onComment?: (comment: ServerSentEvent) => void;
}

export async function* readSseEvents(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	options?: ReadSseEventsOptions,
): AsyncGenerator<ServerSentEvent> {
	const lineBuffer = new ConcatSink();
	const captureRaw = options?.captureRaw === true;
	const state: SseEventState = {
		event: null,
		data: null,
		raw: captureRaw ? [] : null,
		onComment: options?.onComment,
	};
	const source = abortableSource(stream, signal);
	try {
		for await (const chunk of source) {
			const text = lineBuffer.appendAndFlushText(chunk, SSE_DECODER);
			if (text === undefined) continue;
			let start = 0;
			while (start < text.length) {
				let lineEnd = start;
				while (lineEnd < text.length) {
					const code = text.charCodeAt(lineEnd);
					if (code === LF || code === CR) break;
					lineEnd++;
				}
				const event = pushSseLine(text.slice(start, lineEnd), state);
				if (event) yield event;
				if (text.charCodeAt(lineEnd) === CR && text.charCodeAt(lineEnd + 1) === LF) {
					lineEnd++;
				}
				start = lineEnd + 1;
			}
		}
		// Treat any trailing partial line (no terminating line ending) as complete.
		if (!lineBuffer.isEmpty) {
			const tail = lineBuffer.flush();
			if (tail) {
				lineBuffer.clear();
				const event = pushSseLine(SSE_DECODER.decode(tail), state);
				if (event) {
					trailingEvents.add(event);
					yield event;
				}
			}
		}
		// Real services don't always close on a blank line — flush any pending event.
		const trailing = flushSseEvent(state);
		if (trailing) {
			trailingEvents.add(trailing);
			yield trailing;
		}
	} catch (err) {
		if (signal?.aborted) return;
		throw err;
	}
}

/** Maximum input per cooperative parse turn (bytes for byte input, UTF-16 code units for text). */
export const JSONL_PARSE_WINDOW = 64 * 1024;

/** Cut at a physical newline, exceeding the window only if the first line itself does not fit. */
export function jsonlWindowEnd(buffer: string | Uint8Array, start: number, window: number): number {
	const limit = start + window;
	if (limit >= buffer.length) return buffer.length;
	let newline: number;
	if (typeof buffer === "string") {
		newline = buffer.lastIndexOf("\n", limit - 1);
		if (newline < start) newline = buffer.indexOf("\n", limit);
	} else {
		newline = buffer.lastIndexOf(LF, limit - 1);
		if (newline < start) newline = buffer.indexOf(LF, limit);
	}
	return newline === -1 ? buffer.length : newline + 1;
}

interface LenientJsonlOptions {
	onMalformedRecord?: () => void;
}

function* parseJsonlWindows<T>(buffer: string, options: LenientJsonlOptions, budget: number): Generator<void, T[]> {
	let entries: T[] | undefined;
	let cursor = 0;
	let window = budget;
	let work = 0;
	while (cursor < buffer.length) {
		const end = jsonlWindowEnd(buffer, cursor, window);
		const attempted = end - cursor;
		// Count attempted input, not just consumed bytes: a malformed line near
		// the start can otherwise trigger many parses in the same turn.
		if (work > 0 && work + attempted > budget) {
			yield;
			work = 0;
		}
		work += attempted;
		const { values, error, read, done } = Bun.JSONL.parseChunk(buffer, cursor, end);
		if (values.length > 0) {
			const batch = values as T[];
			if (!entries) entries = batch;
			else for (const entry of batch) entries.push(entry);
		}
		if (error) {
			let malformedStart = read;
			while (malformedStart < buffer.length && isWhitespace(buffer.charCodeAt(malformedStart))) malformedStart++;
			const nextNewline = buffer.indexOf("\n", malformedStart);
			const malformedEnd = nextNewline === -1 ? buffer.length : nextNewline;
			if (buffer.substring(malformedStart, malformedEnd).trim().length > 0) options.onMalformedRecord?.();
			if (nextNewline === -1) break;
			cursor = nextNewline + 1;
			// In cooperative mode start at one line after an error, then widen again on success.
			window = Number.isFinite(budget) ? 1 : budget;
		} else if (done) {
			cursor = end;
			window = Math.min(budget, Math.max(window, attempted) * 2);
		} else if (read !== cursor) {
			cursor = read;
		} else if (end < buffer.length) {
			// Bun accepts a JSON value split over multiple physical lines. Retry
			// the unfinished value with a larger window, not as a malformed line.
			window = Math.max(window, attempted) * 2;
		} else {
			if (buffer.substring(cursor).trim().length > 0) options.onMalformedRecord?.();
			break;
		}
	}
	return entries ?? [];
}

/**
 * Parse a complete JSONL string, skipping malformed lines instead of throwing.
 *
 * Uses `Bun.JSONL.parseChunk` internally. On parse errors, the malformed
 * region is skipped up to the next newline and parsing continues.
 *
 * @param options.onMalformedRecord Called once for every skipped JSONL record.
 * @example
 * ```ts
 * const entries = parseJsonlLenient<MyType>(fileContents);
 * ```
 */
export function parseJsonlLenient<T>(buffer: string, options: LenientJsonlOptions = {}): T[] {
	// With no work limit the iterator runs straight to completion.
	const windows = parseJsonlWindows<T>(buffer, options, Number.POSITIVE_INFINITY);
	let result = windows.next();
	while (!result.done) result = windows.next();
	return result.value;
}

/** Lenient full-content parsing that yields to the event loop between newline-cut windows. */
export async function parseJsonlLenientAsync<T>(buffer: string, options: LenientJsonlOptions = {}): Promise<T[]> {
	const windows = parseJsonlWindows<T>(buffer, options, JSONL_PARSE_WINDOW);
	let result = windows.next();
	while (!result.done) {
		await setImmediate();
		result = windows.next();
	}
	return result.value;
}
