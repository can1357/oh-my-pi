import { describe, expect, it } from "bun:test";
import {
	ConcatSink,
	parseJsonlLenient,
	parseJsonlLenientAsync,
	readJsonl,
	readLines,
	readSseEvents,
	readSseJson,
	readSseJsonOrText,
	type ServerSentEvent,
} from "@oh-my-pi/pi-utils/stream";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (chunk: string | Uint8Array) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk);

/** A byte stream of `chunks`; it stays open (a pending read blocks) unless `close` is true. */
function streamOf(chunks: readonly (string | Uint8Array)[], close = true, onCancel?: (reason: unknown) => void) {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(bytes(chunk));
			if (close) controller.close();
		},
		cancel: onCancel,
	});
}

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
	const output: T[] = [];
	for await (const item of iter) output.push(item);
	return output;
}

const lines = async (chunks: string[]) =>
	(await collect(readLines(streamOf(chunks)))).map(line => decoder.decode(line));
const sseEvents = (chunks: readonly (string | Uint8Array)[], captureRaw = false) =>
	collect(readSseEvents(streamOf(chunks), undefined, captureRaw ? { captureRaw } : undefined));

describe("readLines", () => {
	// Retained split lines stay stable after the stream drains, with or without an unterminated tail.
	it.each([
		[
			["alpha\nbe", "ta\ngam", "ma"],
			["alpha", "beta", "gamma"],
		],
		[
			["hel", "lo\nwor", "ld\n"],
			["hello", "world"],
		],
		[
			["hel", "lo\nwor", "ld"],
			["hello", "world"],
		],
	])("splits %j into lines", async (chunks, expected) => {
		expect(await lines(chunks)).toEqual(expected);
	});

	it("cancels the source with the abort reason and stops yielding when aborted mid-stream", async () => {
		const cancelled: unknown[] = [];
		const controller = new AbortController();
		const iter = readLines(
			streamOf(["alpha\n"], false, reason => cancelled.push(reason)),
			controller.signal,
		)[Symbol.asyncIterator]();
		const first = await iter.next();
		expect(decoder.decode(first.value as Uint8Array)).toBe("alpha");
		controller.abort("timeout");
		expect((await iter.next()).done).toBe(true);
		expect(cancelled).toEqual(["timeout"]);
	});

	it("cancels the still-open source when the consumer breaks early", async () => {
		let cancelled = false;
		const seen: string[] = [];
		for await (const line of readLines(streamOf(["alpha\n", "beta\n"], false, () => (cancelled = true)))) {
			seen.push(decoder.decode(line));
			break;
		}
		expect(seen).toEqual(["alpha"]);
		expect(cancelled).toBe(true);
	});

	it("enforces maxLineBytes on terminated and unterminated lines", async () => {
		const withinLimit = await collect(readLines(streamOf(["ab", "cde\n12345"]), undefined, { maxLineBytes: 5 }));
		expect(withinLimit.map(line => decoder.decode(line))).toEqual(["abcde", "12345"]);

		await expect(
			collect(readLines(streamOf(["ok\n", "too-lo", "ng\n"]), undefined, { maxLineBytes: 5 })),
		).rejects.toThrow("Line exceeded maximum length of 5 bytes");

		await expect(collect(readLines(streamOf(["abc", "def"]), undefined, { maxLineBytes: 5 }))).rejects.toThrow(
			"Line exceeded maximum length of 5 bytes",
		);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])("rejects invalid maxLineBytes %p", async maxLineBytes => {
		await expect(collect(readLines(streamOf(["ab\n"]), undefined, { maxLineBytes }))).rejects.toThrow(
			"maxLineBytes must be a non-negative integer",
		);
	});

	it("validates maxLineBytes before pulling any chunk", async () => {
		let pullCount = 0;
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pullCount++;
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		await expect(collect(readLines(stream, undefined, { maxLineBytes: Number.NaN }))).rejects.toBeInstanceOf(
			RangeError,
		);
		expect(pullCount).toBe(0);
	});

	it("treats maxLineBytes 0 as valid: empty lines pass, non-empty lines are rejected", async () => {
		const empty = await collect(readLines(streamOf(["\n\n"]), undefined, { maxLineBytes: 0 }));
		expect(empty.map(line => line.length)).toEqual([0, 0]);
		await expect(collect(readLines(streamOf(["a\n"]), undefined, { maxLineBytes: 0 }))).rejects.toThrow(
			"Line exceeded maximum length of 0 bytes",
		);
	});
});

it.each([
	[
		['{"a":1}\n{"b":', '2}\n{"c":3}\n'],
		[{ a: 1 }, { b: 2 }, { c: 3 }],
	],
	[['{"z":9}'], [{ z: 9 }]],
])("readJsonl parses %j across chunks and without a trailing newline", async (chunks, expected) => {
	expect(await collect(readJsonl(streamOf(chunks)))).toEqual(expected);
});

describe("ConcatSink", () => {
	const text = (sink: ConcatSink) => decoder.decode(sink.flush());
	const LARGE = 4 * 1024 * 1024;

	it("accumulates appends in order, keeps the remainder after consume, and ignores non-positive counts", () => {
		const sink = new ConcatSink();
		sink.append(bytes("abc"));
		sink.append(bytes("de"));
		expect(sink.isEmpty).toBe(false);
		expect(text(sink)).toBe("abcde");
		sink.consume(2);
		sink.consume(0);
		sink.consume(-5);
		expect(text(sink)).toBe("cde");
		sink.append(bytes("fg"));
		expect(text(sink)).toBe("cdefg");
	});

	it("empties when consuming at or past the buffered length", () => {
		const sink = new ConcatSink();
		sink.append(bytes("abc"));
		sink.consume(3);
		expect(sink.isEmpty).toBe(true);
		expect(sink.flush()).toBeUndefined();
		sink.append(bytes("xy"));
		sink.consume(99);
		expect(sink.isEmpty).toBe(true);
	});

	it("preserves multibyte sequences split across appends", () => {
		const sink = new ConcatSink();
		for (const byte of bytes("é🚀")) sink.append(Uint8Array.of(byte));
		expect(text(sink)).toBe("é🚀");
	});

	it("releases an oversized buffer once consumed, on clear, and on reset", () => {
		const sink = new ConcatSink();
		sink.append(new Uint8Array(LARGE).fill(0x61));
		sink.consume(LARGE - 8);
		const rest = sink.flush();
		expect(rest?.length).toBe(8);
		expect(rest!.buffer.byteLength).toBeLessThan(LARGE);
		sink.append(new Uint8Array(LARGE));
		sink.clear();
		sink.append(new Uint8Array(16));
		expect(sink.flush()!.buffer.byteLength).toBeLessThan(LARGE);
		sink.append(new Uint8Array(LARGE));
		sink.reset(new Uint8Array(16));
		expect(sink.flush()!.buffer.byteLength).toBeLessThan(LARGE);
	});

	it("rejects lines exceeding maxLineBytes in appendAndFlushLines and clears the sink", () => {
		const sink = new ConcatSink();
		expect(Array.from(sink.appendAndFlushLines(bytes("abcde\nf"), 5)).map(line => decoder.decode(line))).toEqual([
			"abcde",
		]);
		expect(() => Array.from(sink.appendAndFlushLines(bytes("ghijk\n"), 5))).toThrow(
			"Line exceeded maximum length of 5 bytes",
		);
		expect(sink.isEmpty).toBe(true);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
		"rejects invalid maxLineBytes %p in appendAndFlushLines before buffering",
		maxLineBytes => {
			const sink = new ConcatSink();
			expect(() => Array.from(sink.appendAndFlushLines(bytes("abc"), maxLineBytes))).toThrow(RangeError);
			expect(sink.isEmpty).toBe(true);
		},
	);

	it("treats maxLineBytes 0 as valid in appendAndFlushLines", () => {
		const sink = new ConcatSink();
		expect(Array.from(sink.appendAndFlushLines(bytes("\n"), 0)).map(line => line.length)).toEqual([0]);
		expect(() => Array.from(sink.appendAndFlushLines(bytes("a\n"), 0))).toThrow(
			"Line exceeded maximum length of 0 bytes",
		);
	});
});

describe("parseJsonlLenient", () => {
	it.each([
		['{"a":1}\n{bad json}\n{"a":3}\n', [{ a: 1 }, { a: 3 }]],
		["", []],
		['{"x":42}', [{ x: 42 }]],
	])("parses %j", (input, expected) => {
		expect(parseJsonlLenient(input)).toEqual(expected);
	});

	it("retains multiline values across parse windows and reports an incomplete final value", async () => {
		const part = "🌱".repeat(36_000);
		const input = `{bad}\n{\n"a":"${part}",\n"b":"${part}"\n}\n\u00a0\n{"ok":1}\n{"tail":`;
		let malformed = 0;
		const entries = await parseJsonlLenientAsync(input, { onMalformedRecord: () => malformed++ });
		expect(entries).toEqual([{ a: part, b: part }, { ok: 1 }]);
		expect(malformed).toBe(2);
	});

	it("retains a large batch of records following a malformed line", () => {
		const count = 200_000;
		const records = parseJsonlLenient<number>(`1\n{bad}\n${"2\n".repeat(count)}3\n`);
		expect(records.length).toBe(count + 2);
		expect(records[0]).toBe(1);
		expect(records.at(-1)).toBe(3);
	});

	it("notifies onMalformedRecord once per malformed line and ignores ASCII or Unicode whitespace-only lines", () => {
		let malformed = 0;
		const onMalformedRecord = () => {
			malformed++;
		};
		const input = '{"a":1}\n\n\u00a0\n  {bad 1}\n{"a":2}\n{bad 2}\n\u00a0';
		expect(parseJsonlLenient(input, { onMalformedRecord })).toEqual([{ a: 1 }, { a: 2 }]);
		expect(parseJsonlLenient("\u00a0", { onMalformedRecord })).toEqual([]);
		expect(malformed).toBe(2);
	});
});

describe("readSseJson", () => {
	it("parses data lines, skips empty data, and stops at [DONE]", async () => {
		const chunks = [
			'data: {"a":1}\n\n',
			"event: ping\ndata: \n\n",
			'data: {"b":2}\r\n\r\n',
			"data: [DONE]\n\n",
			'data: {"c":3}\n\n',
		];
		expect(await collect(readSseJson(streamOf(chunks)))).toEqual([{ a: 1 }, { b: 2 }]);
		expect(await collect(readSseJsonOrText(streamOf(chunks)))).toEqual([{ a: 1 }, { b: 2 }]);
	});

	it("reports raw events to diagnostic observers without changing parsed output", async () => {
		const observed: ServerSentEvent[] = [];
		const stream = streamOf(['event: message\ndata: {"a":1}\n\n', "event: done\ndata: [DONE]\n\n"]);
		expect(await collect(readSseJson(stream, undefined, event => observed.push(event)))).toEqual([{ a: 1 }]);
		expect(observed.map(event => event.event)).toEqual(["message", "done"]);
		expect(observed[0].raw).toEqual(["event: message", 'data: {"a":1}']);
	});

	it("reports keep-alive comments to the observer as comment frames, never as events", async () => {
		const observed: ServerSentEvent[] = [];
		const stream = streamOf([": keep-alive\n\n", 'data: {"a":1}\n\n', ":\n\n"]);
		expect(await collect(readSseJson(stream, undefined, event => observed.push(event)))).toEqual([{ a: 1 }]);
		expect(observed.map(event => event.comment)).toEqual(["keep-alive", undefined, ""]);
		expect(observed[0]).toMatchObject({ event: null, data: "", raw: [": keep-alive"] });
	});

	it("flushes a trailing event without the closing blank line", async () => {
		expect(await collect(readSseJson(streamOf(['data: {"c":3}'])))).toEqual([{ c: 3 }]);
	});

	// Lenient recovery: an object/array-shaped final event that JSON.parse rejects (truncated, cut inside a literal,
	// or lightly malformed) ends iteration after the last valid event instead of throwing; both readers agree.
	it.each([
		'data: {"b":2',
		'data: {"id":"x", "na',
		'data: {"id":"x", "name"',
		'data: {"id":"x", "name":',
		'data: {"id":"x", "name": "y',
		'data: {"id":"x",',
		"data: [1,2,",
		'data: {"s":"n',
		'data: {"n',
		'data: {"s":"abc\\',
		'data: {"s":"\\u12',
		'data: {"finish_reason":nul',
		'data: {"ok":tru',
		"data: [fal",
		'data: {"b":2,}',
		"data: [{]",
		'data: {"b" 2}',
		"data: {unterminated}",
		'data: {"b": true garbage',
		'data: {"b":1 "c":2',
		'data: {"b": ]',
		'data: {"b": @',
	])("ends cleanly on the container-shaped final chunk %j", async tail => {
		expect(await collect(readSseJson(streamOf(['data: {"a":1}\n\n', tail])))).toEqual([{ a: 1 }]);
		expect(await collect(readSseJsonOrText(streamOf(['data: {"a":1}\n\n', tail])))).toEqual([{ a: 1 }]);
	});

	// A malformed middle frame, or a final event that is not container-shaped (provider error text, bare scalars),
	// is no truncated tail: the strict reader throws, and the text reader surfaces it as text.
	it.each([
		[
			['data: {"a":1\n\n', 'data: {"b":2}\n\n'],
			['{"a":1', { b: 2 }],
		],
		[
			['data: {"a":1}\n\n', "data: Internal Server Error"],
			[{ a: 1 }, "Internal Server Error"],
		],
		[
			['data: {"a":1}\n\n', 'data: "an unterminated string'],
			[{ a: 1 }, '"an unterminated string'],
		],
		[
			['data: {"a":1}\n\n', "data: 42 then junk"],
			[{ a: 1 }, "42 then junk"],
		],
	])("throws SyntaxError on %j where readSseJsonOrText yields text", async (chunks, asText) => {
		await expect(collect(readSseJson(streamOf(chunks)))).rejects.toThrow(SyntaxError);
		expect(await collect(readSseJsonOrText(streamOf(chunks)))).toEqual(asText);
	});
});

describe("readSseJsonOrText", () => {
	// A proxy that already committed to the stream may answer with a plain-text throttle line or an nginx page (SSE
	// joins its `data:` lines with \n). A JSON-wrapped text page parses, so it arrives as the decoded string: the
	// lanes are indistinguishable by type, the safe direction for a consumer classifying strings.
	it.each([
		[
			["data: 429 Too Many Requests\n\n", 'data: {"a":1}\n\n'],
			["429 Too Many Requests", { a: 1 }],
		],
		[
			["data: <html>\ndata: <head><title>Service Temporarily Unavailable</title></head>\ndata: </html>\n\n"],
			["<html>\n<head><title>Service Temporarily Unavailable</title></head>\n</html>"],
		],
		[['data: "429 Too Many Requests"\n\n'], ["429 Too Many Requests"]],
	])("yields non-JSON frames from %j as text", async (chunks, expected) => {
		expect(await collect(readSseJsonOrText(streamOf(chunks)))).toEqual(expected);
	});
});

describe("readSseEvents", () => {
	it.each<[string, (string | Uint8Array)[], ServerSentEvent[]]>([
		[
			"dispatches on blank lines, skipping comments but keeping them in raw",
			[': keep-alive\nevent: message_start\ndata: {"id":1}\n\n', "event: message_stop\ndata: {}\n\n"],
			[
				{
					event: "message_start",
					data: '{"id":1}',
					raw: [": keep-alive", "event: message_start", 'data: {"id":1}'],
				},
				{ event: "message_stop", data: "{}", raw: ["event: message_stop", "data: {}"] },
			],
		],
		[
			"joins multiple data: lines with newlines",
			["event: chunk\ndata: line1\ndata: line2\ndata: line3\n\n"],
			[
				{
					event: "chunk",
					data: "line1\nline2\nline3",
					raw: ["event: chunk", "data: line1", "data: line2", "data: line3"],
				},
			],
		],
		[
			"does not carry pure comment keepalives into the next event's raw lines",
			[": keepalive\n\nevent: ping\ndata: ok\n\n"],
			[{ event: "ping", data: "ok", raw: ["event: ping", "data: ok"] }],
		],
		[
			"yields control-only id/retry events for reconnecting transports",
			["id: stream-1\nretry: 25\n\n"],
			[{ event: null, data: "", raw: ["id: stream-1", "retry: 25"], id: "stream-1", retry: 25 }],
		],
		[
			"strips only one optional space after the field colon",
			["event:  spaced\ndata:  body\n\n"],
			[{ event: " spaced", data: " body", raw: ["event:  spaced", "data:  body"] }],
		],
		[
			"handles chunk-split CRLF and UTF-8 sequences together",
			[
				"event: utf\r",
				"\ndata: caf",
				Uint8Array.of(0xc3),
				Uint8Array.of(0xa9, 0x0d),
				"\n\r",
				"\nevent: next\r\ndata: ok\r\n\r\n",
			],
			[
				{ event: "utf", data: "café", raw: ["event: utf", "data: café"] },
				{ event: "next", data: "ok", raw: ["event: next", "data: ok"] },
			],
		],
		[
			"recovers when a chunk boundary splits inside a field name",
			["eve", "nt: split\nda", "ta: payload\n\n"],
			[{ event: "split", data: "payload", raw: ["event: split", "data: payload"] }],
		],
		[
			"flushes a pending event without the trailing blank line",
			["event: trailing\ndata: tail\n"],
			[{ event: "trailing", data: "tail", raw: ["event: trailing", "data: tail"] }],
		],
		[
			"treats a tail without any newline as a complete final line",
			["event: x\ndata: y"],
			[{ event: "x", data: "y", raw: ["event: x", "data: y"] }],
		],
	])("%s", async (_name, chunks, expected) => {
		expect(await sseEvents(chunks, true)).toEqual(expected);
	});

	it("leaves raw empty by default so the token path pays no per-line slices", async () => {
		expect(await sseEvents(["event: ping\ndata: ok\n\n"])).toEqual([{ event: "ping", data: "ok", raw: [] }]);
	});

	it("dispatches multiple CR-only events before EOF", async () => {
		let closeSource = () => {};
		let sourceClosed = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes("event: first\rdata: 1\r\revent: second\rdata: 2\r\r"));
				closeSource = () => {
					sourceClosed = true;
					controller.close();
				};
			},
		});
		const iterator = readSseEvents(stream)[Symbol.asyncIterator]();
		expect((await iterator.next()).value).toMatchObject({ event: "first", data: "1" });
		expect((await iterator.next()).value).toMatchObject({ event: "second", data: "2" });
		expect(sourceClosed).toBe(false);
		closeSource();
		expect((await iterator.next()).done).toBe(true);
	});

	it("survives a one-byte-per-chunk drip feed without quadratic blowup", async () => {
		// The legacy decoder rebuilt the whole string buffer per line and needed >5s here.
		const payload = bytes(Array.from({ length: 2000 }, (_, i) => `event: e${i}\ndata: ${i}\n\n`).join(""));
		const start = performance.now();
		const events = await sseEvents(Array.from(payload, byte => Uint8Array.of(byte)));
		expect(performance.now() - start).toBeLessThan(2000);
		expect(events).toHaveLength(2000);
		expect(events[1999]).toMatchObject({ event: "e1999", data: "1999" });
	});
});
