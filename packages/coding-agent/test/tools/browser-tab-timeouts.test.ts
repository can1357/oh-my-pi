import { describe, expect, it, vi } from "bun:test";
import {
	BROWSER_PAGE_PROTOCOL_TIMEOUT_MS,
	BROWSER_PROTOCOL_TIMEOUT_MS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { createFrameApi, type FrameApiHooks } from "@oh-my-pi/pi-coding-agent/tools/browser/frames";
import { resolveOpTimeouts, resolveWaitTimeout } from "@oh-my-pi/pi-coding-agent/tools/browser/op-timeouts";
import { parseRoleSelector } from "@oh-my-pi/pi-coding-agent/tools/browser/query-handlers";
import { renderTabCall, tabCallBudgetSeconds } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-call";
import { dispatchScroll, normalizeSelector } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import { resolvePredicateTimeout } from "@oh-my-pi/pi-coding-agent/tools/run-scope";
import type { ConnectionTransport, Frame, Logger } from "puppeteer-core";
import { Connection } from "puppeteer-core/lib/puppeteer/cdp/Connection.js";
import { rejectionOf } from "../helpers/rejection";

const silentLogger: Logger = () => undefined;

// Regression coverage for the "weird timeouts" failure mode: interactive `tab.*` helpers
// used to run with the full cell budget as their internal puppeteer timeout, so a stalled
// click/fill/waitForUrl raced (and lost to) the cell budget and died with the opaque
// "Browser code execution timed out … stalled on …" instead of a fast, named, recoverable
// error. The contracts below pin the fail-fast bounds.

/** A puppeteer CDP connection over `transport` whose requests time out after `timeoutMs`. */
function connect(timeoutMs: number, transport: ConnectionTransport = { send: () => {}, close: () => {} }): Connection {
	return new Connection("", transport, 0, timeoutMs, undefined, undefined, silentLogger);
}

/** Runs `run` under fake timers. */
async function withFakeTimers(run: () => Promise<void>): Promise<void> {
	vi.useFakeTimers();
	try {
		await run();
	} finally {
		vi.useRealTimers();
	}
}

describe("browser per-op fail-fast ceilings", () => {
	it("bounds unanswered browser management requests independently of long page evaluations", async () => {
		await withFakeTimers(async () => {
			const connection = connect(BROWSER_PROTOCOL_TIMEOUT_MS);
			try {
				const outcome = connection.send("Browser.getVersion").catch(error => error);
				vi.advanceTimersByTime(60_000);
				expect(String(await outcome)).toContain("timed out");
			} finally {
				connection.dispose();
			}
		});
	});

	it("keeps an evaluation's CDP request pending beyond 60 seconds within the inherited budget", async () => {
		await withFakeTimers(async () => {
			const sent: string[] = [];
			const transport: ConnectionTransport = { send: message => void sent.push(message), close: () => {} };
			const connection = connect(BROWSER_PAGE_PROTOCOL_TIMEOUT_MS, transport);
			try {
				const outcome = connection.send("Runtime.evaluate", { expression: "42", awaitPromise: true }).then(
					value => ({ value }),
					error => ({ error }),
				);
				vi.advanceTimersByTime(90_000);
				const { id } = JSON.parse(sent[0]!);
				const result = { result: { type: "number" as const, value: 42 } };
				transport.onmessage?.(JSON.stringify({ id, result }));
				expect(await outcome).toEqual({ value: result });
			} finally {
				connection.dispose();
			}
		});
	});

	it.each([1_000, 5_000, 30_000, 120_000])(
		"keeps every per-op deadline positive and under a %ims cell budget so a stall leaves recovery room",
		cell => {
			const { budgetBound, quickOpMs, actionOpMs } = resolveOpTimeouts(cell);
			expect(budgetBound).toBeLessThan(cell);
			expect(budgetBound).toBeGreaterThanOrEqual(1);
			for (const op of [quickOpMs, actionOpMs]) {
				expect(op).toBeGreaterThanOrEqual(1);
				expect(op).toBeLessThanOrEqual(budgetBound);
			}
		},
	);

	it("caps action/quick ceilings instead of scaling with an inflated cell budget", () => {
		// A 5-minute tool timeout must not let a single click block for ~5 minutes.
		const big = resolveOpTimeouts(300_000);
		const mid = resolveOpTimeouts(60_000);
		expect(big.actionOpMs).toBe(mid.actionOpMs);
		expect(big.quickOpMs).toBe(mid.quickOpMs);
		expect(big.actionOpMs).toBeLessThan(big.budgetBound);
	});
});

describe("browser scroll acknowledgement", () => {
	it("returns after the acknowledgement deadline while the renderer remains stalled", async () => {
		// Fake timers, not a real 1ms deadline: under the Bun test runner a real short-deadline timer wedges the timer
		// queue while the never-settling dispatch stays pending (Bun 1.3.14). The fake clock fires it deterministically.
		await withFakeTimers(async () => {
			const pending = dispatchScroll(() => Promise.withResolvers<void>().promise, 1);
			vi.advanceTimersByTime(1);
			await expect(pending).resolves.toBeUndefined();
		});
	});

	it("preserves wheel dispatch failures received before the acknowledgement deadline", async () => {
		await expect(dispatchScroll(() => Promise.reject(new Error("target closed")), 100)).rejects.toThrow(
			"target closed",
		);
	});

	it("cancels the acknowledgement deadline after a prompt dispatch", async () => {
		await withFakeTimers(async () => {
			const timerCount = vi.getTimerCount();
			await dispatchScroll(() => Promise.resolve());
			expect(vi.getTimerCount()).toBe(timerCount);
		});
	});
});

describe("browser wait-helper timeout resolution", () => {
	const cell = 30_000;
	const { budgetBound, actionOpMs } = resolveOpTimeouts(cell);

	it("uses waitForFunction options before its predicate arguments for budgets and Infinity", async () => {
		const args = ["(n) => n", { timeout: 60_000 }, 7];
		expect(tabCallBudgetSeconds([{ method: "waitForFunction", args }])).toBeGreaterThan(60);
		args[1] = { timeout: Number.POSITIVE_INFINITY };
		const code = renderTabCall([{ method: "waitForFunction", args }]);
		const received = await new Function("tab", `return (async () => { ${code} })()`)({
			waitForFunction: (...values: unknown[]) => values,
		});
		expect(received).toEqual(["(n) => n", { timeout: 0 }, 7]);
	});

	it("rejects frame.waitFor given a function, as frame.waitForSelector does, instead of throwing", async () => {
		const frame = createFrameApi({} as Frame, {} as FrameApiHooks);
		const pending = frame.waitFor((() => true) as never);
		expect(String(await rejectionOf(pending))).toContain("frame.waitFor(fn) waits for a selector string");
	});

	it.each([
		["no explicit timeout defaults to the cell budget bound", undefined, budgetBound],
		["a positive explicit timeout is honored", 5_000, 5_000],
		["an explicit timeout past the cell budget is clamped", 120_000, budgetBound],
		// Crucially, "disable" is still bounded — never the full cell budget.
		["puppeteer's 0 sentinel maps to the largest bounded wait", 0, budgetBound],
		["puppeteer's Infinity sentinel maps to the largest bounded wait", Number.POSITIVE_INFINITY, budgetBound],
		["a garbage (negative) timeout is the default, not the longest wait", -5_000, actionOpMs],
	])("%s", (_name, timeout, expected) => {
		expect(resolveWaitTimeout(cell, timeout)).toBe(expected);
	});

	it("lets a larger tool budget raise the explicit-wait ceiling", () => {
		expect(resolveWaitTimeout(120_000, 90_000)).toBe(90_000);
	});
});

describe("browser wait(predicate) deadline resolution", () => {
	it.each([
		// Default cell (30s): the old 30s predicate default tied the cell timer and lost the race, surfacing the opaque
		// whole-cell timeout instead of the named wait error.
		[30_000, undefined, 29_000],
		[120_000, undefined, 30_000],
		[5_000, undefined, 4_000],
		[30_000, 5_000, 5_000],
		[30_000, 90_000, 29_000],
		[120_000, 90_000, 90_000],
		// Disable sentinels map to the largest bounded deadline, garbage to the default.
		[30_000, 0, 29_000],
		[30_000, Number.POSITIVE_INFINITY, 29_000],
		[30_000, -5, 29_000],
		[30_000, Number.NaN, 29_000],
	])("a %ims cell with timeout %p waits %ims", (cell, timeout, expected) => {
		expect(resolvePredicateTimeout(cell, timeout)).toBe(expected);
	});
});

describe("browser selector guard", () => {
	it.each([
		['button:has-text("Allow all")', /Playwright-only/],
		["div:visible", /not supported/],
		[':text("Login")', /Playwright-only/],
		["p-foo/bar", /Unsupported selector prefix/],
		// Text a role/ selector would otherwise ignore is refused before any op waits on it.
		[
			'role/region[name="billing-worker" exact] >> role/combobox[name="REGION" exact]',
			/role\/ selectors do not chain/,
		],
		["role/button[pressed=true]", /role\/ selectors do not chain/],
		["role/region>>role/combobox", /role\/ selectors do not chain/],
		["role/button.foo", /role\/ selectors do not chain/],
	])("rejects %p", (selector, error) => {
		expect(() => normalizeSelector(selector)).toThrow(error);
	});

	it.each([
		"text/Allow all",
		"aria/Sign in",
		"button.cookie-accept",
		// `:has()` is valid modern CSS and must not be mistaken for Playwright `:has-text()`.
		"div:has(> img)",
		// p-<element> custom elements stay CSS.
		"p-confirmdialog",
		"p-button.primary",
		'role/region[name="billing-worker" exact]',
		"role/button",
	])("passes %p through untouched", selector => {
		expect(normalizeSelector(selector)).toBe(selector);
	});

	it("still rewrites legacy p- prefixes", () => {
		expect(normalizeSelector("p-text/Continue")).toBe("text/Continue");
	});

	it("reads a role/ exact flag written inside the name quotes", () => {
		for (const query of ['button[name="Save exact"]', 'button[name="Save" exact]']) {
			expect(parseRoleSelector(query)).toEqual({ role: "button", name: "save", exact: true });
		}
	});

	it("rejects non-string selectors (handle/number) instead of crashing on .startsWith", () => {
		// Regression: passing the ElementHandle from tab.id()/tab.ref() reached
		// `selector.startsWith(...)` and threw the opaque `A.trim is not a function`.
		const handle = {
			click: async () => {},
			asElement() {
				return this;
			},
		};
		expect(() => normalizeSelector(handle as never)).toThrow(/must be a string; got an element handle/);
		expect(() => normalizeSelector(23 as never)).toThrow(/must be a string; got a number/);
	});
});
