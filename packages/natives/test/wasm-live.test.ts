import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import * as browserNatives from "../native/browser.js";
import * as loaderState from "../native/loader-state.js";
import {
	createWasmInstance,
	disposeWasm,
	getWasmBindings,
	initWasm,
	initWasmSync,
	isWasmLoaded,
} from "../native/wasm.js";

const WASM_PATH = path.resolve(import.meta.dir, "../native/pi_natives.wasm32-wasip1.wasm");
const hasWasm = fs.existsSync(WASM_PATH);
const wasmBytes = hasWasm ? new Uint8Array(fs.readFileSync(WASM_PATH)) : new Uint8Array();

const COLORS = {
	comment: "<c>",
	keyword: "<k>",
	function: "<f>",
	variable: "<v>",
	string: "<s>",
	number: "<n>",
	type: "<t>",
	operator: "<o>",
	punctuation: "<p>",
};

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe.skipIf(!hasWasm)("wasm32-wasip1 live execution", () => {
	beforeEach(() => {
		disposeWasm();
	});

	afterAll(() => {
		disposeWasm();
	});

	it("initializes from bytes through the browser entrypoint and runs real Rust bindings", async () => {
		const bindings = await browserNatives.initNativeWasm(wasmBytes);
		expect(bindings.__napiBindingTarget).toBe("wasm32-wasip1");
		expect(isWasmLoaded()).toBe(true);
		expect(getWasmBindings()).toBe(bindings);

		expect(browserNatives.visibleWidth("a\tb", 4)).toBe(6);
		expect(browserNatives.visibleWidth("hello", 4)).toBe(5);
		expect(browserNatives.truncateToWidth("\tfoo", 6, undefined, false, 4)).toBe("\tf…");
		expect(browserNatives.wrapTextWithAnsi("\tfoo", 4, 4)).toEqual(["\t", "foo"]);

		const lineChanges = browserNatives.diffLines("a\nb\nc\n", "a\nx\nc\n");
		expect(lineChanges.map(change => change.value)).toEqual(["a\n", "b\n", "x\n", "c\n"]);
		expect(lineChanges[1]).toMatchObject({ added: false, removed: true });
		expect(lineChanges[2]).toMatchObject({ added: true, removed: false });

		expect(browserNatives.diffWords("foo bar baz", "foo qux baz")).toEqual([
			{ value: "foo ", count: 1, added: false, removed: false },
			{ value: "bar", count: 1, added: false, removed: true },
			{ value: "qux", count: 1, added: true, removed: false },
			{ value: " baz", count: 1, added: false, removed: false },
		]);

		expect(browserNatives.supportsLanguage("python")).toBe(true);
		expect(browserNatives.supportsLanguage("no-such-language")).toBe(false);
		const highlighted = browserNatives.highlightCode("def f():\n  return 1\n", "python", COLORS);
		expect(highlighted).toContain("<k>");
		expect(highlighted).not.toBe("def f():\n  return 1\n");

		const matcher = new browserNatives.LineMatcher(["ERROR (?<message>.+)"]);
		expect(matcher.groupNames()).toEqual([["message"]]);
		const matches = matcher.matchLines("ok\nERROR boom\nstill ok\n");
		expect(Array.from(matches.lines)).toEqual([1]);
		expect(Array.from(matches.rules)).toEqual([0]);
		expect(Array.from(matches.spans)).toEqual([6, 10]);

		const vectors = new Float64Array([1, 0, 1, 0, 0, 1]);
		expect(Array.from(browserNatives.cosineSimilarityPairs(vectors, 3, 2, 0.9))).toEqual([0, 1]);

		expect(browserNatives.parseKey("\x1b[127;11u", true)).toBe("alt+super+backspace");

		const mermaid = browserNatives.renderMermaidAscii("flowchart LR\nA --> B", {
			useAscii: true,
			colorMode: "none",
		});
		expect(mermaid).toContain("A");
		expect(mermaid).toContain("B");
		expect(mermaid).toContain("-->");

		const svg = new TextEncoder().encode(
			'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>',
		);
		const png = await browserNatives.rasterizeSvg(svg, 32, 32);
		expect(png).toBeInstanceOf(Uint8Array);
		expect(Array.from(png.subarray(0, PNG_MAGIC.length))).toEqual(PNG_MAGIC);
		expect(png.length).toBeGreaterThan(PNG_MAGIC.length);

		expect(browserNatives.__piNativesBuildVersion()).toBe(packageJson.version);
		expect(browserNatives.nativeAddonStatus()).toMatchObject({
			path: "wasm32-wasip1",
			version: packageJson.version,
			packageVersion: packageJson.version,
			stale: false,
		});
	});

	it("initializes synchronously and supports independent wasm instances", async () => {
		const syncBindings = initWasmSync(wasmBytes);
		expect(syncBindings.__napiBindingTarget).toBe("wasm32-wasip1");
		expect(browserNatives.visibleWidth("a\tb", 2)).toBe(4);

		disposeWasm();
		expect(isWasmLoaded()).toBe(false);

		const instance = await createWasmInstance(wasmBytes);
		try {
			expect(instance.memory).toBeInstanceOf(WebAssembly.Memory);
			const visibleWidth = instance.exports.visibleWidth as (text: string, tabWidth: number) => number;
			expect(visibleWidth("a\tb", 4)).toBe(6);
			expect((instance.exports.__piNativesBuildVersion as () => string | null)()).toBe(packageJson.version);
		} finally {
			instance.dispose();
		}
	});

	it("loads the wasm artifact through loader-state when PI_NATIVES_WASM=1", () => {
		const previous = process.env.PI_NATIVES_WASM;
		process.env.PI_NATIVES_WASM = "1";
		try {
			disposeWasm();
			const bindings = loaderState.loadNative();
			expect(bindings.__napiBindingTarget).toBe("wasm32-wasip1");
			expect(loaderState.nativeAddonStatus()).toMatchObject({
				path: "wasm32-wasip1",
				version: packageJson.version,
				stale: false,
			});
		} finally {
			if (previous === undefined) delete process.env.PI_NATIVES_WASM;
			else process.env.PI_NATIVES_WASM = previous;
			disposeWasm();
		}
	});

	it("reuses the singleton across async init calls", async () => {
		const first = initWasm(wasmBytes);
		const second = initWasm(wasmBytes);
		expect(second).toBe(first);
		const [a, b] = await Promise.all([first, second]);
		expect(a).toBe(b);
		expect(await initWasm(wasmBytes)).toBe(a);
	});
});
