/**
 * Wire format of the `omp-tunnel.v1` WebSocket inference tunnel.
 *
 * The tunnel carries the request body a provider would have POSTed, encoded
 * against the previous body sent on the same socket: `keep` leading bytes are
 * reused from that anchor and the rest travels as one zstd frame whose raw
 * dictionary is the anchor's remaining bytes plus the tail of the response the
 * server sent for it. The server rebuilds the exact body and answers with the
 * route's own response bytes as a zstd stream.
 *
 * One binary WebSocket message is one frame:
 * `type:u8 | lane:uvarint | seq:uvarint | body`. Control bodies are JSON
 * objects (unknown keys ignored); payloads are raw bytes.
 */
import * as zlib from "node:zlib";
import { STENCIL_SPEED_HEADER } from "@oh-my-pi/pi-wire";

/** WebSocket subprotocol both ends must agree on. */
export const TUNNEL_SUBPROTOCOL = "omp-tunnel.v1";
/** Largest binary message either end sends unless `HELLO` says otherwise. */
export const TUNNEL_DEFAULT_MAX_FRAME = 262_144;
/**
 * Request headers a `REQ` may carry. A client sends no others and a server
 * ignores any other name, so a turn cannot restate who the caller is.
 */
export const TUNNEL_TURN_HEADERS = [
	"content-type",
	"accept",
	"anthropic-version",
	"anthropic-beta",
	"x-session-id",
	"idempotency-key",
	STENCIL_SPEED_HEADER,
];
/** Bytes of a turn's response kept as dictionary for the next request. */
export const TUNNEL_RESPONSE_DICTIONARY_BYTES = 262_144;
/** Compressed payload (`plen`) allowed beyond `HELLO.max_body`; a larger one closes the socket with 4009. */
export const TUNNEL_PAYLOAD_SLACK = 1_048_576;
/**
 * Oldest Bun whose `node:zlib` zstd takes a raw dictionary and the hash-table
 * parameters the delta needs. Older runtimes send every request over HTTP.
 */
export const TUNNEL_MIN_BUN_VERSION = "1.4.5";

/** Close codes of the tunnel; 1009 from a WebSocket library means the same as {@link TunnelCloseCode.TooLarge}. */
export const enum TunnelCloseCode {
	GoingAway = 4000,
	Unauthenticated = 4001,
	Forbidden = 4003,
	Idle = 4008,
	TooLarge = 4009,
	Protocol = 4010,
	TooManySockets = 4029,
	Lifetime = 4060,
}

const enum FrameType {
	Req = 0x01,
	ReqMore = 0x02,
	Cancel = 0x03,
	Hello = 0x10,
	ResHead = 0x11,
	ResData = 0x12,
	ResEnd = 0x13,
	ResErr = 0x14,
	GoAway = 0x20,
	AnchorDrop = 0x21,
}

/** Header of a `REQ` frame. */
export interface TunnelRequestHeader {
	/** Request path with optional query. */
	path: string;
	/** Per-turn request headers, lower-case names. */
	h: Record<string, string>;
	/** Seq of the anchor the delta refers to; 0 for none. */
	base: number;
	/** Leading bytes reused from the anchor body. */
	keep: number;
	/** Byte length of the full body. */
	len: number;
	/** XXH64 (seed 0) of the full body, 16 lower-case hex digits. */
	sum: string;
	/** Payload bytes over the `REQ` chunk and every `REQ_MORE` chunk. */
	plen: number;
}

/** Limits and capabilities a server announces as its first frame. */
export interface TunnelHello {
	v: number;
	max_body: number;
	max_frame: number;
	idle_ms: number;
	lifetime_ms: number;
	anchors: boolean;
	lanes: number;
}

export type TunnelFrame =
	| { type: "req"; lane: number; seq: number; header: TunnelRequestHeader; chunk: Uint8Array }
	| { type: "req_more"; lane: number; seq: number; chunk: Uint8Array }
	| { type: "cancel"; lane: number; seq: number }
	| { type: "hello"; lane: number; seq: number; hello: TunnelHello }
	| { type: "res_head"; lane: number; seq: number; status: number; h: Record<string, string> }
	| { type: "res_data"; lane: number; seq: number; chunk: Uint8Array }
	| { type: "res_end"; lane: number; seq: number; complete: boolean; bytes: number }
	| { type: "res_err"; lane: number; seq: number; code: string; started: boolean; message?: string }
	| { type: "goaway"; lane: number; seq: number; reason: string }
	| { type: "anchor_drop"; lane: number; seq: number };

/** A message that is not a valid tunnel frame; the receiver closes with {@link TunnelCloseCode.Protocol}. */
export class TunnelProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TunnelProtocolError";
	}
}

/** Why a request body could not be rebuilt from its `REQ`. */
export class TunnelDeltaError extends Error {
	constructor(
		readonly code: "base_unknown" | "bad_delta",
		message: string,
	) {
		super(message);
		this.name = "TunnelDeltaError";
	}
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const NO_BYTES = new Uint8Array(0);
/** Largest value a uvarint may carry: JSON numbers on both ends stay exact below it. */
const UVARINT_MAX = Number.MAX_SAFE_INTEGER;

function uvarintLength(value: number): number {
	let length = 1;
	for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) length++;
	return length;
}

function writeUvarint(out: Uint8Array, offset: number, value: number): number {
	let rest = value;
	while (rest >= 128) {
		out[offset++] = (rest % 128) | 0x80;
		rest = Math.floor(rest / 128);
	}
	out[offset++] = rest;
	return offset;
}

function readUvarint(data: Uint8Array, offset: number): { value: number; next: number } {
	let value = 0;
	let scale = 1;
	for (let index = offset; index < data.length && index < offset + 8; index++) {
		const byte = data[index];
		value += (byte & 0x7f) * scale;
		if (byte < 0x80) {
			if (value > UVARINT_MAX) break;
			return { value, next: index + 1 };
		}
		scale *= 128;
	}
	throw new TunnelProtocolError("truncated or oversized uvarint");
}

function isUint(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseObject(bytes: Uint8Array, what: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(TEXT_DECODER.decode(bytes));
	} catch {
		throw new TunnelProtocolError(`${what} is not valid JSON`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new TunnelProtocolError(`${what} is not a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

function parseHeaderMap(value: unknown, what: string): Record<string, string> {
	if (value === undefined) return {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TunnelProtocolError(`${what} is not an object`);
	}
	const source = value as Record<string, unknown>;
	const headers: Record<string, string> = {};
	for (const name in source) {
		const entry = source[name];
		if (typeof entry !== "string") throw new TunnelProtocolError(`${what}.${name} is not a string`);
		headers[name.toLowerCase()] = entry;
	}
	return headers;
}

function parseRequestHeader(bytes: Uint8Array): TunnelRequestHeader {
	const raw = parseObject(bytes, "REQ header");
	const { path, base, keep, len, sum, plen } = raw;
	if (typeof path !== "string" || !path.startsWith("/")) throw new TunnelProtocolError("REQ header.path is invalid");
	if (!isUint(base) || !isUint(keep) || !isUint(len) || !isUint(plen)) {
		throw new TunnelProtocolError("REQ header base/keep/len/plen must be unsigned integers");
	}
	if (typeof sum !== "string" || !/^[0-9a-f]{16}$/.test(sum))
		throw new TunnelProtocolError("REQ header.sum is invalid");
	return { path, h: parseHeaderMap(raw.h, "REQ header.h"), base, keep, len, sum, plen };
}

function parseHello(bytes: Uint8Array): TunnelHello {
	const raw = parseObject(bytes, "HELLO");
	const { v, max_body, max_frame, idle_ms, lifetime_ms, anchors, lanes } = raw;
	if (!isUint(v) || !isUint(max_body) || !isUint(max_frame) || !isUint(idle_ms) || !isUint(lifetime_ms)) {
		throw new TunnelProtocolError("HELLO limits must be unsigned integers");
	}
	if (typeof anchors !== "boolean") throw new TunnelProtocolError("HELLO.anchors must be a boolean");
	return { v, max_body, max_frame, idle_ms, lifetime_ms, anchors, lanes: isUint(lanes) ? lanes : 1 };
}

function jsonBody(value: unknown): Uint8Array {
	return TEXT_ENCODER.encode(JSON.stringify(value));
}

/** The binary message for `frame`. */
export function encodeTunnelFrame(frame: TunnelFrame): Uint8Array {
	let type: FrameType;
	let head: Uint8Array = NO_BYTES;
	let body: Uint8Array = NO_BYTES;
	switch (frame.type) {
		case "req": {
			type = FrameType.Req;
			const header = jsonBody(frame.header);
			head = new Uint8Array(uvarintLength(header.length) + header.length);
			head.set(header, writeUvarint(head, 0, header.length));
			body = frame.chunk;
			break;
		}
		case "req_more":
			type = FrameType.ReqMore;
			body = frame.chunk;
			break;
		case "cancel":
			type = FrameType.Cancel;
			break;
		case "hello":
			type = FrameType.Hello;
			body = jsonBody(frame.hello);
			break;
		case "res_head":
			type = FrameType.ResHead;
			body = jsonBody({ status: frame.status, h: frame.h });
			break;
		case "res_data":
			type = FrameType.ResData;
			body = frame.chunk;
			break;
		case "res_end":
			type = FrameType.ResEnd;
			body = jsonBody({ complete: frame.complete, bytes: frame.bytes });
			break;
		case "res_err":
			type = FrameType.ResErr;
			body = jsonBody({ code: frame.code, started: frame.started, message: frame.message });
			break;
		case "goaway":
			type = FrameType.GoAway;
			body = jsonBody({ reason: frame.reason });
			break;
		case "anchor_drop":
			type = FrameType.AnchorDrop;
			break;
	}
	const prefix = 1 + uvarintLength(frame.lane) + uvarintLength(frame.seq);
	const out = new Uint8Array(prefix + head.length + body.length);
	out[0] = type;
	writeUvarint(out, writeUvarint(out, 1, frame.lane), frame.seq);
	out.set(head, prefix);
	out.set(body, prefix + head.length);
	return out;
}

/**
 * Bytes of envelope a `REQ` (with `header`) or `REQ_MORE` frame adds around its
 * chunk, so a sender can size chunks to the peer's `max_frame`.
 */
export function tunnelRequestOverhead(seq: number, header?: TunnelRequestHeader): number {
	const prefix = 1 + uvarintLength(0) + uvarintLength(seq);
	if (!header) return prefix;
	const headerLength = jsonBody(header).length;
	return prefix + uvarintLength(headerLength) + headerLength;
}

/**
 * Parses one binary message. Chunks alias `data`.
 *
 * @throws TunnelProtocolError for a message that is not a v1 frame on lane 0.
 */
export function decodeTunnelFrame(data: Uint8Array): TunnelFrame {
	if (data.length === 0) throw new TunnelProtocolError("empty frame");
	const laneField = readUvarint(data, 1);
	const seqField = readUvarint(data, laneField.next);
	const lane = laneField.value;
	const seq = seqField.value;
	if (lane !== 0) throw new TunnelProtocolError(`lane ${lane} is not supported`);
	const body = data.subarray(seqField.next);
	switch (data[0]) {
		case FrameType.Req: {
			const length = readUvarint(body, 0);
			const end = length.next + length.value;
			if (end > body.length) throw new TunnelProtocolError("REQ header exceeds the frame");
			const header = parseRequestHeader(body.subarray(length.next, end));
			return { type: "req", lane, seq, header, chunk: body.subarray(end) };
		}
		case FrameType.ReqMore:
			return { type: "req_more", lane, seq, chunk: body };
		case FrameType.Cancel:
			return { type: "cancel", lane, seq };
		case FrameType.Hello:
			return { type: "hello", lane, seq, hello: parseHello(body) };
		case FrameType.ResHead: {
			const raw = parseObject(body, "RES_HEAD");
			if (!isUint(raw.status)) throw new TunnelProtocolError("RES_HEAD.status is invalid");
			return { type: "res_head", lane, seq, status: raw.status, h: parseHeaderMap(raw.h, "RES_HEAD.h") };
		}
		case FrameType.ResData:
			return { type: "res_data", lane, seq, chunk: body };
		case FrameType.ResEnd: {
			const raw = parseObject(body, "RES_END");
			if (typeof raw.complete !== "boolean" || !isUint(raw.bytes)) {
				throw new TunnelProtocolError("RES_END is invalid");
			}
			return { type: "res_end", lane, seq, complete: raw.complete, bytes: raw.bytes };
		}
		case FrameType.ResErr: {
			const raw = parseObject(body, "RES_ERR");
			if (typeof raw.code !== "string") throw new TunnelProtocolError("RES_ERR.code is invalid");
			return {
				type: "res_err",
				lane,
				seq,
				code: raw.code,
				// Only an explicit `started:false` proves nothing was dispatched.
				started: raw.started !== false,
				message: typeof raw.message === "string" ? raw.message : undefined,
			};
		}
		case FrameType.GoAway: {
			const raw = parseObject(body, "GOAWAY");
			return { type: "goaway", lane, seq, reason: typeof raw.reason === "string" ? raw.reason : "" };
		}
		case FrameType.AnchorDrop:
			return { type: "anchor_drop", lane, seq };
		default:
			throw new TunnelProtocolError(`unknown frame type 0x${data[0].toString(16)}`);
	}
}

/** The body one side last agreed on, and what the server answered to it. */
export interface TunnelAnchor {
	seq: number;
	body: Uint8Array;
	/** Last {@link TUNNEL_RESPONSE_DICTIONARY_BYTES} of the complete response; empty otherwise. */
	resp: Uint8Array;
}

/** `sum` of a request body. */
export function tunnelBodySum(body: Uint8Array): string {
	return Bun.hash.xxHash64(body).toString(16).padStart(16, "0");
}

const PREFIX_BLOCK = 65_536;

/** Length of the longest common prefix of `a` and `b`. */
export function commonPrefixLength(a: Uint8Array, b: Uint8Array): number {
	const limit = Math.min(a.length, b.length);
	const left = Buffer.from(a.buffer, a.byteOffset, a.byteLength);
	const right = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
	let offset = 0;
	while (offset < limit) {
		const end = Math.min(offset + PREFIX_BLOCK, limit);
		if (left.compare(right, offset, end, offset, end) !== 0) break;
		offset = end;
	}
	while (offset < limit && left[offset] === right[offset]) offset++;
	return offset;
}

function anchorDictionary(anchor: TunnelAnchor, keep: number): Uint8Array {
	const rest = anchor.body.subarray(keep);
	if (anchor.resp.length === 0) return rest;
	if (rest.length === 0) return anchor.resp;
	const dictionary = new Uint8Array(rest.length + anchor.resp.length);
	dictionary.set(rest, 0);
	dictionary.set(anchor.resp, rest.length);
	return dictionary;
}

/** Window the payload frame may declare; the decoder accepts no more. */
const PAYLOAD_WINDOW_LOG = 26;
const MIN_HASH_LOG = 17;
const MAX_HASH_LOG = 23;

function prepareEncodeDelta(body: Uint8Array, anchor: TunnelAnchor | undefined) {
	const keep = anchor ? commonPrefixLength(anchor.body, body) : 0;
	const dictionary = anchor ? anchorDictionary(anchor, keep) : NO_BYTES;
	const params: Record<number, number> = {
		[zlib.constants.ZSTD_c_compressionLevel]: 3,
		[zlib.constants.ZSTD_c_checksumFlag]: 1,
		[zlib.constants.ZSTD_c_windowLog]: PAYLOAD_WINDOW_LOG,
	};
	if (dictionary.length > 0) {
		const tableLog = Math.min(MAX_HASH_LOG, Math.max(MIN_HASH_LOG, Math.ceil(Math.log2(dictionary.length))));
		params[zlib.constants.ZSTD_c_hashLog] = tableLog;
		params[zlib.constants.ZSTD_c_chainLog] = tableLog;
	}
	const options: zlib.ZstdOptions = {
		params,
		...(dictionary.length > 0 ? { dictionary } : {}),
	};
	return { base: anchor?.seq ?? 0, keep, input: body.subarray(keep), options };
}

/**
 * Encodes `body` against `anchor` (or in full without one).
 *
 * The hash tables grow with the dictionary: at zstd's level-3 defaults a
 * multi-megabyte dictionary is indexed so sparsely that an image already in
 * the anchor is sent again.
 */
export function encodeTunnelDelta(
	body: Uint8Array,
	anchor: TunnelAnchor | undefined,
): { base: number; keep: number; payload: Uint8Array } {
	const { base, keep, input, options } = prepareEncodeDelta(body, anchor);
	const payload = zlib.zstdCompressSync(input, options);
	return { base, keep, payload };
}

/** Async counterpart to {@link encodeTunnelDelta}; runs zstd compression off the JS event loop. */
export async function encodeTunnelDeltaAsync(
	body: Uint8Array,
	anchor: TunnelAnchor | undefined,
): Promise<{ base: number; keep: number; payload: Uint8Array }> {
	const { base, keep, input, options } = prepareEncodeDelta(body, anchor);
	const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
	zlib.zstdCompress(input, options, (error, result) => {
		if (error) reject(error);
		else resolve(result);
	});
	const payload = await promise;
	return { base, keep, payload };
}

function prepareDecodeDelta(header: TunnelRequestHeader, anchor: TunnelAnchor | undefined) {
	let prefix: Uint8Array = NO_BYTES;
	let dictionary: Uint8Array = NO_BYTES;
	if (header.base === 0) {
		if (header.keep !== 0) throw new TunnelDeltaError("bad_delta", "keep without a base");
	} else {
		if (!anchor || anchor.seq !== header.base) throw new TunnelDeltaError("base_unknown", "anchor is not held");
		if (header.keep > anchor.body.length) throw new TunnelDeltaError("bad_delta", "keep exceeds the anchor");
		prefix = anchor.body.subarray(0, header.keep);
		dictionary = anchorDictionary(anchor, header.keep);
	}
	if (header.keep > header.len) throw new TunnelDeltaError("bad_delta", "keep exceeds len");
	const restLength = header.len - header.keep;
	const options: zlib.ZstdOptions = {
		params: { [zlib.constants.ZSTD_d_windowLogMax]: PAYLOAD_WINDOW_LOG },
		// One byte of slack tells an oversized frame from one that fits exactly.
		maxOutputLength: restLength + 1,
		...(dictionary.length > 0 ? { dictionary } : {}),
	};
	return { prefix, restLength, options };
}

function finishDecodeDelta(
	header: TunnelRequestHeader,
	prefix: Uint8Array,
	restLength: number,
	rest: Buffer,
): Uint8Array {
	if (rest.length !== restLength) throw new TunnelDeltaError("bad_delta", "decoded size differs from len");
	let body: Uint8Array = rest;
	if (prefix.length > 0) {
		body = new Uint8Array(header.len);
		body.set(prefix, 0);
		body.set(rest, prefix.length);
	}
	if (tunnelBodySum(body) !== header.sum) throw new TunnelDeltaError("bad_delta", "sum mismatch");
	return body;
}

/**
 * Rebuilds the body a `REQ` describes and checks it against `len` and `sum`.
 *
 * @throws TunnelDeltaError `base_unknown` when `anchor` is not the one the
 * header names, `bad_delta` for every other mismatch.
 */
export function decodeTunnelDelta(
	header: TunnelRequestHeader,
	payload: Uint8Array,
	anchor: TunnelAnchor | undefined,
): Uint8Array {
	const { prefix, restLength, options } = prepareDecodeDelta(header, anchor);
	let rest: Buffer;
	try {
		rest = zlib.zstdDecompressSync(payload, options);
	} catch {
		throw new TunnelDeltaError("bad_delta", "payload does not decode");
	}
	return finishDecodeDelta(header, prefix, restLength, rest);
}

/** Async counterpart to {@link decodeTunnelDelta}; runs zstd decompression off the JS event loop. */
export async function decodeTunnelDeltaAsync(
	header: TunnelRequestHeader,
	payload: Uint8Array,
	anchor: TunnelAnchor | undefined,
): Promise<Uint8Array> {
	const { prefix, restLength, options } = prepareDecodeDelta(header, anchor);
	let rest: Buffer;
	try {
		const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
		zlib.zstdDecompress(payload, options, (error, result) => {
			if (error) reject(error);
			else resolve(result);
		});
		rest = await promise;
	} catch {
		throw new TunnelDeltaError("bad_delta", "payload does not decode");
	}
	return finishDecodeDelta(header, prefix, restLength, rest);
}

/** The last bytes of a complete response that the next request may reference. */
export function tunnelResponseTail(response: Uint8Array): Uint8Array {
	return response.length <= TUNNEL_RESPONSE_DICTIONARY_BYTES
		? response
		: response.subarray(response.length - TUNNEL_RESPONSE_DICTIONARY_BYTES);
}

/**
 * Splits an encoded request into the `REQ` and `REQ_MORE` frames that carry it,
 * none larger than `maxFrame`.
 */
export function tunnelRequestFrames(
	seq: number,
	header: Omit<TunnelRequestHeader, "plen">,
	payload: Uint8Array,
	maxFrame: number,
): TunnelFrame[] {
	const full: TunnelRequestHeader = { ...header, plen: payload.length };
	const firstRoom = maxFrame - tunnelRequestOverhead(seq, full);
	const moreRoom = maxFrame - tunnelRequestOverhead(seq);
	if (firstRoom < 0 || moreRoom <= 0) throw new TunnelProtocolError(`max_frame ${maxFrame} cannot hold a request`);
	const first = payload.subarray(0, firstRoom);
	const frames: TunnelFrame[] = [{ type: "req", lane: 0, seq, header: full, chunk: first }];
	for (let offset = first.length; offset < payload.length; offset += moreRoom) {
		frames.push({ type: "req_more", lane: 0, seq, chunk: payload.subarray(offset, offset + moreRoom) });
	}
	return frames;
}

let dictionarySupport: boolean | undefined;

/**
 * Whether this runtime can encode and decode tunnel payloads: a Bun at least
 * {@link TUNNEL_MIN_BUN_VERSION} whose zstd honours a raw dictionary.
 */
export function tunnelZstdSupported(): boolean {
	if (dictionarySupport !== undefined) return dictionarySupport;
	dictionarySupport = false;
	if (Bun.semver.order(Bun.version, TUNNEL_MIN_BUN_VERSION) < 0) return false;
	try {
		const anchor: TunnelAnchor = {
			seq: 1,
			body: TEXT_ENCODER.encode("tunnel dictionary probe: the quick brown fox jumps over the lazy dog"),
			resp: NO_BYTES,
		};
		const body = TEXT_ENCODER.encode("tunnel dictionary probe: the lazy dog jumps over the quick brown fox");
		const { base, keep, payload } = encodeTunnelDelta(body, anchor);
		const header = { path: "/", h: {}, base, keep, len: body.length, sum: tunnelBodySum(body), plen: payload.length };
		decodeTunnelDelta(header, payload, anchor);
		// Without the dictionary the frame must not decode, or the runtime ignored it.
		try {
			zlib.zstdDecompressSync(payload);
		} catch {
			dictionarySupport = true;
		}
	} catch {
		dictionarySupport = false;
	}
	return dictionarySupport;
}
