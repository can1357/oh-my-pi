import type { Model, ProviderResponseMetadata, RawSseEvent } from "@oh-my-pi/pi-ai";
import { logger, materializeString } from "@oh-my-pi/pi-utils";

const MAX_RAW_SSE_EVENTS = 1_000;
const MAX_RAW_SSE_CHARS = 512_000;
const MAX_RAW_SSE_EVENT_CHARS = 64_000;
// Reserve room for the `: omp-debug-truncated` / `: omp-debug-elided` marker
// lines so a trimmed event stays within MAX_RAW_SSE_EVENT_CHARS overall.
const TRIM_MARKER_RESERVE = 200;
// Caps applied to individual tool entries when compacting a `tools` array
// inside an oversized `data:` payload.
const MAX_TOOL_SCHEMA_CHARS = 200;
const MAX_TOOL_DESCRIPTION_CHARS = 200;

/** A captured provider response or raw server-sent event. */
export type RawSseDebugRecord =
	| {
			kind: "response";
			sequence: number;
			timestamp: number;
			provider?: string;
			model?: string;
			api?: string;
			status: number;
			requestId?: string | null;
			transport?: string;
	  }
	| {
			kind: "event";
			sequence: number;
			timestamp: number;
			provider?: string;
			model?: string;
			api?: string;
			/** Known owner of this frame; receipt order alone cannot distinguish concurrent requests. */
			requestId?: string;
			event: string | null;
			raw: string[];
			truncated: boolean;
			originalChars: number;
	  };

/** Retained events and eviction counters at a point in time. */
export interface RawSseDebugSnapshot {
	records: readonly RawSseDebugRecord[];
	droppedRecords: number;
	droppedChars: number;
	totalEvents: number;
	lastUpdatedAt?: number;
}

/** Records appended after a sequence, plus the home buffer's counters, as {@link RawSseDebugBuffer.apply} takes. */
export interface RawSseDebugDelta {
	readonly records: readonly RawSseDebugRecord[];
	readonly droppedRecords: number;
	readonly droppedChars: number;
	readonly totalEvents: number;
	readonly lastUpdatedAt: number | undefined;
}

/** What a raw-SSE viewer or a report reads: a local capture, or a mirror of a remote session's. */
export interface RawSseSource {
	subscribe(listener: () => void): () => void;
	snapshot(): RawSseDebugSnapshot;
	toRawText(): string;
}

/** Starts watching a remote capture: feeds each delta to `sink`; the returned callable stops it. */
export type RawSseWatch = (sink: (delta: RawSseDebugDelta) => void) => Promise<() => void | Promise<void>>;

// Per-record char counts are stored in a parallel array (`#recordChars`) on
// the buffer rather than stamped onto each record via a symbol property.
// Stamping triggered hidden-class transitions in V8/JSC — the previous
// revision saw `trimRawLines` regress 4× (0.5s → 2.0s in a 50s profile)
// because every event-record allocation went through the slow dictionary
// path. The parallel array keeps records as plain monomorphic objects.
type TrimResult = { raw: string[]; truncated: boolean; originalChars: number; chars: number };

// `chars` uses the historical formula `reduce(line.length + 1, init = 1)` so
// the accounting matches the previous `countRecordChars` byte-for-byte (the
// trailing +1 covers the record-level newline that `rawRecordText` appends in
// `toRawText`).
function countChars(lines: readonly string[]): number {
	let chars = 0;
	for (let i = 0; i < lines.length; i++) chars += lines[i].length + 1;
	return chars;
}

function elideText(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}… (+${text.length - max} chars)`;
}

// Shrinks one tool definition in place: schemas (`parameters` for OpenAI
// shapes, `input_schema` for Anthropic) become elided JSON strings and long
// descriptions are cut, while `name`/`type` survive untouched. Chat-completions
// nests the payload under `function`.
function compactToolEntry(tool: unknown): boolean {
	if (typeof tool !== "object" || tool === null) return false;
	const obj = tool as Record<string, unknown>;
	let changed = false;
	if (typeof obj.function === "object" && obj.function !== null) {
		changed = compactToolEntry(obj.function);
	}
	for (const key of ["parameters", "input_schema"]) {
		const schema = obj[key];
		if (schema === undefined || schema === null) continue;
		const text = typeof schema === "string" ? schema : JSON.stringify(schema);
		if (text.length <= MAX_TOOL_SCHEMA_CHARS) continue;
		obj[key] = elideText(text, MAX_TOOL_SCHEMA_CHARS);
		changed = true;
	}
	if (typeof obj.description === "string" && obj.description.length > MAX_TOOL_DESCRIPTION_CHARS) {
		obj.description = elideText(obj.description, MAX_TOOL_DESCRIPTION_CHARS);
		changed = true;
	}
	return changed;
}

// Walks a parsed SSE payload and compacts every `tools` array it finds
// (e.g. `response.tools` echoed back by the Responses API). Mutates `node`.
function compactToolsDeep(node: unknown): boolean {
	if (Array.isArray(node)) {
		let changed = false;
		for (const item of node) changed = compactToolsDeep(item) || changed;
		return changed;
	}
	if (typeof node !== "object" || node === null) return false;
	let changed = false;
	const obj = node as Record<string, unknown>;
	for (const key in obj) {
		const value = obj[key];
		if (key === "tools" && Array.isArray(value)) {
			for (const tool of value) changed = compactToolEntry(tool) || changed;
		} else {
			changed = compactToolsDeep(value) || changed;
		}
	}
	return changed;
}

// Rewrites oversized `data:` lines with tool schemas compacted. Returns null
// when nothing changed (unparseable payloads or no tools to shrink). Only
// invoked on events that already blew the budget, so the JSON round-trip is
// off the streaming hot path.
function compactToolLines(raw: readonly string[]): string[] | null {
	let changed = false;
	const out = raw.map(line => {
		if (!line.startsWith("data:") || line.length <= MAX_TOOL_SCHEMA_CHARS) return line;
		const start = line.charCodeAt(5) === 32 ? 6 : 5;
		try {
			const parsed = JSON.parse(line.slice(start));
			if (!compactToolsDeep(parsed)) return line;
			changed = true;
			return `data: ${JSON.stringify(parsed)}`;
		} catch {
			return line;
		}
	});
	return changed ? out : null;
}

// Keeps the first and last portions of an over-budget event and drops the
// middle, so leading fields (id/model/status) AND trailing fields
// (usage/finish_reason) both stay visible. A `: omp-debug-elided` comment
// marks the cut; split lines carry `…` at the cut edge.
function headTailTrim(lines: string[], budget: number, elidedTotal: number): string[] {
	const headBudget = budget >> 1;
	const tailBudget = budget - headBudget;

	let i = 0;
	let headRemaining = headBudget;
	const out: string[] = [];
	while (i < lines.length && lines[i].length + 1 <= headRemaining) {
		headRemaining -= lines[i].length + 1;
		out.push(lines[i]);
		i++;
	}

	let j = lines.length - 1;
	let tailRemaining = tailBudget;
	const tail: string[] = [];
	while (j >= i && lines[j].length + 1 <= tailRemaining) {
		tailRemaining -= lines[j].length + 1;
		tail.push(lines[j]);
		j--;
	}
	tail.reverse();

	let elided = elidedTotal - countChars(out) - countChars(tail);
	if (i <= j) {
		// lines[i..j] straddle the cut: keep a head slice of the first and a
		// tail slice of the last (the same line when i === j).
		const headSlice = lines[i].slice(0, Math.max(0, headRemaining - 2));
		const tailStart =
			i === j
				? Math.max(headSlice.length, lines[j].length - tailRemaining + 2)
				: Math.max(0, lines[j].length - tailRemaining + 2);
		const tailSlice = lines[j].slice(tailStart);
		elided -= headSlice.length + tailSlice.length;
		if (headSlice.length > 0) out.push(`${headSlice}…`);
		out.push(`: omp-debug-elided chars=${Math.max(0, elided)}`);
		if (tailSlice.length > 0) out.push(`…${tailSlice}`);
	} else if (elided > 0) {
		out.push(`: omp-debug-elided chars=${elided}`);
	}
	out.push(...tail);
	return out;
}

// Trim pipeline for one SSE event:
//   1. fits → return `raw` **by reference** (ownership contract at
//      `RawSseDebugBuffer.recordEvent` below).
//   2. over budget → compact tool schemas inside `data:` JSON payloads;
//      if that alone fits, the payload stays parseable JSON.
//   3. still over → head+tail trim (middle elided).
// Any trimmed result ends with the `: omp-debug-truncated` marker carrying
// the original size.
function trimRawLines(raw: string[]): TrimResult {
	const originalChars = countChars(raw);
	if (originalChars <= MAX_RAW_SSE_EVENT_CHARS) {
		return { raw, truncated: false, originalChars, chars: originalChars + 1 };
	}

	const budget = MAX_RAW_SSE_EVENT_CHARS - TRIM_MARKER_RESERVE;
	let lines = compactToolLines(raw) ?? raw;
	const compactedChars = lines === raw ? originalChars : countChars(lines);
	if (compactedChars > budget) {
		lines = headTailTrim(lines, budget, compactedChars);
	} else if (lines === raw) {
		lines = raw.slice();
	}
	// Kept windows outlive the incoming frame; detach them from its backing storage.
	lines = lines.map(materializeString);
	lines.push(`: omp-debug-truncated originalChars=${originalChars}`);
	return { raw: lines, truncated: true, originalChars, chars: countChars(lines) + 1 };
}

/** Format a captured event timestamp as an ISO instant. */
export function formatRawSseIsoTime(timestamp: number): string {
	return new Date(timestamp).toISOString();
}

/** Encode response metadata as an SSE comment. */
export function formatRawSseResponseComment(record: Extract<RawSseDebugRecord, { kind: "response" }>): string {
	const fields = [
		"omp-response",
		`ts=${formatRawSseIsoTime(record.timestamp)}`,
		`status=${record.status}`,
		record.provider ? `provider=${record.provider}` : undefined,
		record.model ? `model=${record.model}` : undefined,
		record.api ? `api=${record.api}` : undefined,
		record.requestId ? `requestId=${record.requestId}` : undefined,
		record.transport ? `transport=${record.transport}` : undefined,
	].filter((field): field is string => field !== undefined);
	return `: ${fields.join(" ")}`;
}

/** Return wire-format lines for a captured record. */
export function rawSseRecordLines(record: RawSseDebugRecord): string[] {
	if (record.kind === "response") return [formatRawSseResponseComment(record)];
	return record.raw;
}

function rawRecordText(record: RawSseDebugRecord): string {
	return `${rawSseRecordLines(record).join("\n")}\n`;
}

function metadataTransport(response: ProviderResponseMetadata): string | undefined {
	const value = response.metadata?.lastTransport;
	return typeof value === "string" ? value : undefined;
}

/** Bounded, observable capture of raw provider responses and SSE frames. */
export class RawSseDebugBuffer implements RawSseSource {
	#records: (RawSseDebugRecord | undefined)[] = [];
	// Parallel to `#records`: `#recordChars[i]` is the precomputed char count
	// for `#records[i]`. Kept in lockstep by `#append` (push both) and
	// `#enforceLimits` (clear both slots and advance `#head` to evict, then
	// `slice` both together when compacting). See the comment above the class
	// for why this is a sidecar array instead of a per-record property.
	#recordChars: number[] = [];
	// Head-index ring over `#records`/`#recordChars`: index of the oldest live
	// record. Eviction clears the record's slot, so the record is freed at once,
	// and advances `#head` (amortized O(1)) rather than an O(n) front `shift()`;
	// the cleared `[0, #head)` prefix is reclaimed lazily by `#enforceLimits`.
	// Live count is `#records.length - #head`; the live records are
	// `#records[#head ..]`, and only the cleared slots before them are `undefined`.
	#head = 0;
	#totalChars = 0;
	#droppedRecords = 0;
	#droppedChars = 0;
	#totalEvents = 0;
	#lastUpdatedAt: number | undefined;
	#nextSequence = 1;
	#revision = 0;
	#listeners = new Set<() => void>();
	#emitScheduled = false;

	/** Bumped on every change to the captured window (append, eviction, clear); equal revisions mean equal snapshots. */
	get revision(): number {
		return this.#revision;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	recordResponse(response: ProviderResponseMetadata, model?: Model): void {
		const record: RawSseDebugRecord = {
			kind: "response",
			sequence: this.#nextSequence++,
			timestamp: Date.now(),
			provider: model?.provider,
			model: model?.id,
			api: model?.api,
			status: response.status,
			requestId: response.requestId,
			transport: metadataTransport(response),
		};
		this.#append(record, formatRawSseResponseComment(record).length + 1);
	}

	// Ownership contract for `event.raw`:
	//   The caller (`notifyRawSseEvent` in `packages/ai/src/utils/sse-debug.ts`)
	//   hands us a freshly-allocated `string[]` per event and never retains,
	//   mutates, or re-dispatches it.
	//   That lets `trimRawLines` keep the array by reference instead of
	//   cloning on every chunk — a measurable savings on the streaming hot
	//   path. If a future observer-chain mutates the array, restore the
	//   `raw.slice()` defensive copy inside `trimRawLines`.
	recordEvent(event: RawSseEvent, model?: Model): void {
		const trimmed = trimRawLines(event.raw);
		this.#totalEvents += 1;
		this.#append(
			{
				kind: "event",
				sequence: this.#nextSequence++,
				timestamp: Date.now(),
				provider: model?.provider,
				model: model?.id,
				api: model?.api,
				requestId: event.requestId,
				event: event.event,
				raw: trimmed.raw,
				truncated: trimmed.truncated,
				originalChars: trimmed.originalChars,
			},
			trimmed.chars,
		);
	}

	snapshot(): RawSseDebugSnapshot {
		return {
			// Only the cleared slots before `#head` are `undefined`.
			records: this.#records.slice(this.#head) as RawSseDebugRecord[],
			droppedRecords: this.#droppedRecords,
			droppedChars: this.#droppedChars,
			totalEvents: this.#totalEvents,
			lastUpdatedAt: this.#lastUpdatedAt,
		};
	}

	toRawText(): string {
		// Reads the live window directly: `rawRecordText` only computes a string
		// from each record, so no caller-visible mutation is possible. With a
		// non-empty cleared prefix we map a slice past `#head`; `#head === 0` (the
		// common case, no cleared slot) maps `#records` in place with no extra copy.
		const live = (this.#head === 0 ? this.#records : this.#records.slice(this.#head)) as RawSseDebugRecord[];
		const body = live.map(rawRecordText).join("\n");
		if (this.#droppedRecords === 0) return body;
		const dropped = `: omp-debug-dropped records=${this.#droppedRecords} chars=${this.#droppedChars}\n\n`;
		return body.length > 0 ? `${dropped}${body}` : dropped;
	}

	/** Private payload capture for one response, even if other requests' frames are interleaved or its headers were evicted. */
	toRequestText(provider: string, requestId: string): string | undefined {
		const lines: string[] = [];
		let events = 0;
		let truncated = 0;
		for (let i = this.#head; i < this.#records.length; i++) {
			const record = this.#records[i];
			if (record?.provider !== provider || record.requestId !== requestId) continue;
			if (record.kind === "event") {
				events++;
				if (record.truncated) truncated++;
			}
			lines.push(rawRecordText(record));
		}
		if (!events) return undefined;
		return `: local-only payload capture; retained_events=${events} truncated_events=${truncated}\n\n${lines.join("\n")}`;
	}

	/** Records appended after `sequence` plus the buffer's counters, for a mirror to {@link apply}. */
	since(sequence: number): RawSseDebugDelta {
		const live = (this.#head === 0 ? this.#records : this.#records.slice(this.#head)) as RawSseDebugRecord[];
		let start = live.length;
		while (start > 0 && live[start - 1]!.sequence > sequence) start--;
		return {
			records: live.slice(start),
			droppedRecords: this.#droppedRecords,
			droppedChars: this.#droppedChars,
			totalEvents: this.#totalEvents,
			lastUpdatedAt: this.#lastUpdatedAt,
		};
	}

	/** Append a delta captured on another thread, keeping each record's sequence and the home's counters. */
	apply(delta: RawSseDebugDelta): void {
		for (const record of delta.records) {
			// The same accounting `#append` uses when the home thread captured the record.
			const chars =
				record.kind === "response" ? formatRawSseResponseComment(record).length + 1 : countChars(record.raw) + 1;
			this.#push(record, chars);
		}
		if (delta.records.length > 0) {
			this.#enforceLimits();
			this.#revision += 1;
		}
		this.#droppedRecords = delta.droppedRecords;
		this.#droppedChars = delta.droppedChars;
		this.#totalEvents = delta.totalEvents;
		this.#lastUpdatedAt = delta.lastUpdatedAt;
		this.#emit();
	}

	/**
	 * Drop every retained record and reset accounting. Called from
	 * {@link AgentSession} teardown so a disposed (e.g. parked subagent) session
	 * releases its bounded captured wire records. Notifies subscribers so a live
	 * debug viewer redraws empty.
	 */
	clear(): void {
		this.#records = [];
		this.#recordChars = [];
		this.#head = 0;
		this.#totalChars = 0;
		this.#droppedRecords = 0;
		this.#droppedChars = 0;
		this.#totalEvents = 0;
		this.#lastUpdatedAt = undefined;
		this.#revision += 1;
		this.#emit();
	}

	#append(record: RawSseDebugRecord, chars: number): void {
		this.#push(record, chars);
		this.#enforceLimits();
		this.#revision += 1;
		this.#emit();
	}

	#push(record: RawSseDebugRecord, chars: number): void {
		this.#records.push(record);
		this.#recordChars.push(chars);
		this.#totalChars += chars;
		this.#lastUpdatedAt = record.timestamp;
	}

	#enforceLimits(): void {
		while (this.#records.length - this.#head > MAX_RAW_SSE_EVENTS || this.#totalChars > MAX_RAW_SSE_CHARS) {
			if (this.#records.length - this.#head === 0) break;
			const chars = this.#recordChars[this.#head] ?? 0;
			// Clear the slot now, so the evicted record does not stay reachable until the slice below.
			this.#records[this.#head] = undefined;
			this.#recordChars[this.#head] = 0;
			this.#head += 1;
			this.#totalChars = Math.max(0, this.#totalChars - chars);
			this.#droppedRecords += 1;
			this.#droppedChars += chars;
		}
		// Reclaim the cleared `[0, #head)` prefix once it grows large: one O(n)
		// memmove amortized over many O(1) evictions, bounding the backing arrays
		// to ~2x the live window. `#head >= MAX_RAW_SSE_EVENTS` covers the
		// full-record-count steady state; `#head > liveCount` covers a small live
		// window held by a few large records under the char budget.
		const liveCount = this.#records.length - this.#head;
		if (this.#head >= MAX_RAW_SSE_EVENTS || this.#head > liveCount) {
			this.#records = this.#records.slice(this.#head);
			this.#recordChars = this.#recordChars.slice(this.#head);
			this.#head = 0;
		}
	}

	#emit(): void {
		const count = this.#listeners.size;
		if (count === 0) return;
		// With a single listener (the common case — RawSse debug viewer is the
		// only subscriber), keep eager emit so per-event semantics are
		// preserved. With multiple listeners, coalesce bursts of events into
		// one microtask-deferred fan-out to avoid N×M listener invocations
		// during a streaming response.
		if (count === 1) {
			this.#fanOut();
			return;
		}
		if (this.#emitScheduled) return;
		this.#emitScheduled = true;
		queueMicrotask(() => {
			this.#emitScheduled = false;
			this.#fanOut();
		});
	}

	#fanOut(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch {
				// Debug viewers must not be able to break stream capture.
			}
		}
	}
}

/**
 * Main-thread mirror of a capture owned by another thread (a worker-homed
 * session's). Watches the home only while something subscribes, so a focused
 * session streams nothing extra until its raw view opens.
 */
export class RawSseMirror implements RawSseSource {
	readonly #watch: RawSseWatch;
	readonly #buffer = new RawSseDebugBuffer();
	#subscribers = 0;
	#stop: (() => void | Promise<void>) | undefined;
	#starting = false;
	#disposed = false;

	constructor(watch: RawSseWatch) {
		this.#watch = watch;
	}

	subscribe(listener: () => void): () => void {
		const unsubscribe = this.#buffer.subscribe(listener);
		this.#subscribers += 1;
		if (this.#subscribers === 1) void this.#start();
		let live = true;
		return () => {
			if (!live) return;
			live = false;
			unsubscribe();
			this.#subscribers -= 1;
			if (this.#subscribers === 0) this.#stopWatch();
		};
	}

	snapshot(): RawSseDebugSnapshot {
		return this.#buffer.snapshot();
	}

	toRawText(): string {
		return this.#buffer.toRawText();
	}

	/** Stop watching the home and drop the mirrored capture (the session is gone). */
	close(): void {
		this.#disposed = true;
		this.#stopWatch();
		this.#buffer.clear();
	}

	async #start(): Promise<void> {
		if (this.#disposed || this.#starting) return;
		this.#starting = true;
		try {
			const stop = await this.#watch(delta => this.#buffer.apply(delta));
			if (this.#disposed || this.#subscribers === 0) this.#callStop(stop);
			else this.#stop = stop;
		} catch (error) {
			logger.warn("Raw SSE mirror failed to start watching", { error: String(error) });
		} finally {
			this.#starting = false;
		}
	}

	#stopWatch(): void {
		const stop = this.#stop;
		this.#stop = undefined;
		if (stop) this.#callStop(stop);
	}

	#callStop(stop: () => void | Promise<void>): void {
		try {
			void Promise.resolve(stop()).catch(error => {
				logger.warn("Raw SSE mirror failed to stop watching", { error: String(error) });
			});
		} catch (error) {
			logger.warn("Raw SSE mirror failed to stop watching", { error: String(error) });
		}
	}
}
