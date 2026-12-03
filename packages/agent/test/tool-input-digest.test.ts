import { describe, expect, test } from "bun:test";
import { digestToolInput } from "@oh-my-pi/pi-agent-core/tool-input-digest";

const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);

describe("digestToolInput", () => {
	test("equal inputs digest alike, and key order is part of the input", () => {
		expect(digestToolInput({ a: 1, b: "x", c: [true, null] })).toBe(
			digestToolInput({ a: 1, b: "x", c: [true, null] }) as string,
		);
		expect(digestToolInput({ at: new Date(T0), tags: new Set(["a"]), bytes: new Uint8Array([1, 2]) })).toBe(
			digestToolInput({ at: new Date(T0), tags: new Set(["a"]), bytes: new Uint8Array([1, 2]) }) as string,
		);
		// `Object.keys` shows a tool the order the keys arrived in.
		expect(digestToolInput({ first: 1, second: 2 })).not.toBe(digestToolInput({ second: 2, first: 1 }) as string);
		const tag = Symbol.for("tag");
		const mark = Symbol.for("mark");
		expect(digestToolInput({ [tag]: 1, [mark]: 2 })).not.toBe(digestToolInput({ [mark]: 2, [tag]: 1 }) as string);
		// Integer keys list first in ascending order whatever the insertion order.
		expect(digestToolInput({ 2: "b", 1: "a" })).toBe(digestToolInput({ 1: "a", 2: "b" }) as string);
	});

	test("a shared subtree never digests like two equal copies, and equal sharing digests alike", () => {
		const shared = { path: "src", list: [1, 2] };
		const sharedDigest = digestToolInput({ p: shared, q: shared });
		expect(typeof sharedDigest).toBe("string");
		expect(sharedDigest).not.toBe(
			digestToolInput({ p: { path: "src", list: [1, 2] }, q: { list: [1, 2], path: "src" } }) as string,
		);
		const again = { path: "src", list: [1, 2] };
		expect(digestToolInput({ p: again, q: again })).toBe(sharedDigest as string);
		// Two views over one buffer alias each other's bytes; two buffers do not.
		const buffer = new ArrayBuffer(2);
		expect(digestToolInput({ a: new Uint8Array(buffer), b: new Uint8Array(buffer) })).not.toBe(
			digestToolInput({ a: new Uint8Array(2), b: new Uint8Array(2) }) as string,
		);
		// Each repeat costs one reference, so sharing 2^40 paths deep stays cheap.
		let node: unknown = "leaf";
		for (let level = 0; level < 40; level++) node = [node, node];
		expect(typeof digestToolInput(node)).toBe("string");
	});

	test("digests only match under the same key", () => {
		const input = { command: "git status", timeout: 300 };
		const install = new Uint8Array(32).fill(7);
		const other = new Uint8Array(32).fill(9);
		const keyed = digestToolInput(input, () => install);

		expect(keyed).toBeString();
		expect(digestToolInput({ command: "git status", timeout: 300 }, () => install)).toBe(keyed as string);
		expect(digestToolInput(input, () => other)).not.toBe(keyed as string);
		// No host key: the per-process key, which matches neither.
		expect(digestToolInput(input)).not.toBe(keyed as string);
		expect(
			digestToolInput(input, () => {
				throw new Error("key store unavailable");
			}),
		).toBeUndefined();
	});

	test("tells apart every input a tool can tell apart, including those JSON merges", () => {
		const holey: number[] = [1];
		holey[2] = 2;
		const withExtra = Object.assign([1, 2], { extra: true });
		const hidden = Object.defineProperty({ path: "src" }, "mode", { value: "fast" });
		const detached = new Uint8Array([1, 2]);
		detached.buffer.transfer();
		const viewed = new Uint8Array([0, 1, 2, 3]);
		const inputs: unknown[] = [
			{ path: "src" },
			{ path: "src", flag: undefined },
			{ path: "src", flag: null },
			{ path: "src", flag: Number.NaN },
			{ path: "src", flag: Number.POSITIVE_INFINITY },
			{ path: "src", flag: Number.NEGATIVE_INFINITY },
			{ path: "src", flag: 0 },
			{ path: "src", flag: -0 },
			{ path: "src", flag: "0" },
			{ path: "src", flag: 0n },
			{ path: "src", flag: false },
			{ path: "src", list: holey },
			{ path: "src", list: [1, undefined, 2] },
			{ path: "src", list: [1, null, 2] },
			{ path: "src", list: withExtra },
			{ path: "src", list: [1, 2] },
			{ path: "src", list: [2, 1] },
			Object.assign(Object.create(null), { path: "src" }),
			hidden,
			Object.defineProperty({ path: "src" }, "mode", { value: "slow" }),
			Object.defineProperty({ path: "src" }, "mode", { value: "fast", enumerable: true }),
			Object.freeze({ path: "src" }),
			Object.preventExtensions({ path: "src" }),
			{ path: "src", [Symbol.for("tag")]: 1 },
			{ path: "src", "Symbol(tag)": 1 },
			{ path: "\uD800" },
			{ path: "\uFFFD" },
			{ path: "src", at: new Date(T0) },
			{ path: "src", at: new Date(T0 + 1) },
			{ path: "src", at: new Date(T0).toISOString() },
			{ path: "src", at: new Date(Number.NaN) },
			{ path: "src", pattern: /a/g },
			{ path: "src", pattern: /a/i },
			{ path: "src", pattern: /b/g },
			{
				path: "src",
				entries: new Map([
					[1, "a"],
					[2, "b"],
				]),
			},
			{
				path: "src",
				entries: new Map([
					[2, "b"],
					[1, "a"],
				]),
			},
			{
				path: "src",
				entries: new Map([
					["1", "a"],
					["2", "b"],
				]),
			},
			{ path: "src", entries: new Set([1, 2]) },
			{ path: "src", entries: new Set([2, 1]) },
			{ path: "src", bytes: new Uint8Array([1, 2]) },
			{ path: "src", bytes: new Int8Array([1, 2]) },
			{ path: "src", bytes: Buffer.from([1, 2]) },
			{ path: "src", bytes: new Uint8Array([1, 2]).buffer },
			{ path: "src", bytes: new Uint8Array(viewed.buffer, 1, 2) },
			{ path: "src", bytes: new Uint8Array(viewed.buffer, 2, 2) },
			{ path: "src", bytes: detached },
			{ path: "src", bytes: new Uint8Array(0) },
		];
		const digests = inputs.map(input => digestToolInput(input));
		for (const digest of digests) expect(digest).toBeString();
		expect(new Set(digests).size).toBe(inputs.length);
	});

	test("has no digest when the input's identity is unprovable", () => {
		const cyclic: Record<string, unknown> = { path: "src" };
		cyclic.self = cyclic;
		class Range {
			readonly #start: number;
			constructor(start: number) {
				this.#start = start;
			}
			get start(): number {
				return this.#start;
			}
		}
		let deep: unknown = [];
		for (let level = 0; level < 200_000; level++) deep = [deep];
		const inputs: unknown[] = [
			{ path: "src", run: () => "x" },
			{
				get path() {
					return "src";
				},
			},
			Object.defineProperty({}, "path", { set() {}, enumerable: true }),
			Object.defineProperty([1, 2], 0, { get: () => 1 }),
			new Proxy({ path: "src" }, {}),
			{ path: "src", tag: Symbol("tag") },
			{ path: "src", [Symbol("tag")]: 1 },
			{ path: "src", [Symbol.iterator]: 1 },
			cyclic,
			{ range: new Range(1) },
			Object.setPrototypeOf({ path: "src" }, { limit: 5 }),
			Object.setPrototypeOf(new Map([[1, 2]]), Object.prototype),
			Object.setPrototypeOf([1, 2], null),
			new Error("boom"),
			Promise.resolve(1),
			new WeakMap(),
			new DataView(new ArrayBuffer(2)),
			new ArrayBuffer(2, { maxByteLength: 4 }),
			new SharedArrayBuffer(2),
			Object(1),
			deep,
		];
		for (const input of inputs) expect(digestToolInput(input)).toBeUndefined();
	});
});
