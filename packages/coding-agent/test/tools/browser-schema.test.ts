import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { resolveWaitTimeout } from "@oh-my-pi/pi-coding-agent/tools/browser/op-timeouts";
import { cfgBrowserEnabled } from "@oh-my-pi/pi-coding-agent/tools/browser/settings";
import { renderTabCall } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-call";
import * as supervisor from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";

afterEach(() => {
	vi.restoreAllMocks();
});

function makeSession(settings = Settings.isolated({ "browser.enabled": true })): ToolSession {
	return { cwd: "/tmp/test", hasUI: true, getSessionFile: () => null, getSessionSpawns: () => "*", settings };
}

/** Invokes a fresh prelude over a fresh session. */
function invoke(parameters: unknown, cellTimeoutMs?: number) {
	const session = makeSession();
	return createBrowserPrelude(session).invoke(parameters, { session, toolCallId: "browser-schema", cellTimeoutMs });
}

/** Captures the budget each dispatched run gets instead of running it. */
function captureBudgets(): number[] {
	const budgets: number[] = [];
	spyOn(supervisor, "runInTab").mockImplementation(async (_name, opts) => {
		budgets.push(opts.timeoutMs);
		return { displays: [], returnValue: true, screenshots: [] };
	});
	return budgets;
}

describe("browser prelude", () => {
	it("tracks the live browser capability setting", () => {
		const settings = Settings.isolated();
		cfgBrowserEnabled.set(settings, false);
		const prelude = createBrowserPrelude(makeSession(settings));
		expect(prelude.enabled?.()).toBe(false);
		cfgBrowserEnabled.set(settings, true);
		expect(prelude.enabled?.()).toBe(true);
	});

	it("validates host arguments before dispatch", async () => {
		const exactlyOne = "Action 'run' requires exactly one of 'code' or 'fn'.";
		for (const [parameters, error] of [
			[{ action: "run", name: "x", code: 42 }, /browser received invalid arguments/],
			[{ action: "run", name: "x" }, exactlyOne],
			[{ action: "run", name: "x", code: "return 1", fn: "() => 1" }, exactlyOne],
			[{ action: "run", name: "x", code: "   " }, exactlyOne],
			[{ action: "call", name: "x", chain: [] }, "Action 'call' requires a non-empty 'chain'."],
			...[
				{ init_scripts: ["valid", 1] },
				{ downloads: false },
				{ user_agent: 1 },
				{ insecure: "yes" },
				{ headed: "yes" },
			].map(invalid => [{ action: "open", ...invalid }, /browser received invalid arguments/] as const),
		] as const) {
			await expect(invoke(parameters)).rejects.toThrow(error);
		}
	});

	it("closes through the real host for an absent named tab", async () => {
		const result = await invoke({ action: "close", name: `missing-${crypto.randomUUID()}` });
		expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(/^No tab named "missing-/) }]);
	});

	it("names the JavaScript and Python calls that open a tab when a helper runs on one that is not open", async () => {
		const name = `missing-${crypto.randomUUID()}`;
		const message = await invoke({ action: "call", name, chain: [{ method: "title", args: [] }] }).then(
			() => "",
			(error: Error) => error.message,
		);
		expect(message).toContain(`await browser.open({ name: "${name}" })`);
		expect(message).toContain(`await browser.open(name="${name}")`);
		expect(message).not.toContain("action:");
	});

	it("gives a run or direct call without its own timeout the eval cell's timeout", async () => {
		const budgets = captureBudgets();
		const budget = async (parameters: Record<string, unknown>, cellTimeoutMs: number | undefined) => {
			await invoke({ name: "docs", ...parameters }, cellTimeoutMs);
			return budgets.at(-1)!;
		};
		const evaluate = { action: "call", chain: [{ method: "evaluate", args: ["window.__sweep()"] }] };
		const wait = { action: "call", chain: [{ method: "waitForSelector", args: ["#done", { timeout: 50_000 }] }] };

		// A `tab.evaluate(…)` in a cell with `timeout: 300` used to run out at 30 s.
		expect(await budget(evaluate, 300_000)).toBe(300_000);
		expect(await budget({ action: "run", code: "return 1;" }, 120_000)).toBe(120_000);
		// A cell without a timeout gets the tool's maximum; a call from no cell keeps the default.
		expect(await budget(evaluate, 0)).toBe(300_000);
		expect(await budget(evaluate, undefined)).toBe(30_000);
		// The call's own timeout wins, the larger of the cell's and a wait's applies, and a shorter cell keeps the default.
		expect(await budget({ action: "run", code: "return 1;", timeout: 10 }, 120_000)).toBe(10_000);
		expect(await budget(wait, 120_000)).toBe(120_000);
		expect(await budget(wait, 10_000)).toBe(51_000);
		expect(await budget(evaluate, 10_000)).toBe(30_000);
		// Eval's `tab.waitForSelector(sel, { timeout: 50000 })` from no cell used to stop at 29000ms (#17617).
		expect(resolveWaitTimeout(await budget(wait, undefined), 50_000)).toBe(50_000);
		// Closing keeps its own budget.
		const release = spyOn(supervisor, "releaseTab").mockResolvedValue(true);
		await budget({ action: "close" }, 300_000);
		expect(release).toHaveBeenCalledWith("docs", expect.objectContaining({ kill: false, timeoutMs: 30_000 }));
	});

	it("preserves an infinite wait's bounded timeout through the rendered browser call", async () => {
		let actualWaitMs: number | undefined;
		spyOn(supervisor, "runInTab").mockImplementation(async (_name, opts) => {
			const tab = {
				waitForSelector: (_selector: string, options: { timeout: number }): object => {
					actualWaitMs = resolveWaitTimeout(opts.timeoutMs, options.timeout);
					return {};
				},
			};
			const code = opts.callChain ? renderTabCall(opts.callChain) : opts.code;
			const returnValue = await runInContext(`(async () => { ${code} })()`, createContext({ tab }));
			return { displays: [], returnValue, screenshots: [] };
		});
		await invoke({
			action: "call",
			name: "docs",
			chain: [{ method: "waitForSelector", args: ["#closed", { timeout: Infinity }] }],
		});
		expect(actualWaitMs).toBe(299_000);
	});

	it("owns actions and exposes tab handles instead of browser.run", async () => {
		const calls: unknown[] = [];
		const displayed: unknown[] = [];
		const context = createContext({
			__omp_log__: (_level: string, value: unknown) => displayed.push(value),
			__omp_prelude__: async (name: string, parameters: unknown) => {
				calls.push({ name, parameters });
				if (parameters === null || typeof parameters !== "object") return { text: "", details: {} };
				const action = Reflect.get(parameters, "action");
				const tabName = Reflect.get(parameters, "name");
				return {
					text: action === "open" ? "Opened tab" : "",
					details: {
						name: typeof tabName === "string" ? tabName : "main",
						value: action === "call" ? "page title" : undefined,
					},
				};
			},
		});
		runInContext(createBrowserPrelude(makeSession()).javascript, context);
		const browser = runInContext("browser", context);

		const tab = await browser.open({ action: "close", name: "docs", url: "https://example.com" });
		expect(tab.name).toBe("docs");
		expect(String(tab)).toBe("<tab docs>");
		expect(String(tab.id(5))).toBe("<element tab.id(5) on docs>");
		expect(await tab.title()).toBe("page title");
		expect(browser.run).toBeUndefined();
		await browser.close({ action: "run", all: true });
		await expect(browser.open(null)).rejects.toThrow(/expects an options object/);
		expect(displayed).toEqual(["Opened tab"]);
		expect(calls).toEqual(
			[
				{ action: "open", name: "docs", url: "https://example.com" },
				{ action: "call", name: "docs", chain: [{ method: "title", args: [] }] },
				{ action: "close", all: true },
			].map(parameters => ({ name: "browser", parameters })),
		);
	});
});
