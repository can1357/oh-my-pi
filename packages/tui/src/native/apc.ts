/**
 * TSP message framing: APC strings in both directions.
 *
 *     ESC _ tsp ; <verb> [; <key>=<value>]* ; <body> ESC \
 *
 * A body longer than the negotiated APC limit (in UTF-8 bytes) is split into
 * chunks that share a `c=<id>` parameter; every chunk but the last carries
 * `m=1`, and the message's own parameters ride on the first chunk only. A
 * chunk never splits a code point and never starts with a segment a reader
 * would take for a parameter (`x=1;…`).
 *
 * Decoding is tolerant: unknown fields survive, unknown verbs and events are
 * dropped, and a message missing a required field decodes to null.
 */
import { TSP_APC_ID, TSP_VERSION, type TspEvent, type TspQuery, type TspReply, type TspVerb } from "@oh-my-pi/pi-wire";

const APC_START = "\x1b_";
const ST = "\x1b\\";
const PREFIX = `${APC_START}${TSP_APC_ID};`;

/** A TSP message as it travels: verb, parameters and the still-encoded body. */
export interface RawTspMessage {
	readonly verb: string;
	readonly params: Readonly<Record<string, string>>;
	readonly body: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let nextChunkId = 0;

function isKeyByte(byte: number): boolean {
	return (
		(byte >= 0x30 && byte <= 0x39) ||
		(byte >= 0x41 && byte <= 0x5a) ||
		(byte >= 0x61 && byte <= 0x7a) ||
		byte === 0x5f
	);
}

function header(verb: string, params: Readonly<Record<string, string>> | undefined): string {
	let out = `${PREFIX}${verb};`;
	if (params) for (const key in params) out += `${key}=${params[key]};`;
	return out;
}

/**
 * Encode one message, chunked to `limit` body bytes. Parameter keys must be
 * `[A-Za-z0-9_]+` and values must not contain `;`.
 */
export function encodeTsp(
	verb: TspVerb | "t",
	body: string,
	params?: Readonly<Record<string, string>>,
	limit = Number.POSITIVE_INFINITY,
): string {
	// Every UTF-16 unit is at most 3 UTF-8 bytes: short bodies skip the byte count.
	const size = body.length * 3 <= limit ? body.length : Buffer.byteLength(body);
	if (size <= limit) return `${header(verb, params)}${body}${ST}`;
	// For ASCII (including base64 blobs) byte offsets are string offsets. Slice
	// the original rather than encoding the whole body and decoding each chunk.
	const bytes = size === body.length ? undefined : encoder.encode(body);
	const byteAt = (at: number): number => (bytes ? bytes[at]! : body.charCodeAt(at));
	const id = (nextChunkId++).toString(36);
	const step = Math.max(1, Math.floor(limit));
	let out = "";
	let start = 0;
	let first = true;
	let checkedTo = 0;
	let lastSemicolon: number | undefined;
	while (start < size) {
		let end = size;
		if (size - start > step) {
			end = start + step;
			if (bytes) {
				while (end > start && (bytes[end]! & 0xc0) === 0x80) end--;
				if (end === start) {
					// The first code point alone exceeds the limit.
					end = start + step + 1;
					while (end < size && (bytes[end]! & 0xc0) === 0x80) end++;
				}
			}
			// Every suffix of one key run has the same `=value;` tail. Check it
			// once, even when the run spans many chunks or forces a long retreat.
			if (end >= checkedTo) {
				let keyEnd = end;
				while (keyEnd < size && isKeyByte(byteAt(keyEnd))) keyEnd++;
				const hasEquals = keyEnd > end && keyEnd < size && byteAt(keyEnd) === 0x3d;
				if (hasEquals && (lastSemicolon ??= bytes ? bytes.lastIndexOf(0x3b) : body.lastIndexOf(";")) > keyEnd) {
					while (end > start && isKeyByte(byteAt(end))) end--;
					if (bytes) while (end > start && (bytes[end]! & 0xc0) === 0x80) end--;
					if (end === start) end = keyEnd; // No cut fits: take the `=` boundary.
				} else {
					checkedTo = keyEnd;
				}
			}
		}
		const last = end >= size;
		const chunkParams: Record<string, string> = first && params ? { ...params, c: id } : { c: id };
		if (!last) chunkParams.m = "1";
		const chunk = bytes ? decoder.decode(bytes.subarray(start, end)) : body.slice(start, end);
		out += `${header(verb, chunkParams)}${chunk}${ST}`;
		first = false;
		start = end;
	}
	return out;
}

/** Encode `value` as a JSON-bodied message. */
export function encodeTspJson(verb: TspVerb | "t", value: unknown, limit?: number): string {
	return encodeTsp(verb, stringifyTspJson(value), undefined, limit);
}

const SURROGATE_ESCAPE = /\\ud[89a-f][0-9a-f]{2}/g;

/**
 * `JSON.stringify` for the wire. JavaScript strings may hold lone UTF-16
 * surrogates, which `JSON.stringify` emits as `\udXXX` escapes; strict
 * decoders (Tern) reject those and drop the whole message. Well-formed pairs
 * are emitted raw, so every surrogate escape in the output is a lone one and
 * becomes U+FFFD.
 */
export function stringifyTspJson(value: unknown): string {
	const json = JSON.stringify(value);
	const slash = json.indexOf("\\");
	if (slash < 0 || !json.includes("\\ud", slash)) return json;

	// Visit only surrogate candidates, not every escaped backslash in a code
	// block. An odd number of preceding backslashes makes this one literal.
	SURROGATE_ESCAPE.lastIndex = slash;
	let start = 0;
	let out = "";
	while (SURROGATE_ESCAPE.test(json)) {
		const at = SURROGATE_ESCAPE.lastIndex - 6;
		let first = at;
		while (json.charCodeAt(first - 1) === 0x5c) first--;
		if ((at - first) % 2 !== 0) continue;
		out += `${json.slice(start, at)}\\ufffd`;
		start = SURROGATE_ESCAPE.lastIndex;
	}
	return start === 0 ? json : out + json.slice(start);
}

const PARAM = /^([A-Za-z0-9_]+)=([^;]*);/;

/** Split the text after `tsp;` into verb, parameters and body. */
export function splitTspPayload(payload: string): RawTspMessage | null {
	const semi = payload.indexOf(";");
	if (semi <= 0) return null;
	const verb = payload.slice(0, semi);
	let rest = payload.slice(semi + 1);
	const params: Record<string, string> = {};
	for (;;) {
		const match = PARAM.exec(rest);
		if (!match) break;
		params[match[1]!] = match[2]!;
		rest = rest.slice(match[0].length);
	}
	return { verb, params, body: rest };
}

/** Parse one complete `ESC _ tsp;… ESC \` string; null when it is not a TSP message. */
export function parseTspApc(sequence: string): RawTspMessage | null {
	if (!sequence.startsWith(PREFIX)) return null;
	const end = sequence.endsWith(ST) ? sequence.length - ST.length : sequence.length;
	return splitTspPayload(sequence.slice(PREFIX.length, end));
}

/** Joins chunked messages (`c=`/`m=1`) back into whole ones. */
export class TspChunkReader {
	readonly #pending = new Map<string, { verb: string; params: Readonly<Record<string, string>>; parts: string[] }>();

	/** Feed one APC message; returns the whole message once its last chunk arrived, else null. */
	feed(message: RawTspMessage): RawTspMessage | null {
		const id = message.params.c;
		if (id === undefined) return message;
		let entry = this.#pending.get(id);
		if (!entry) {
			const { c: _c, m: _m, ...params } = message.params;
			entry = { verb: message.verb, params, parts: [] };
			this.#pending.set(id, entry);
		}
		entry.parts.push(message.body);
		if (message.params.m === "1") return null;
		this.#pending.delete(id);
		return { verb: entry.verb, params: entry.params, body: entry.parts.join("") };
	}

	/** Drop partial messages (a connection reset). */
	clear(): void {
		this.#pending.clear();
	}
}

type Json = Record<string, unknown>;

function parseObject(body: string): Json | null {
	try {
		const value: unknown = JSON.parse(body);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
	} catch {
		return null;
	}
}

const isString = (v: unknown): v is string => typeof v === "string";
const isId = (v: unknown): boolean => typeof v === "string" && v.length > 0;
const isNumber = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isBoolean = (v: unknown): boolean => typeof v === "boolean";
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every(isString);
/** A field whose presence would pick another shape (see `EVENT_SHAPES`). */
const absent = (v: unknown): boolean => v === undefined;
const optional =
	(check: (v: unknown) => boolean) =>
	(v: unknown): boolean =>
		v === undefined || check(v);

function isChangeValue(v: unknown): boolean {
	return v === null || isBoolean(v) || isNumber(v) || isString(v) || isStrings(v);
}

type Check = (v: unknown) => boolean;
type Shape = Readonly<Record<string, Check>>;
type EventShape<E> = E extends TspEvent ? Record<Exclude<keyof E, "ev">, Check> & Shape : never;

const UI = { sf: isId, id: isId };
const isCell: Check = v =>
	typeof v === "object" && v !== null && "w" in v && isNumber(v.w) && "h" in v && isNumber(v.h);
/** A `TspPicture`: the annotated image a terminal hands back. */
const isPicture: Check = v =>
	isCell(v) &&
	typeof v === "object" &&
	v !== null &&
	"mime" in v &&
	(v.mime === "image/png" || v.mime === "image/jpeg") &&
	"data" in v &&
	isString(v.data);

/** `audio-endpoints` entries: `{ id, label }` each. */
const isAudioEndpoints: Check = v =>
	Array.isArray(v) &&
	v.every(
		entry =>
			typeof entry === "object" &&
			entry !== null &&
			"id" in entry &&
			isId(entry.id) &&
			"label" in entry &&
			isString(entry.label) &&
			(!("mic" in entry) || isBoolean(entry.mic)),
	);

/**
 * Check each event before exposing it to typed listeners. Where the same tag has two
 * shapes, a present discriminator (`open`, `text`, `comment`) picks the downstream
 * route; a malformed one must not fall through to the other shape.
 */
const EVENT_SHAPES = {
	ack: [{ sf: isId, s: isNumber }],
	resize: [{ sf: optional(isId), cols: isNumber, cell: optional(isCell), visible: optional(isBoolean) }],
	theme: [{ dark: isBoolean }],
	motion: [{ reduce: isBoolean }],
	features: [{ features: isStrings }],
	visible: [{ sf: optional(isId), visible: isBoolean }],
	checkout: [{ sf: optional(isId), shown: isBoolean }],
	toggle: [
		{ ...UI, collapsed: isBoolean, key: optional(isString), open: absent },
		{ ...UI, open: isBoolean, item: optional(isString) },
	],
	select: [{ ...UI, item: isString }],
	activate: [{ ...UI, item: isString }],
	range: [{ ...UI, from: isNumber, to: isNumber }],
	action: [
		{ ...UI, act: isString, value: optional(isString), mods: optional(isStrings), checked: optional(isBoolean) },
	],
	change: [
		{ ...UI, item: isString, value: isChangeValue, text: absent },
		{ ...UI, value: isPicture, item: absent, text: absent },
		{ ...UI, value: isString, item: absent, text: absent },
		{ ...UI, text: isString },
	],
	comment: [
		{ ...UI, quote: isString, at: isNumber, note: isString, comment: absent },
		{ ...UI, comment: isString, note: isString },
	],
	uncomment: [{ ...UI, comment: isString }],
	editing: [{ ...UI, on: isBoolean }],
	edit: [{ ...UI, from: isNumber, to: isNumber, text: isString, cursor: isNumber, len: isNumber }],
	undo: [UI],
	send: [{ ...UI, text: isString }],
	hold: [{ ...UI, key: isString, on: isBoolean }],
	focus: [UI],
	error: [{ sf: optional(isId), s: optional(isNumber), op: optional(isNumber), msg: isString }],
	gone: [{ sf: optional(isId), ids: isStrings }],
	"audio-endpoints": [{ endpoints: isAudioEndpoints, active: optional(isId), remote: optional(isBoolean) }],
	"live-levels": [{ call: isId, input: isNumber, output: isNumber }],
	"live-ended": [{ call: isId, error: optional(isString) }],
	"mic-audio": [{ stream: isId, pcm: isString, level: isNumber }],
	"mic-ended": [{ stream: isId, error: isString }],
} satisfies { [K in TspEvent["ev"]]: readonly EventShape<Extract<TspEvent, { ev: K }>>[] };

function matches(value: Json, shape: Shape): boolean {
	for (const field in shape) if (!shape[field]!(value[field])) return false;
	return true;
}

/** Decode an `e` body; null when malformed or an event this build does not know. */
export function decodeTspEvent(body: string): TspEvent | null {
	const value = parseObject(body);
	if (!value || typeof value.ev !== "string" || !Object.hasOwn(EVENT_SHAPES, value.ev)) return null;
	const shapes = EVENT_SHAPES[value.ev as keyof typeof EVENT_SHAPES];
	if (!shapes.some(shape => matches(value, shape))) return null;
	return value as unknown as TspEvent;
}

/** A `hello` reply. */
export type TspHelloReply = Extract<TspReply, { r: "hello" }>;

const REPLY_SHAPES: Readonly<Record<string, Shape>> = {
	hello: { v: isNumber, term: isString, kinds: isStrings, features: optional(isStrings) },
	blobs: { have: isStrings },
	"live-offer": { call: isId, sdp: optional(isString), error: optional(isString) },
	"live-answer": { call: isId, error: optional(isString) },
	"live-mute": { call: isId, error: optional(isString) },
	"live-close": { call: isId },
	"mic-open": { stream: isId, rate: optional(isNumber), error: optional(isString) },
	"mic-close": { stream: isId },
};

/** Decode an `r` body; null when malformed or unknown. */
export function decodeTspReply(body: string): TspReply | null {
	const value = parseObject(body);
	if (!value || typeof value.r !== "string") return null;
	const shape = REPLY_SHAPES[value.r];
	return shape && matches(value, shape) ? (value as unknown as TspReply) : null;
}

/** What the program advertises in its `hello` query. */
export interface TspHelloOptions {
	/** Program name. Default `omp`. */
	readonly app?: string;
	readonly ver?: string;
	/** Program features. Default {@link DEFAULT_HELLO_FEATURES}. */
	readonly features?: readonly string[];
}

/** Features a program advertises unless it names its own. */
export const DEFAULT_HELLO_FEATURES: readonly string[] = ["edit", "undo", "send"];

/** The `hello` query as an APC string (the driver may send it with its startup probes). */
export function encodeHelloQuery(options: TspHelloOptions = {}): string {
	const query: TspQuery = {
		q: "hello",
		v: [TSP_VERSION],
		app: options.app ?? "omp",
		features: options.features ?? DEFAULT_HELLO_FEATURES,
		...(options.ver === undefined ? {} : { ver: options.ver }),
	};
	return encodeTspJson("q", query);
}
