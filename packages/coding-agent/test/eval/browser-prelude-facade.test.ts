import { afterAll, describe, expect, it } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ObservationEntry } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { chromiumAvailable } from "../tools/chromium-probe";

function field(value: unknown, name: string): unknown {
	return value !== null && typeof value === "object" ? Reflect.get(value, name) : undefined;
}

const CONSOLE_RESULT = {
	entries: [{ seq: 1, type: "console", level: "warn", text: "low disk" }],
	nextSeq: 2,
	dropped: 0,
};
const CALL_VALUES: Record<string, unknown> = {
	title: "page title",
	observe: { elements: [{ id: 5, role: "button", name: "Save" }] },
	id: true,
	evaluate: 9,
	console: CONSOLE_RESULT,
	errors: { entries: [], nextSeq: 2, dropped: 0 },
};

/** Canned host responses: `open` displays text, `run` returns 8 for functions, `call` keys on the first chain method. */
function responseFor(parameters: unknown): { text: string; details: Record<string, unknown> } {
	const action = field(parameters, "action");
	if (action === "open") {
		const name = field(parameters, "name");
		return { text: "opened display text", details: { name: typeof name === "string" ? name : "main" } };
	}
	if (action === "run")
		return { text: "", details: { value: typeof field(parameters, "fn") === "string" ? 8 : { ok: true } } };
	if (action === "call") {
		const chain = field(parameters, "chain");
		const method = Array.isArray(chain) ? field(chain[0], "method") : undefined;
		return {
			text: "",
			details: { value: typeof method === "string" ? structuredClone(CALL_VALUES[method]) : undefined },
		};
	}
	return { text: "", details: { name: "main" } };
}

function makeSession(getPreludes?: () => readonly EvalPreludeDefinition[]): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.relay": false,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.outputMaxColumns": 256,
		}),
		...(getPreludes === undefined ? {} : { getEvalPreludes: getPreludes }),
	};
}

/** A session whose browser prelude ships the real facade source but answers through `invoke`. */
function sessionWithInvoke(invoke: EvalPreludeDefinition["invoke"]): ToolSession {
	let definitions: readonly EvalPreludeDefinition[] = [];
	const session = makeSession(() => definitions);
	definitions = [{ ...createBrowserPrelude(session), invoke }];
	return session;
}

/** A real-runtime session that records every bridge call and answers with `responseFor`. */
function recordingSession(): { session: ToolSession; calls: unknown[] } {
	const calls: unknown[] = [];
	const session = sessionWithInvoke(async parameters => {
		calls.push(parameters);
		const { text, details } = responseFor(parameters);
		return { content: text.length > 0 ? [{ type: "text", text }] : [], details };
	});
	return { session, calls };
}

/** The shipped JS facade in a bare VM context with a recording bridge. */
function recordingFacade() {
	const calls: unknown[] = [];
	const displays: unknown[] = [];
	const context = createContext({
		__omp_log__: (_level: string, value: unknown) => displays.push(value),
		__omp_prelude__: async (name: string, parameters: unknown) => {
			expect(name).toBe("browser");
			calls.push(parameters);
			return responseFor(parameters);
		},
	});
	runInContext(createBrowserPrelude(makeSession()).javascript, context);
	return { calls, displays, context };
}

const runJs = (session: ToolSession, code: string, sessionId = `browser-facade-${crypto.randomUUID()}`) =>
	executeJs(code, { cwd: process.cwd(), sessionId, session });

afterAll(async () => {
	await Promise.all([disposeAllVmContexts(), disposeAllKernelSessions()]);
});

describe("browser JavaScript facade", () => {
	it("builds handles, chains, markers, and direct values against the shipped VM prelude", async () => {
		const { calls, displays, context } = recordingFacade();
		const run = (code: string) => runInContext(code, context);

		expect(
			await run(
				'(async () => { globalThis.tab = await browser.open({ name: "docs", url: "https://example.test", action: "close" }); return tab.name; })()',
			),
		).toBe("docs");
		expect(await run("tab.title()")).toBe("page title");
		expect(await run("tab.observe()")).toEqual(CALL_VALUES.observe);
		expect(await run('tab.id(5).fill("Ada", undefined)')).toBe(true);
		expect(await run('tab.evaluate(value => value.length, "save", /save/i, undefined)')).toBe(9);
		expect(await run("tab.run((_scope, count) => count + 1, { args: [7], timeout: 2 })")).toBe(8);
		expect(await run('tab.run("return { ok: true };")')).toEqual({ ok: true });
		expect(await run('browser.tab("other").title()')).toBe("page title");
		await run('browser.close({ name: "docs", action: "run" })');

		expect(displays).toEqual(["opened display text"]);
		expect(run("browser.run")).toBeUndefined();
		expect(run("Object.isFrozen(browser) && Object.isFrozen(tab) && Object.isFrozen(tab.id(5))")).toBe(true);
		expect(() => run('browser.tab("")')).toThrow("browser.tab() expects a tab name");
		expect(() => run("tab.evaluate(Math.max)")).toThrow(
			"tab helper argument cannot serialize a native or bound function; pass an arrow or function expression",
		);
		expect(calls).toEqual([
			{ action: "open", name: "docs", url: "https://example.test" },
			{ action: "call", name: "docs", chain: [{ method: "title", args: [] }] },
			{ action: "call", name: "docs", chain: [{ method: "observe", args: [] }] },
			{
				action: "call",
				name: "docs",
				chain: [
					{ method: "id", args: [5] },
					{ method: "fill", args: ["Ada"] },
				],
			},
			{
				action: "call",
				name: "docs",
				chain: [
					{
						method: "evaluate",
						args: [{ __omp_fn: "value => value.length" }, "save", { __omp_re: { source: "save", flags: "i" } }],
					},
				],
			},
			{ action: "run", name: "docs", fn: "(_scope, count) => count + 1", args: [7], timeout: 2 },
			{ action: "run", name: "docs", code: "return { ok: true };" },
			{ action: "call", name: "other", chain: [{ method: "title", args: [] }] },
			{ action: "close", name: "docs" },
		]);
	});

	it.each([
		["browser.open(null)", "browser.open() expects an options object"],
		[
			'browser.open("https://example.test", { viewport: { width: 1280, height: 900 } })',
			"browser.open({ url, name })",
		],
		["tab.run({ code: 'return 1' })", "tab.run() expects a function or code string"],
		[
			"tab.run(Math.max)",
			"tab.run() cannot serialize a native or bound function; pass an arrow or function expression",
		],
		[
			'tab.run(async (_scope, url) => url, { args: { url: "https://example.test" } })',
			"tab.run() args must be an array of the function's arguments after its scope",
		],
		['tab.run("return 1;", { args: [1] })', "tab.run() passes args only to a function; a code string receives none"],
		[
			'tab.run(async (_scope, url) => url, ["https://example.test"])',
			"pass the function's arguments as { args: [...] }",
		],
		["(await tab.console()).slice(-20)", "tab.console() returns { entries, nextSeq, dropped }, not an array"],
		["(await tab.console()).pop()", "tab.console() returns { entries, nextSeq, dropped }, not an array"],
		["(await tab.console()).length", "tab.console() returns { entries, nextSeq, dropped }, not an array"],
		["[...(await tab.console())]", "tab.console() returns { entries, nextSeq, dropped }, not an array"],
		["(await tab.console()).map(entry => entry.text)", "read its entries: (await tab.console()).entries.map()"],
		["(await tab.errors()).slice(0, 5)", "tab.errors() returns { entries, nextSeq, dropped }, not an array"],
		["tab.wait(1500)", "await Bun.sleep(ms)"],
		[
			'tab.wait({ loadState: "networkidle", timeout: 15000 }).catch(() => {})',
			"tab.wait() does not exist; pause with await Bun.sleep(ms); wait for the page with tab.waitFor(selector)",
		],
		['tab.waitForURL("**/done")', "did you mean tab.waitForUrl(pattern)?"],
		["tab.setExtraHTTPHeaders({ a: 'b' })", "did you mean tab.emulate({ headers })?"],
	])("refuses a misuse with a hint before anything runs: %s", async (code, message) => {
		const { calls, context } = recordingFacade();
		runInContext('globalThis.tab = browser.tab("docs");', context);
		await expect(runInContext(`(async () => ${code})()`, context)).rejects.toThrow(message);
		// Only the console/errors reads themselves reach the host.
		expect(calls.every(call => /"method":"(console|errors)"/.test(JSON.stringify(call)))).toBe(true);
	});

	it.each(['tab.run(async () => 1, "fast")', 'tab.run("return 1;", [1])', "browser.open(42)"])(
		"keeps the wrapping hint off non-matching misuse: %s",
		async code => {
			const { calls, context } = recordingFacade();
			runInContext('globalThis.tab = browser.tab("docs");', context);
			const message = await runInContext(`(async () => ${code})()`, context).catch((error: Error) => error.message);
			expect(message).toMatch(/expects an options object/);
			expect(message).not.toMatch(/\{ (args|url)/);
			expect(calls).toEqual([]);
		},
	);

	it("still runs empty or null run args and keeps console() data readable", async () => {
		const { calls, context } = recordingFacade();
		const run = (code: string) => runInContext(`(async () => ${code})()`, context);
		runInContext('globalThis.tab = browser.tab("docs");', context);

		expect(await run('tab.run("return 1;", { args: [] })')).toEqual({ ok: true });
		expect(await run("tab.run(async () => 1, { args: null })")).toBe(8);
		expect(calls).toEqual([
			{ name: "docs", code: "return 1;", action: "run" },
			{ name: "docs", fn: "async () => 1", args: [], action: "run" },
		]);
		expect(await run("(await tab.console()).entries.map(entry => entry.text)")).toEqual(["low disk"]);
		expect(runInContext("Object.keys(tab).includes('wait')", context)).toBe(false);
		// The members it adds stay out of JSON: the result serialises as the host sent it.
		expect(JSON.parse(await run("JSON.stringify(await tab.console())"))).toEqual(CONSOLE_RESULT);
	});
});

describe("browser facade in real Eval runtimes", () => {
	it("says where page code runs when the cell's own code reaches for a page global", async () => {
		const result = await runJs(
			makeSession(() => []),
			"const title = document.title;",
		);
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("ReferenceError: document is not defined");
		expect(result.output).toContain("run page code in a browser tab with tab.evaluate(() => …)");
	});

	it("unwraps values, displays host text, and preserves JavaScript helper chains", async () => {
		const { session, calls } = recordingSession();
		const result = await runJs(
			session,
			[
				'const tab = await browser.open({ name: "real-js" });',
				"print(await tab.title());",
				"print(JSON.stringify(await tab.observe()));",
				'print(await tab.id(5).fill("Grace"));',
				'print(await tab.evaluate(value => value.length, "abc", /a/i));',
				"print(await tab.run((_scope, count) => count + 1, { args: [7] }));",
				"print(JSON.stringify(await tab.console()));",
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		expect(result.output.trim().split("\n")).toEqual([
			"opened display text",
			"page title",
			'{"elements":[{"id":5,"role":"button","name":"Save"}]}',
			"true",
			"9",
			"8",
			JSON.stringify(CONSOLE_RESULT),
		]);
		expect(calls).toContainEqual({
			action: "call",
			name: "real-js",
			chain: [
				{
					method: "evaluate",
					args: [{ __omp_fn: "value => value.length" }, "abc", { __omp_re: { source: "a", flags: "i" } }],
				},
			],
		});
		expect(calls).toContainEqual({
			action: "call",
			name: "real-js",
			chain: [
				{ method: "id", args: [5] },
				{ method: "fill", args: ["Grace"] },
			],
		});
	});

	it("prints every observed element, one line each, and keeps the observation's data for code", async () => {
		const elements: ObservationEntry[] = Array.from({ length: 150 }, (_, index) => ({
			id: index + 1,
			role: "button",
			name: `Item ${index + 1}`,
			value: undefined,
			description: undefined,
			keyshortcuts: undefined,
			states: [],
		}));
		elements[1] = {
			id: 2,
			role: "textbox",
			name: 'Two\nlines "quoted"',
			value: "Ada",
			description: "Full name",
			keyshortcuts: "Alt+N",
			states: ["focused", "required"],
		};
		elements[2] = { ...elements[2], value: 0 };
		elements[3] = { ...elements[3], role: "menu item" };
		const observation = {
			url: "https://example.test/list",
			title: "List",
			viewport: { width: 800, height: 600 },
			scroll: { x: 0, y: 40, width: 800, height: 600, scrollWidth: 800, scrollHeight: 4000 },
			elements,
		};
		let runValue: unknown = observation;
		const session = sessionWithInvoke(async parameters => {
			const action = field(parameters, "action");
			if (action === "open") return { content: [], details: { name: "many" } };
			return { content: [], details: { value: structuredClone(action === "run" ? runValue : observation) } };
		});
		const sessionId = `browser-facade-observe-${crypto.randomUUID()}`;
		const run = async (code: string) => {
			const result = await runJs(session, code, sessionId);
			expect(result.exitCode).toBe(0);
			return result.output.trimEnd();
		};
		const runLines = async (code: string) => (await run(code)).split("\n");
		await run('globalThis.tab = await browser.open({ name: "many" });');

		const lines = [
			'url: "https://example.test/list"',
			'title: "List"',
			"viewport: { width: 800, height: 600 }",
			"scroll: { x: 0, y: 40, width: 800, height: 600, scrollWidth: 800, scrollHeight: 4000 }",
			"elements (150; tab.id(n) acts on [n]):",
			'[1] button "Item 1"',
			'[2] textbox focused required "Two\\nlines \\"quoted\\"" value="Ada" description="Full name" keyshortcuts="Alt+N"',
			'[3] button "Item 3" value=0',
			'[4] "menu item" "Item 4"',
			...elements.slice(4).map(element => `[${element.id}] button "${element.name}"`),
		];
		const elementLines = lines.slice(5);
		const single = await runJs(session, "print(await tab.observe());", sessionId);
		expect(single.output).toBe(`${lines.join("\n")}\n`);
		expect(await runLines("await tab.observe()")).toEqual(lines);
		expect(await runLines("print((await tab.observe()).elements);")).toEqual(elementLines);
		expect(await run("print(await tab.run(async ({ tab }) => tab.observe()));")).toBe(lines.join("\n"));
		expect(await runLines('print(await tab.observe(), "done");')).toEqual([...lines, " done"]);
		expect(await runLines('print((await tab.observe()).elements, "done");')).toEqual([...elementLines, " done"]);
		const expectedJson = JSON.stringify(JSON.stringify(observation));
		expect(
			JSON.parse(
				await run(
					`const o = await tab.observe(); print(JSON.stringify({ same: JSON.stringify(o) === ${expectedJson}, keys: Object.keys(o), element: Object.keys(o.elements[0]), length: o.elements.length }));`,
				),
			),
		).toEqual({
			same: true,
			keys: ["url", "title", "viewport", "scroll", "elements"],
			element: ["id", "role", "name", "value", "description", "keyshortcuts", "states"],
			length: 150,
		});
		const nested = ["{", "  o: Observation {", ...lines.map(line => `    ${line}`), "  },", "  n: 1", "}"];
		expect(await runLines("print({ o: await tab.observe(), n: 1 });")).toEqual(nested);
		expect(
			await runLines(
				'print(require("node:util").inspect({ o: await tab.observe(), n: 1 }, { depth: null, breakLength: 120 }));',
			),
		).toEqual(nested);
		expect(await runLines("print([(await tab.observe()).elements]);")).toEqual([
			"[",
			"  [",
			...elementLines.map(line => `    ${line}`),
			"  ]",
			"]",
		]);
		expect(await run("const p = await tab.observe(); delete p.elements; print(p);")).toContain(
			"url: 'https://example.test/list'",
		);
		runValue = { elements: [{ href: "https://example.test/link" }], count: 1 };
		const ordinary = await run(
			'const value = await tab.run(() => ({ elements: [], count: 1 })); print(value); print(Object.hasOwn(value, Symbol.for("nodejs.util.inspect.custom")), Object.hasOwn(value.elements, Symbol.for("nodejs.util.inspect.custom")));',
		);
		expect(ordinary).toContain("href:");
		expect(ordinary).not.toContain("tab.id");
		expect(ordinary).toEndWith("false false");
	});

	it("keeps an element's states on a line the column cap cuts", async () => {
		const elements: ObservationEntry[] = [
			{ id: 1, role: "checkbox", name: "Short", states: ["checked=true"] },
			{ id: 2, role: "checkbox", name: "x".repeat(2000), states: ["checked=false"] },
			{ id: 3, role: "textbox", name: "漢".repeat(210), value: "字".repeat(210), states: ["required", "multiline"] },
		];
		const session = sessionWithInvoke(async parameters => ({
			content: [],
			details: field(parameters, "action") === "open" ? { name: "long" } : { value: { elements } },
		}));
		const sessionId = `browser-facade-long-${crypto.randomUUID()}`;
		await runJs(session, 'globalThis.tab = await browser.open({ name: "long" });', sessionId);
		// The session cuts lines at 256 bytes; each line's prefix up to its states fits.
		const printed = (await runJs(session, "print((await tab.observe()).elements);", sessionId)).output.split("\n");
		expect(printed[0]).toBe('[1] checkbox checked=true "Short"');
		expect(printed[1]).toStartWith('[2] checkbox checked=false "xxx');
		expect(printed[2]).toStartWith('[3] textbox required multiline "漢漢漢');
		expect(printed[1]).toEndWith("…");
	});

	const ran = '{ enumerable: true, configurable: true, get() { globalThis.ran++; throw new Error("ran"); } }';
	const throwing = "() => { globalThis.ran++; throw new Error('ran'); }";
	it.each([
		["annotation", "o.elements[0].extra = 1n", "extra: 1n"],
		["cycle", "o.self = o", "[Circular"],
		["getter annotation", `Object.defineProperty(o, "extra", ${ran})`, "extra: [Getter]"],
		["getter field", `Object.defineProperty(o.elements[0], "name", ${ran})`, "name: [Getter]"],
		["getter elements", `Object.defineProperty(o, "elements", ${ran})`, "elements: [Getter]"],
		["Symbol state", 'o.elements[0].states.push(Symbol("busy"))', "Symbol(busy)"],
		["getter slot", `Object.defineProperty(o.elements, 0, ${ran})`, "[Getter]"],
		["Proxy element", `o.elements[0] = new Proxy({}, { ownKeys: ${throwing} })`, "id: 150"],
		["assigned field", 'o.elements[0].name = "Renamed"', "name: 'Renamed'"],
		["swapped prototype", `Object.setPrototypeOf(o.elements[0].states, { join: ${throwing} })`, "id: 150"],
		["edited prototype", `Object.getPrototypeOf(o.elements[0].states).join = ${throwing}`, "id: 150"],
		["hidden field", 'Object.defineProperty(o.elements[0], "id", { enumerable: false })', "id: 150"],
	])(
		"prints an edited observation through plain inspect, whole, running none of its code: %s",
		async (name, edit, expected) => {
			const elements = Array.from({ length: 150 }, (_, index) => ({ id: index + 1, role: "button", states: [] }));
			const session = sessionWithInvoke(async parameters => ({
				content: [],
				details: field(parameters, "action") === "open" ? { name: "edited" } : { value: { url: "u", elements } },
			}));
			// util.inspect is the call under test; `print` adds its own JSON view, which reads the value separately.
			const result = await runJs(
				session,
				`globalThis.ran = 0; const { inspect } = require("node:util"); const tab = await browser.open({ name: "edited" }); const o = await tab.observe(); const prototype = Object.getPrototypeOf(o.elements[0].states); const join = Object.getOwnPropertyDescriptor(prototype, "join"); let text; try { ${edit}; text = inspect(o, { depth: 6, breakLength: 120 }); } finally { Object.defineProperty(prototype, "join", join); } print(text); print(inspect(Object.getOwnPropertyDescriptor(o, "elements").value ?? null, { depth: 6 })); print("ids:", text.match(/\\bid: \\d+/g)?.length ?? 0, "ran:", globalThis.ran);`,
			);
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain(expected);
			expect(result.output).not.toContain("more items");
			expect(result.output).toMatch(name === "getter elements" ? /ids: 0 ran: 0/ : /ids: 1(49|50) ran: 0/);
		},
	);

	it("unwraps values, prints host text, and preserves Python helper chains and options in a real kernel", async () => {
		const { session, calls } = recordingSession();
		const result = await executePython(
			[
				"import re",
				'tab = await browser.open(name="real-py")',
				"print(await tab.title())",
				'print((await tab.observe())["elements"][0]["role"])',
				'print(await tab.id(5).fill("Ada"))',
				'print(await tab.evaluate("abc", matcher=re.compile("a", re.I)))',
				'print(await tab.run("return 42;", timeout=2))',
				// #16618: an explicit None before keyword options keeps its argument slot.
				"await tab.ariaSnapshot(None, interactive=True)",
				'await tab.extract(None, selector="main")',
				"await tab.ariaSnapshot(None)",
				"await tab.close()",
				// #8246: open timeout and persist travel side by side.
				'opts = await browser.open(name="py-opts", timeout=7, persist=True)',
			].join("\n"),
			{
				cwd: process.cwd(),
				sessionId: `browser-facade-py-${crypto.randomUUID()}`,
				toolSession: session,
				kernelMode: "per-call",
			},
		);

		expect(result.exitCode).toBe(0);
		expect(result.output.trim().split("\n")).toEqual([
			"opened display text",
			"page title",
			"button",
			"True",
			"9",
			"{'ok': True}",
			"opened display text",
		]);
		const chains = calls.flatMap(call => (field(call, "action") === "call" ? [field(call, "chain")] : []));
		expect(chains.slice(2)).toEqual([
			[
				{ method: "id", args: [5] },
				{ method: "fill", args: ["Ada"] },
			],
			[{ method: "evaluate", args: ["abc", { matcher: { __omp_re: { source: "a", flags: "i" } } }] }],
			[{ method: "ariaSnapshot", args: [null, { interactive: true }] }],
			[{ method: "extract", args: [null, { selector: "main" }] }],
			[{ method: "ariaSnapshot", args: [] }],
		]);
		expect(calls).toContainEqual({ action: "run", name: "real-py", code: "return 42;", timeout: 2 });
		expect(calls).toContainEqual({ action: "open", name: "real-py" });
		expect(calls).toContainEqual({ action: "open", name: "py-opts", timeout: 7, persist: true });
	});

	it("keeps text a cell enters out of the status events the session keeps", async () => {
		const { session } = recordingSession();
		const secret = "sentinel-password-4f9Q";
		const pin = 482913;
		const result = await runJs(
			session,
			[
				'const tab = await browser.open({ name: "status-js" });',
				`const secret = ${JSON.stringify(secret)};`,
				'await tab.fill("#password", secret);',
				`await tab.type("#otp", ${pin}, { delay: 5 });`,
				"await tab.id(5).fill(secret);",
				'await tab.frame("#login").fill("#password", secret);',
				"await tab.clipboardWrite(secret);",
				"await tab.handleDialog({ accept: true, text: secret });",
				'await tab.click("#submit");',
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		const details = (result.displayOutputs ?? []).flatMap(output =>
			output.type === "status" ? [String(field(output.event, "detail"))] : [],
		);
		expect(details.join("\n")).not.toContain(secret);
		expect(details.join("\n")).not.toContain(String(pin));
		expect(details).toContain('status-js.fill("#password", <hidden>)');
		expect(details).toContain('status-js.click("#submit")');

		// Python passes keyword arguments as a trailing object.
		expect(
			createBrowserPrelude(session).status?.(
				{ action: "call", name: "py", chain: [{ method: "fill", args: ["#password", { value: secret }] }] },
				{ content: [] },
			),
		).toBe('py.fill("#password", <hidden>)');
	});
});

const CHROMIUM_AVAILABLE = await chromiumAvailable();

describe("browser facade Chromium helper E2E", () => {
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"drives a real page through direct helpers, handles, waits, and function and code runs",
		async () => {
			const name = `facade-e2e-${crypto.randomUUID()}`;
			const session = makeSession();
			const prelude = createBrowserPrelude(session);
			const displayed: unknown[] = [];
			const html =
				'<!doctype html><title>Ready</title><button id="go" onclick="document.title = \'Clicked\'">Go</button><input aria-label="Name">';
			const context = createContext({
				__name__: name,
				__url__: `data:text/html,${encodeURIComponent(html)}`,
				__omp_log__: (_level: string, value: unknown) => displayed.push(value),
				__omp_prelude__: async (_preludeName: string, parameters: unknown) => {
					const result = await prelude.invoke(parameters, {
						session,
						toolCallId: `browser-e2e-${crypto.randomUUID()}`,
					});
					const text = result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
					return { text, details: result.details };
				},
			});
			runInContext(prelude.javascript, context);
			const run = (code: string) => runInContext(code, context);

			try {
				await run("(async () => { globalThis.tab = await browser.open({ name: __name__, url: __url__ }); })()");
				await run('tab.click("text/Go")');
				expect(await run("tab.title()")).toBe("Clicked");
				expect(await run("tab.run((_scope, value) => value + 1, { args: [7] })")).toBe(8);
				expect(await run("tab.run('print(\"worker print text\"); return { value: 3 };')")).toEqual({ value: 3 });
				expect(displayed).toContain("worker print text");

				const buttonId = await run(
					'(async () => (await tab.observe()).elements.find(element => element.name === "Go").id)()',
				);
				expect(typeof buttonId).toBe("number");
				expect(await run(`tab.id(${buttonId}).isVisible()`)).toBe(true);
				expect(await run(`tab.id(${buttonId}).evaluate("element => element.textContent")`)).toBe("Go");
				expect(await run('tab.waitFor("text/Go")')).toBe(true);
				// Python `ariaSnapshot(None, interactive=True)` arrives as a null selector plus options (issue #16618).
				expect(await run("tab.ariaSnapshot(null, { interactive: true })")).toContain('button "Go"');
			} finally {
				await prelude
					.invoke({ action: "close", name }, { session, toolCallId: `browser-e2e-cleanup-${crypto.randomUUID()}` })
					.catch(() => undefined);
			}
		},
		30_000,
	);
});
