import { describe, expect, it } from "bun:test";
import {
	decodeTspEvent,
	decodeTspReply,
	encodeHelloQuery,
	encodeTsp,
	encodeTspJson,
	parseTspApc,
	type RawTspMessage,
	sanitizeSurrogateEscapes,
	TspChunkReader,
} from "@oh-my-pi/pi-tui/native/apc";

const encoder = new TextEncoder();

function messages(stream: string): RawTspMessage[] {
	return stream
		.split("\x1b\\")
		.filter(Boolean)
		.map(part => parseTspApc(`${part}\x1b\\`)!);
}

/** Feeds every chunk to a fresh reader: all but the last yield nothing, the last the joined message. */
function join(chunks: RawTspMessage[]) {
	const reader = new TspChunkReader();
	const out = chunks.map(chunk => reader.feed(chunk));
	expect(out.slice(0, -1).every(m => m === null)).toBe(true);
	return out.at(-1);
}

describe("TSP framing", () => {
	it.each([
		{
			body: '{"sf":"s1","s":9,"ops":[["text","log","append","0123456789abcdefghij"]]}',
			limit: 24,
			out: '\x1b_tsp;f;c=k7;m=1;{"sf":"s1","s":9,"ops":[\x1b\\\x1b_tsp;f;c=k7;m=1;["text","log","append","\x1b\\\x1b_tsp;f;c=k7;0123456789abcdefghij"]]}\x1b\\',
		},
		{
			body: '{"sf":"s1","s":2,"ops":[["text","m","append","héllo wörld ✓ 𝄞 done"]]}',
			limit: 11,
			out: '\x1b_tsp;f;c=k7;m=1;{"sf":"s1",\x1b\\\x1b_tsp;f;c=k7;m=1;"s":2,"ops"\x1b\\\x1b_tsp;f;c=k7;m=1;:[["text","\x1b\\\x1b_tsp;f;c=k7;m=1;m","append"\x1b\\\x1b_tsp;f;c=k7;m=1;,"héllo w\x1b\\\x1b_tsp;f;c=k7;m=1;örld ✓ \x1b\\\x1b_tsp;f;c=k7;m=1;𝄞 done"]\x1b\\\x1b_tsp;f;c=k7;]}\x1b\\',
		},
		{
			body: '{"sf":"s1","s":3,"ops":[["text","m","replace","xab=1;q"]]}',
			limit: 48,
			out: '\x1b_tsp;f;c=k7;m=1;{"sf":"s1","s":3,"ops":[["text","m","replace",\x1b\\\x1b_tsp;f;c=k7;"xab=1;q"]]}\x1b\\',
		},
		{
			body: '{"k":"zzzzzzzzzzzzzzzz=1;"}',
			limit: 10,
			out: '\x1b_tsp;f;c=k7;m=1;{"k":\x1b\\\x1b_tsp;f;c=k7;m=1;"zzzzzzzzzzzzzzzz\x1b\\\x1b_tsp;f;c=k7;=1;"}\x1b\\',
		},
		{ body: "x".repeat(40), limit: 40, out: `\x1b_tsp;f;${"x".repeat(40)}\x1b\\` },
	])("frames the Tern SDK's conformance chunking case at limit $limit byte for byte", ({ body, limit, out }) => {
		expect(encodeTsp("f", body, undefined, limit).replace(/;c=[0-9a-z]+;/g, ";c=k7;")).toBe(out);
	});

	it("chunks under the limit without splitting a code point, and the reader joins them byte-exact", () => {
		const body = JSON.stringify({ text: 'ab€漢字🙂🙃 é\u001b"quote" '.repeat(9) });
		const chunks = messages(encodeTsp("f", body, undefined, 23));
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			expect(encoder.encode(chunk.body).length).toBeLessThanOrEqual(23);
			expect(chunk.body.isWellFormed()).toBe(true);
			expect(Object.keys(chunk.params).every(key => key === "c" || key === "m")).toBe(true);
		}
		expect(join(chunks)).toEqual({ verb: "f", params: {}, body });
	});

	it("puts a message's parameters on the first chunk only and cuts base64 at exactly the limit", () => {
		const body = Buffer.from(crypto.getRandomValues(new Uint8Array(30_000))).toString("base64");
		const chunks = messages(encodeTsp("b", body, { id: "abc", mime: "image/png" }, 4096));
		expect(chunks.length).toBe(Math.ceil(body.length / 4096));
		const c = chunks[0]!.params.c!;
		expect(chunks[0]!.params).toEqual({ id: "abc", mime: "image/png", c, m: "1" });
		expect(chunks.at(-1)!.params).toEqual({ c });
		expect(join(chunks)).toEqual({ verb: "b", params: { id: "abc", mime: "image/png" }, body });
	});

	it("advertises the program's features in hello", () => {
		const hello = parseTspApc(encodeHelloQuery({ ver: "1.2" }))!;
		expect(hello.verb).toBe("q");
		expect(JSON.parse(hello.body)).toEqual({
			q: "hello",
			v: [1],
			app: "omp",
			features: ["edit", "undo", "send"],
			ver: "1.2",
		});
	});

	it.each<object>([
		{ ev: "comment", sf: "s:1", id: "a.doc", quote: "Alpha line", at: 3, note: "too vague" },
		{ ev: "comment", sf: "s:1", id: "a.doc", comment: "c1", note: "name the API" },
		{ ev: "uncomment", sf: "s:1", id: "a.doc", comment: "c1" },
		{ ev: "range", sf: "s:1", id: "pk", from: 1200, to: 1236 },
		{ ev: "change", sf: "s:1", id: "a.doc", text: "# Plan\n\nnew body\n" },
		{ ev: "change", sf: "s:1", id: "a.img", value: { mime: "image/jpeg", data: "QUJD", w: 640, h: 480 } },
		...[true, 5, "x", ["a"], null].map(value => ({ ev: "change", sf: "s", id: "p", item: "i", value })),
		// Unknown fields pass through.
		{ ev: "toggle", sf: "s", id: "a", collapsed: true, future: 1 },
	])("decodes %j", event => {
		expect(decodeTspEvent(JSON.stringify(event))).toEqual(event as never);
	});

	const comment = { ev: "comment", sf: "s:1", id: "a.doc", quote: "Alpha", at: 0, note: "clarify" };
	const picture = { ev: "change", sf: "s:1", id: "a.img" };
	it.each<object>([
		{ ...comment, sf: undefined },
		{ ...comment, id: "" },
		{ ...comment, note: undefined },
		{ ...comment, quote: undefined },
		{ ...comment, at: "0" },
		// `comment` and `text` pick the route when present; a non-string one must not fall through.
		{ ...comment, comment: null },
		{ ev: "comment", sf: "s:1", id: "a.doc", note: "clarify" },
		{ ev: "uncomment", sf: "s:1", id: "a.doc" },
		{ ev: "change", sf: "s:1", id: "a.doc" },
		{ ev: "change", sf: "s:1", id: "a.prefs", item: "mode", value: "fast", text: null },
		{ ...picture, value: { mime: "image/gif", data: "QUJD", w: 640, h: 480 } },
		{ ...picture, value: { mime: "image/png", data: 5, w: 640, h: 480 } },
		{ ...picture, value: { mime: "image/png", data: "QUJD", w: "640", h: 480 } },
		{ ...picture, value: { mime: "image/png", data: "QUJD", w: 640 } },
		{ ev: "toggle", sf: "s", id: "m", collapsed: true, open: null },
		{ ev: "action", sf: "s", id: "m", act: "show", checked: "false" },
		{ ev: "range", sf: "s:1", id: "pk", from: "1200", to: 1236 },
		{ ev: "range", sf: "s:1", id: "pk", from: 1200 },
		{ ev: "send", sf: "", id: "a", text: "x" },
		{ ev: "ack" },
		{ ev: "nope" },
	])("rejects %j", event => {
		expect(decodeTspEvent(JSON.stringify(event))).toBeNull();
	});

	it("rejects malformed JSON and replies missing kinds, keeping unknown reply fields", () => {
		expect(decodeTspEvent("{not json")).toBeNull();
		expect(decodeTspReply('{"r":"hello","v":1,"term":"t"}')).toBeNull();
		expect(decodeTspReply('{"r":"hello","v":1,"term":"t","kinds":["col"],"x":2}')).toEqual({
			r: "hello",
			v: 1,
			term: "t",
			kinds: ["col"],
			x: 2,
		} as never);
	});
});

describe("surrogate escape sanitization", () => {
	it("rewrites lone surrogate escapes to U+FFFD", () => {
		expect(sanitizeSurrogateEscapes('"before \\ud800 after"')).toBe('"before \\ufffd after"');
		expect(sanitizeSurrogateEscapes('"\\udfff"')).toBe('"\\ufffd"');
	});

	it("keeps valid surrogate pair escapes", () => {
		const pair = JSON.stringify("🙂");
		expect(sanitizeSurrogateEscapes(pair)).toBe(pair);
	});

	it("keeps non-surrogate and non-escape sequences", () => {
		expect(sanitizeSurrogateEscapes('"\\u0041 \\n \\t \\\\ end"')).toBe('"\\u0041 \\n \\t \\\\ end"');
	});

	it("does not rewrite a literal backslash followed by u in JSON string data", () => {
		// JSON for the text `\ud800` (a literal backslash, then u-d-8-0-0).
		const body = JSON.stringify("\\ud800");
		expect(body).toBe('"\\\\ud800"');
		expect(sanitizeSurrogateEscapes(body)).toBe(body);
	});

	it("rewrites an escaped backslash plus a real lone surrogate escape", () => {
		// JSON body: literal `\\` pair (a real backslash) followed by a real lone-surrogate escape.
		const body = '"\\\\\\ud800"';
		expect(sanitizeSurrogateEscapes(body)).toBe('"\\\\\\ufffd"');
	});

	it("keeps a pair split by a literal escaped backslash between the halves", () => {
		// high escape, literal backslash, low escape: high becomes unpaired, low too.
		const body = '"\\ud800\\\\\\udc00"';
		expect(sanitizeSurrogateEscapes(body)).toBe('"\\ufffd\\\\\\ufffd"');
	});

	it("encodeTspJson sanitizes lone surrogates before framing, chunked and not", () => {
		const value = { text: `before ${String.fromCharCode(0xd800)} after` };
		const plain = encodeTspJson("f", value);
		expect(plain).toContain("\\ufffd");
		expect(plain).not.toMatch(/\\ud[89ab][0-9a-f]/i);
		const chunked = encodeTspJson("f", value, 24);
		const joined = messages(chunked);
		const reader = new TspChunkReader();
		let whole: RawTspMessage | null = null;
		for (const chunk of joined) whole = reader.feed(chunk);
		expect(whole?.body).toContain("\\ufffd");
		expect(whole?.body).not.toMatch(/\\ud[89ab][0-9a-f]/i);
	});
});
