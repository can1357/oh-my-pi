import { describe, expect, it } from "bun:test";
import {
	diffAriaSnapshot,
	parseAriaRefSelector,
	postProcessAriaSnapshot,
} from "@oh-my-pi/pi-coding-agent/tools/browser";

describe("parseAriaRefSelector", () => {
	it("reads aria-ref prefixes and bare eN/@eN ids, and no other selector", () => {
		// Bare ids are copied from `[ref=e501]` snapshot output; read as CSS tag selectors they timed out.
		const ids = {
			"aria-ref=e5": "e5",
			"aria-ref/e12": "e12",
			"ariaref/e0": "e0",
			"  aria-ref=e7  ": "e7",
			"@e5": "e5",
			" e501 ": "e501",
		};
		for (const [selector, id] of Object.entries(ids)) expect(parseAriaRefSelector(selector)).toBe(id);
		for (const selector of ["button#go", "text/Submit", "aria-ref=button", "aria-ref=", "e5x", "section e5"]) {
			expect(parseAriaRefSelector(selector)).toBeNull();
		}
	});

	it("rejects non-string selectors (handle/Promise) with a recovery-naming ToolError", () => {
		// Regression: tab.click(await tab.id(n)) used to throw the opaque minified `A.trim is not a function`.
		const handle = {
			click: async () => {},
			asElement() {
				return this;
			},
		};
		const promise = Promise.resolve(handle);
		for (const [selector, message] of [
			[handle, /must be a string; got an element handle.*tab\.id\(n\)\.click\(\)/s],
			[{ timeout: 8000 }, /got an options object/],
			[undefined, /got no selector \(null\/undefined passed\)/],
			[null, /got no selector \(null\/undefined passed\)/],
			[promise, /got a Promise \(missing await\?\)/],
		] as const) {
			expect(() => parseAriaRefSelector(selector as never)).toThrow(message);
		}
	});
});

describe("aria snapshot post-processing and diffing", () => {
	it("filters to interactive paths, drops empty wrappers, and appends link hrefs", () => {
		const snapshot = [
			"- document [ref=e1]:",
			'  - main "Account" [ref=e2]:',
			'    - paragraph "Static copy" [ref=e3]',
			"    - generic [ref=e4]:",
			'      - button "Save" [ref=e5]',
			'    - link "Help" [ref=e6]',
			"    - generic [ref=e7]:",
			'      - paragraph "Details" [ref=e8]',
		].join("\n");
		const interactive = postProcessAriaSnapshot(snapshot, { interactive: true });
		for (const kept of ['main "Account" [ref=e2]', 'button "Save" [ref=e5]', 'link "Help" [ref=e6]']) {
			expect(interactive).toContain(kept);
		}
		expect(interactive).not.toContain("Static copy");

		const compact = postProcessAriaSnapshot(snapshot, { compact: true });
		expect(compact).toContain("generic [ref=e4]");
		expect(compact).not.toContain("generic [ref=e7]");
		expect(compact).toContain('paragraph "Details" [ref=e8]');

		expect(postProcessAriaSnapshot(snapshot, { urls: true }, { e6: "https://example.com/help" })).toContain(
			'link "Help" [ref=e6] [href="https://example.com/help"]',
		);
	});

	it("returns stable unchanged revisions, a line delta, and a full snapshot on a new URL", () => {
		const baselines = new Map<string, { url: string; revision: number; snapshot: string }>();
		const initial = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
		const changed = initial.replace("line 15", "changed");
		const diff = (url: string, snapshot: string) =>
			diffAriaSnapshot(baselines, "key", `https://example.com/${url}`, snapshot);
		expect(diff("a", initial)).toMatchObject({ status: "full", revision: 1 });
		expect(diff("a", initial)).toEqual({ status: "unchanged", revision: 1 });
		expect(diff("a", changed)).toMatchObject({ status: "delta", revision: 2, baseRevision: 1 });
		expect(diff("b", changed)).toMatchObject({ status: "full", revision: 3 });
	});
});
