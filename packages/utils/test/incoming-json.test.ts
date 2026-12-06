import { describe, expect, it } from "bun:test";
import { IncomingDoc, IncomingJsonError, rescannedMembers } from "@oh-my-pi/pi-utils/incoming-json";
import { parseJsonWithRepair } from "@oh-my-pi/pi-utils/json-parse";

function start(input: string) {
	const { doc, feed } = IncomingDoc.channel();
	feed.push(input);
	return { doc, feed };
}

function finished(input: string) {
	const { doc, feed } = start(input);
	feed.finish();
	return doc;
}

/** Whether `promise` is still unsettled after the microtask queue and one macrotask drain. */
async function pending(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	// One event-loop turn, not a guessed delay: pulls settle through bounded
	// microtask chains, and an unsettled pull only wakes on a later push.
	await Bun.sleep(0);
	return !settled;
}

async function failure(promise: Promise<unknown>): Promise<IncomingJsonError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(IncomingJsonError);
		return error as IncomingJsonError;
	}
	throw new Error("expected the pull to reject");
}

describe("incoming JSON cursors", () => {
	it("yields a nested key's string chunks before the enclosing object finishes", async () => {
		const { feed, doc } = start('{"meta":{"name":"hel');

		const name = doc.root().object().key("meta").object().key("name").string();
		expect(await name.nextChunk()).toBe("hel");
		const next = name.nextChunk();
		expect(await pending(next)).toBe(true);

		feed.push('lo"},"later":[1,2]}');
		expect(await next).toBe("lo");
		expect(await name.nextChunk()).toBeUndefined();
		feed.finish();
	});

	it("emits only stable decoded chunks across split escapes and surrogate pairs", async () => {
		const { feed, doc } = start('{text:"a\\');
		const text = doc.root().object().key("text").string();
		expect(await text.nextChunk()).toBe("a");

		feed.push("n\\uD83");
		expect(await text.nextChunk()).toBe("\n");
		const rest = text.nextChunk();
		expect(await pending(rest)).toBe(true);
		feed.push('D\\uDE00z"}');
		expect(await rest).toBe("😀z");
		expect(await text.nextChunk()).toBeUndefined();
		feed.finish();
	});

	it.each([
		["raw low surrogate", "\ud83d", "\ude00"],
		["split low-surrogate escape", "\ud83d\\uDE", "00"],
	])("does not emit a raw high surrogate before its %s", async (_label, head, tail) => {
		const { feed, doc } = start(`"a${head}`);
		const text = doc.root().string();
		expect(await text.nextChunk()).toBe("a");
		const next = text.nextChunk();
		expect(await pending(next)).toBe(true);

		feed.push(tail);
		expect(await next).toBe("😀");
		feed.push('"');
		feed.finish();
		expect(await text.nextChunk()).toBeUndefined();
	});

	it("hands out array elements as they begin and collects them once closed", async () => {
		const { feed, doc } = start("{items:[{x:1},[");
		const items = doc.root().object().key("items").array();

		const first = await items.next();
		expect(await first?.value<{ x: number }>()).toEqual({ x: 1 });
		const value = (await items.next())!.value<unknown[]>();
		expect(await pending(value)).toBe(true);

		feed.push("True,None]]}");
		expect(await value).toEqual([true, null]);
		expect(await items.next()).toBeUndefined();
		feed.finish();
	});

	it.each([
		["the parent closes", "]", undefined],
		["another element arrives", ",[1]]", [1]],
	] as const)("does not re-emit a closed nested array when %s", async (_label, tail, expected) => {
		const { feed, doc } = start("[[]");
		const array = doc.root().array();
		expect(await (await array.next())?.value()).toEqual([]);
		const next = array.next();
		expect(await pending(next)).toBe(true);

		feed.push(tail);
		expect(await (await next)?.value()).toEqual(expected);
		expect(await array.next()).toBeUndefined();
		feed.finish();
	});

	it("supports async iteration over elements and string chunks", async () => {
		const { feed, doc } = start('["ab');
		const elements = doc.root().array()[Symbol.asyncIterator]();
		const chunks = (await elements.next()).value!.string()[Symbol.asyncIterator]();
		expect((await chunks.next()).value).toBe("ab");
		const rest = chunks.next();
		expect(await pending(rest)).toBe(true);
		feed.push('c","d"]');
		feed.finish();
		expect((await rest).value).toBe("c");
		expect((await chunks.next()).done).toBe(true);
		expect(await (await elements.next()).value?.string().text()).toBe("d");
		expect((await elements.next()).done).toBe(true);
	});

	it("scalar and container pulls use the tolerant grammar", async () => {
		const doc = finished("{n:12.5, yes:True, nil:None, values:[1,'two',False]}");

		const root = doc.root().object();
		expect(await root.key("n").number()).toBe(12.5);
		expect(await root.key("yes").boolean()).toBe(true);
		expect(await root.key("nil").null()).toBeNull();
		expect(await root.key("values").array().collect<unknown>()).toEqual([1, "two", false]);
		expect(await root.key("values").kind()).toBe("array");
	});

	it("matches the final parser on comments and radix literals", async () => {
		const text = "{\"a\"/*c*/: 0x1F, // note\n 'b': 0b101}";
		const doc = finished(text);

		expect(await doc.root().value<unknown>()).toEqual(parseJsonWithRepair<unknown>(text));
		expect(await doc.root().object().key("a").number()).toBe(31);
		expect(await doc.root().object().key("b").number()).toBe(5);
	});

	it.each([
		["recovers an edge quote", "{text:'a'", "b'}", "'b"],
		["waits on slash after a double quote", '{text:"a"/', "*c*/}", undefined],
		["waits on slash after a single quote", "{text:'a'/", "*c*/}", undefined],
		["appends after comment recovery", "{text:'a'/*c", "*/x'}", "'/*c*/x"],
	])("%s without re-emitting chunks", async (_label, head, tail, suffix) => {
		const { feed, doc } = start(head);
		const text = doc.root().object().key("text").string();
		expect(await text.nextChunk()).toBe("a");
		const next = text.nextChunk();
		expect(await pending(next)).toBe(true);
		feed.push(tail);
		expect(await next).toBe(suffix);
		expect(await text.nextChunk()).toBeUndefined();
		feed.finish();
		expect(await doc.root().value()).toEqual(parseJsonWithRepair(head + tail));
	});

	it.each([
		["settles an edge quote", "{text:'a'", false],
		["reports an unterminated string", "{text:'a", true],
	])("finish %s", async (_label, input, incomplete) => {
		const { feed, doc } = start(input);
		const text = doc.root().object().key("text").string();
		expect(await text.nextChunk()).toBe("a");
		const next = text.nextChunk();
		expect(await pending(next)).toBe(true);
		feed.finish();
		if (incomplete) expect((await failure(next)).kind).toBe("incomplete");
		else expect(await next).toBeUndefined();
	});

	it("chunk pulls surface a mismatch for non-string values", async () => {
		const doc = finished("{text: 42}");
		await expect(doc.root().object().key("text").string().nextChunk()).rejects.toMatchObject({
			kind: "mismatch",
			found: "number",
		});
	});

	it("never swallows a sibling through quote recovery", async () => {
		// The final parser rejects all four documents. Double quotes close
		// strictly in incoming, and a pulled scalar completes only once a value
		// terminator follows, so each rejected pull reports incomplete instead
		// of silently returning swallowed text (or a mislocated member).
		for (const [text, key] of [
			['{"a":"x" "b":1}', "a"],
			["{'a':'x' 'b':1}", "a"],
			['{"a":"x" "y"}', "a"],
			['{"a" "b":1}', "a"],
		] as const) {
			expect(() => parseJsonWithRepair(text)).toThrow();
			const doc = finished(text);
			expect((await failure(doc.root().object().key(key).value())).kind).toBe("incomplete");
		}

		// The recovered key spelling must not match either: the key token itself never swallows.
		{
			const doc = finished('{"a" "b":1}');
			expect((await failure(doc.root().object().key('a" "b').number())).kind).toBe("incomplete");
		}

		// Single-quoted value–value recovery is identical in the final parser, so the pull stays lenient.
		{
			const text = "{'a':'x' 'y'}";
			expect(parseJsonWithRepair<unknown>(text)).toEqual({ a: "x' 'y" });
			const doc = finished(text);
			expect(await doc.root().object().key("a").string().text()).toBe("x' 'y");
		}
	});

	it("reports a truncated string as incomplete at its path", async () => {
		const { feed, doc } = start('{message:"not done');
		const message = doc.root().object().key("message").string();
		feed.finish();
		expect(await failure(message.text())).toMatchObject({
			path: ["message"],
			expected: "string",
			kind: "incomplete",
		});
	});

	it("binds the first duplicate key on cursors but the last on collection", async () => {
		const doc = finished("{dup:1, dup:2}");
		expect(await doc.root().object().key("dup").value<number>()).toBe(1);
		expect(await doc.root().object().collect<unknown>()).toEqual({ dup: 2 });
	});

	it("only validates pulled members unless the whole document is requested", async () => {
		const doc = finished("{path:'ok', unknown:[unfinished");
		expect(await doc.root().object().key("path").string().text()).toBe("ok");
		expect((await failure(doc.whole())).kind).toBe("malformed");
	});

	it("reports missing and mismatched values at their requested paths", async () => {
		const root = finished("{path:'ok', meta:{count:'many'}, scalar:5}").root().object();
		const errors = [
			[root.key("missing").value(), { path: ["missing"], expected: "value", kind: "missing" }],
			[root.key("path").number(), { path: ["path"], expected: "number", found: "string" }],
			[
				root.key("meta").object().key("count").number(),
				{ path: ["meta", "count"], expected: "number", found: "string" },
			],
			[
				root.key("scalar").object().key("count").number(),
				{ path: ["scalar", "count"], expected: "object", found: "number" },
			],
		] as const;
		for (const [pull, expected] of errors) expect(await failure(pull)).toMatchObject(expected);
	});

	it("whole-document validation is an explicit pull that recovers barewords", async () => {
		const doc = finished("{path: packages/foo/*, enabled: True}");
		expect(await doc.whole<unknown>()).toEqual({ path: "packages/foo/*", enabled: true });
		expect(await doc.root().object().key("path").value<string>()).toBe("packages/foo/*");
	});

	it("an abandoned pull leaves no state behind for later pulls", async () => {
		const { feed, doc } = start("{a:");
		const abandoned = doc.root().object().key("a").number();
		expect(await pending(abandoned)).toBe(true);

		feed.push("1,b:2}");
		feed.finish();
		expect(await abandoned).toBe(1);
		const root = doc.root().object();
		expect(await root.key("a").number()).toBe(1);
		expect(await root.key("b").number()).toBe(2);
	});

	it("distinguishes finished from aborted terminal states", async () => {
		const complete = IncomingDoc.channel();
		complete.feed.finish();
		await complete.doc.finished();
		expect(() => complete.feed.push("x")).toThrow();

		const { feed, doc } = IncomingDoc.channel();
		const missing = doc.root().object().key("missing").value();
		feed.abort();
		expect(await failure(missing)).toMatchObject({ path: ["missing"], expected: "value", kind: "aborted" });
		for (const pull of [doc.finished(), doc.whole()]) expect((await failure(pull)).kind).toBe("aborted");
	});

	it("rounds line pulls down to complete lines until the string closes", async () => {
		const { feed, doc } = IncomingDoc.channel();
		const text = doc.root().object().key("text").string();

		feed.push('{"text":"a\\nb');
		expect(await text.nextLine()).toBe("a\n");
		const second = text.nextLine();
		expect(await pending(second)).toBe(true);

		feed.push("\\n");
		expect(await second).toBe("b\n");

		feed.push('c"}');
		expect(await text.nextLine()).toBe("c");
		expect(await text.nextLine()).toBeUndefined();
		feed.finish();

		const lines: string[] = [];
		for await (const line of doc.root().object().key("text").string().lines()) lines.push(line);
		expect(lines).toEqual(["a\n", "b\n", "c"]);
	});

	it("serves concurrent pulls on one cursor in call order", async () => {
		const { feed, doc } = IncomingDoc.channel();
		const text = doc.root().object().key("text").string();
		const first = text.nextChunk();
		const second = text.nextChunk();
		const items = doc.root().object().key("items").array();
		const a = items.next();
		const b = items.next();
		feed.push('{"text":"x');
		expect(await first).toBe("x");
		feed.push('y","items":[1,2]}');
		feed.finish();
		expect(await second).toBe("y");
		expect(await text.nextChunk()).toBeUndefined();
		expect(await (await a)?.number()).toBe(1);
		expect(await (await b)?.number()).toBe(2);
		expect(await items.next()).toBeUndefined();
	});

	it("resumes root scans across an unterminated comment at the buffer edge", async () => {
		const { feed, doc } = start('{"a":1, /* comm');
		const root = doc.root().object();
		expect(await root.key("a").number()).toBe(1);
		const b = root.key("b").number();
		expect(await pending(b)).toBe(true);
		feed.push('ent */ "b":2}');
		feed.finish();
		expect(await b).toBe(2);
		expect(await root.key("a").number()).toBe(1);
	});

	it("iterates a large nested array without rescanning earlier elements", async () => {
		const { feed, doc } = IncomingDoc.channel();
		const count = 20_000;
		const items = doc.root().object().key("items").array();
		feed.push('{"items":[');
		const before = rescannedMembers;
		let sum = 0;
		for (let i = 0; i < count; i++) {
			feed.push(`{"n":${i}},`);
			const element = await items.next();
			sum += await element!.object().key("n").number();
		}
		feed.push("]}");
		feed.finish();
		expect(await items.next()).toBeUndefined();
		expect(sum).toBe((count * (count - 1)) / 2);
		// Resuming from the container index must keep the traversal linear.
		expect(rescannedMembers - before).toBeLessThanOrEqual(2 * count);
	}, 30_000);

	it("counts every member a selecting scan walks past", async () => {
		const doc = finished('{"a":1,"b":2,"c":3}');
		const before = rescannedMembers;
		expect(await doc.root().object().key("c").number()).toBe(3);
		// "c" is unreachable without lexing "a" and "b", and neither is lexed
		// twice — so the counter the traversal test relies on is live.
		expect(rescannedMembers - before).toBe(2);
	});
});
