import { afterAll, describe, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

const cellGlobals = ["found", "ompEchoItems", "ompA", "ompEchoParen", "ompEchoAfter", "await"];
const savedCellGlobals = new Map(cellGlobals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64");
const PNG_IMAGE: ImageContent = { type: "image", data: PNG_BASE64, mimeType: "image/png" };

describe("JS console output", () => {
	const rt = sharedJsRuntime("console-output-test");
	const run = (code: string, hooks = collectHooks().hooks) => rt().run(code, undefined, hooks);
	/** Runs `code` (or echoes a value) and returns what it printed and displayed. */
	async function output(code: string) {
		const collected = collectHooks();
		await run(code, collected.hooks);
		return collected;
	}
	function echo(value: unknown) {
		const collected = collectHooks();
		rt().echo(value, collected.hooks);
		return collected;
	}

	afterAll(() => {
		for (const [name, descriptor] of savedCellGlobals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	});

	it("prints a long plain object as inspect text and a JSON view of that exact text", async () => {
		const { displays, texts } = await output(
			"console.log('rows:', { items: Array.from({ length: 12 }, (_, i) => ({ id: i })), total: 12n });",
		);
		const printed = texts.join("");
		expect(printed.startsWith("rows: {")).toBe(true);
		expect(displays).toHaveLength(1);
		const [view] = displays;
		if (view?.type !== "view") throw new Error("expected a JSON view");
		expect(printed).toContain(view.text);
		expect(view.text.startsWith("{")).toBe(true);
		expect(view.view).toEqual({
			kind: "json",
			value: { items: Array.from({ length: 12 }, (_, i) => ({ id: i })), total: "12" },
		});
	});

	it("prints JSON text as text plus a JSON view, other long strings and non-plain objects as text only", async () => {
		const value = { items: Array.from({ length: 30 }, (_, i) => i) };
		const text = JSON.stringify(value);
		const json = await output(`console.log(${JSON.stringify(text)}); console.log('{' + 'x'.repeat(100));`);
		expect(json.texts.join("")).toBe(`${text}\n{${"x".repeat(100)}\n`);
		expect(json.displays).toEqual([{ type: "view", text, view: { kind: "json", value }, site: expect.any(String) }]);

		const plain = await output("console.log(new Map(Array.from({ length: 20 }, (_, i) => [i, 'value'])));");
		expect(plain.displays).toEqual([]);
	});

	it("marks short one-line structures small, with one site per printing statement", async () => {
		const { displays } = await output(
			"for (const n of [1, 30]) console.log({ n, items: Array.from({ length: n }, (_, i) => i) }); console.log({ a: 1 });",
		);
		const views = displays.flatMap(display => (display.type === "view" ? [display] : []));
		expect(views.map(view => [view.text, view.small === true])).toEqual([
			["{ n: 1, items: [ 0 ] }", true],
			[expect.stringContaining("n: 30"), false],
			["{ a: 1 }", true],
		]);
		expect(views[0]?.site).toBe(views[1]?.site);
		expect(views[2]?.site).not.toBe(views[0]?.site);
	});

	it("keeps only a view that ends its line alone; a label may lead it", async () => {
		const long = "{ items: Array.from({ length: 30 }, (_, i) => i) }";
		const texts = async (code: string) =>
			(await output(code)).displays.flatMap(display => (display.type === "view" ? [display.text] : []));
		expect(await texts(`console.log('rows:', ${long});`)).toHaveLength(1);
		expect(await texts(`console.log(${long}, 'total');`)).toEqual([]);
		expect(await texts(`console.log(${long}, ${long});`)).toEqual([]);
		expect(await texts(`console.log(${long}, '\\n', ${long});`)).toHaveLength(2);
	});

	it("echoes a final expression exactly as console.log does, and nothing for undefined", async () => {
		const value = "({ nested: { list: Array.from({ length: 30 }, (_, i) => i) }, label: 'x' })";
		const logged = await output(`console.log(${value});`);
		const echoed = echo(await run(value));
		const unsited = (displays: unknown[]) => displays.map(display => ({ ...(display as object), site: undefined }));
		expect(echoed.texts).toEqual(logged.texts);
		expect(unsited(echoed.displays)).toEqual(unsited(logged.displays));
		expect(echoed.displays[0]?.type).toBe("view");

		const nothing = echo(undefined);
		expect([...nothing.texts, ...nothing.displays]).toEqual([]);
	});

	it.each([
		["a trailing assignment", "const found = [1, 2, 3]; globalThis.ompEchoItems = found;"],
		["a trailing block statement", "if (true) { 42; }"],
		["a destructuring assignment in its required parentheses", "let ompA; ({ a: ompA } = { a: 1, b: 2 });"],
		["a trailing sequence of assignments", "globalThis.ompEchoItems = 1, globalThis.ompA = 2"],
		["an expression followed by a declaration", "42; const ompEchoAfter = 1;"],
		["an assigned promise", "globalThis.ompEchoItems = Promise.resolve(42)"],
		["an async-wrapped assigned promise", "await 0; globalThis.ompEchoItems = Promise.resolve(42)"],
	])("returns nothing for %s", async (_label, code) => {
		expect(await run(code)).toBeUndefined();
	});

	it.each<[string, unknown]>([
		["(globalThis.ompEchoParen = 9)", 9],
		['"hello"', "hello"],
		["(globalThis.ompEchoItems = 1, globalThis.ompA = 2)", 2],
		["globalThis.ompEchoItems = 1, 3", 3],
		["await 0; if (true) return 7; const ompEchoAfter = 1;", 7],
	])("still returns the completion of %s", async (code, expected) => {
		expect(await run(code)).toBe(expected);
	});

	it("preserves the engine completion when parsing cannot classify a valid sloppy script", async () => {
		await run("globalThis.await = 2");
		expect(await run("await")).toBe(2);
	});

	it.each(["", "await 0; "])("reports rejected assigned promises as run errors with prefix %j", async prefix => {
		await expect(
			run(`${prefix}globalThis.ompEchoItems = Promise.reject(new Error('assignment failed'))`),
		).rejects.toThrow("assignment failed");
	});

	it("prints an image record as a placeholder and emits the image with its metadata", () => {
		const extra = { detail: "high", url: "https://images.example/a.png" } as const;
		const { displays, texts } = echo({ ...PNG_IMAGE, ...extra });
		expect(texts).toEqual(["<image image/png>\n"]);
		expect(displays).toEqual([{ ...PNG_IMAGE, ...extra }]);
	});

	it.each<[string, unknown]>([
		["Uint8Array", PNG_BYTES],
		["ArrayBuffer", PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength)],
		// The puppeteer footgun: `uint8array.toString("base64")` falls through to Array.toString.
		["decimal CSV", Array.from(PNG_BYTES).toString()],
		["JSON-serialized Buffer", JSON.parse(JSON.stringify(Buffer.from(PNG_BYTES)))],
	])("base64-encodes %s image data", (_label, data) => {
		expect(echo({ type: "image", data, mimeType: "image/png" }).displays).toEqual([PNG_IMAGE]);
	});

	// Padding mid-string is not strict base64; the Anthropic API rejects it.
	it.each<[unknown]>([[{ not: "a buffer" }], ["abcd=efg"]])("prints unusable image data %j as plain text", data => {
		const { displays, texts } = echo({ type: "image", data, mimeType: "image/png" });
		expect(displays).toEqual([]);
		expect(texts.join("")).toContain("type: 'image'");
	});
});
