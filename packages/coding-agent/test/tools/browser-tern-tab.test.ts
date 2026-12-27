import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { RunOutput } from "@oh-my-pi/pi-coding-agent/tools/browser/run-output";
import type { ScreenshotResult } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	TernElementHandle,
	type TernOpenOptions,
	TernTab,
	userSourceFunction,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tern/tern-tab";
import { parseTernSelector } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/selectors";
import { TernError, TernSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/wire";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { type FakeAnswer, type FakeDaemon, startFakeDaemon } from "./tern-fake-daemon";

interface FakePage {
	/** Event batches the `events` op hands out, one per poll. */
	eventBatches: Array<Array<Record<string, unknown>>>;
	/** Kit method stubs (isolated-world `__ompTernKit` calls). */
	kit: Record<string, (args: unknown[]) => unknown>;
	/** Which `events` answer (0-based) first reports the PiP's initial about:blank load (default 0). */
	blankLoadPoll?: number;
	/** Which `events` answer reports that the host dropped events before it. */
	droppedPoll?: number;
	/** What `state` says of the load (default: still loading). */
	loading?: () => boolean;
	/** The ops the host's welcome lists. */
	ops?: string[];
}

/** The events of the initial about:blank load every PiP makes after `open`. */
const BLANK_LOAD = [
	{ type: "committed", url: "about:blank" },
	{ type: "loaded", url: "about:blank" },
];

let daemon: FakeDaemon | undefined;
let client: TernSocketClient | undefined;

afterEach(async () => {
	client?.close();
	client = undefined;
	await daemon?.close();
	daemon = undefined;
});

const URL = "https://example.test/";
const VIEWPORT = { width: 800, height: 600 };
const OPEN = { ok: { block: 7, url: "about:blank" } };
const empty = { ok: {} };

function blankLoad() {
	return { ok: { events: BLANK_LOAD.map((event, index) => ({ seq: index + 1, ...event })), next: 2, dropped: 0 } };
}

async function startPage({
	eventBatches = [],
	kit = {},
	blankLoadPoll = 0,
	droppedPoll,
	loading = () => true,
	ops,
}: Partial<FakePage> = {}): Promise<FakeDaemon> {
	let seq = 0;
	let polls = 0;
	const answer = (op: Record<string, unknown>): FakeAnswer => {
		switch (op.op) {
			case "open":
				return OPEN;
			case "events": {
				const batch = eventBatches.shift() ?? [];
				const dropped = polls === droppedPoll ? 1 : 0;
				if (polls++ === blankLoadPoll) batch.unshift(...BLANK_LOAD);
				return { ok: { events: batch.map(event => ({ seq: ++seq, ...event })), next: seq, dropped } };
			}
			case "state":
				return {
					ok: {
						url: "https://example.test/",
						title: "Example",
						loading: loading(),
						back: false,
						forward: false,
						width: 800,
						height: 600,
					},
				};
			case "eval": {
				const args = Array.isArray(op.args) ? op.args : [];
				if (String(op.function).includes("__ompTernKit") && typeof args[0] === "string") {
					const stub = kit[args[0]];
					if (!stub) return { error: { kind: "js", message: `Error: kit method ${args[0]} not stubbed` } };
					return { ok: { value: { value: stub(Array.isArray(args[1]) ? args[1] : []) } } };
				}
				return { ok: {} };
			}
			default:
				return empty;
		}
	};
	daemon = await startFakeDaemon(answer, ops && { welcome: { ops } });
	return daemon;
}

/** A `message` event carrying one page-capture report. */
function capture(message: Record<string, unknown>): Record<string, unknown> {
	return {
		type: "message",
		world: "page",
		main: true,
		url: "https://example.test/",
		body: JSON.stringify({ omp: "tern", ts: 1, ...message }),
	};
}

function opsOf(fake: FakeDaemon): string[] {
	return fake.requests.map(request => String(request.op.op));
}

/** Opens a tab and, with `url`, makes its first navigation within the same budget. */
async function openTab(
	fake: FakeDaemon,
	{ url, ...extra }: Partial<TernOpenOptions> & { url?: string } = {},
): Promise<TernTab> {
	client = new TernSocketClient({ socketPath: fake.socketPath });
	const tab = await TernTab.open(client, {
		name: "main",
		pane: 3,
		viewport: VIEWPORT,
		timeoutMs: 5_000,
		allowedDomains: ["example.test"],
		...extra,
	});
	if (url) await tab.goto(url, { timeoutMs: extra.timeoutMs ?? 5_000 });
	return tab;
}

function beginRun(tab: TernTab, timeoutMs = 5_000, cwd = os.tmpdir()) {
	const output = new RunOutput();
	const screenshots: ScreenshotResult[] = [];
	tab.setRunContext({
		timeoutMs,
		deadline: Date.now() + timeoutMs,
		signal: new AbortController().signal,
		session: { cwd },
		output,
		screenshots,
	});
	return { output, screenshots };
}

describe("TernTab", () => {
	it("configures the PiP before its first navigation and resolves on that navigation's own load", async () => {
		// Tern reports the initial about:blank load only in its third events answer: a goto sent
		// before it would take that late `loaded` for its own and resolve before the page loads.
		const page: FakePage = {
			blankLoadPoll: 2,
			eventBatches: [
				[],
				[],
				[],
				[],
				[{ type: "committed", url: "https://example.test/" }],
				[{ type: "loaded", url: "https://example.test/" }],
			],
			kit: {},
		};
		const fake = await startPage(page);
		const tab = await openTab(fake, { url: "https://example.test/", dialogs: "accept" });
		const ops = opsOf(fake);
		expect(fake.requests[0]!.op).toMatchObject({ op: "open", owner: 3, url: "about:blank", width: 800, height: 600 });
		expect(fake.requests.find(request => request.op.op === "dialogs")!.op).toMatchObject({
			block: 7,
			policy: "accept",
		});
		expect(fake.requests.find(request => request.op.op === "allow")!.op).toMatchObject({ hosts: ["example.test"] });
		const scripts = ops.indexOf("scripts");
		const gotoAt = ops.indexOf("goto");
		expect(scripts).toBeGreaterThan(0);
		expect(gotoAt).toBeGreaterThan(scripts);
		// open resolved only once Tern reported the document's own `loaded`.
		expect(page.eventBatches).toEqual([]);
		expect(tab.url()).toBe("https://example.test/");
	});

	it.each(["about:blank", "https://example.test/"])(
		"does not take an about:blank load reported after the first goto for that navigation (state at %s)",
		async stateUrl => {
			// Tern reported the blank page's load before the goto and again after it, then never
			// loaded the address (its `state` names either page, settled): the open must not return
			// as if the page had arrived.
			let seq = 0;
			let goto = false;
			let afterGoto = 0;
			const fake = await startFakeDaemon((op): FakeAnswer => {
				if (op.op === "open") return OPEN;
				if (op.op === "goto") goto = true;
				if (op.op === "state") return { ok: { url: stateUrl, loading: false, width: 800, height: 600 } };
				if (op.op !== "events") return { ok: {} };
				const batch = seq === 0 || (goto && afterGoto++ === 0) ? BLANK_LOAD : [];
				const events = batch.map(event => ({ seq: ++seq, ...event }));
				return { ok: { events, next: seq, dropped: 0 } };
			});
			daemon = fake;
			const failure = await openTab(fake, { url: URL, timeoutMs: 1_500 }).catch((error: unknown) => error);
			expect(String(failure)).toContain('tab.goto("https://example.test/") timed out');
			expect(String(failure)).toContain("about:blank load since the goto");
		},
	);

	it("names the new address when a goto within a still-loading page times out", async () => {
		let seq = 0;
		let pending: object[] = BLANK_LOAD;
		let url = "about:blank";
		let loading = false;
		const fake = await startFakeDaemon((op): FakeAnswer => {
			if (op.op === "open") return OPEN;
			if (op.op === "goto") {
				url = String(op.url);
				loading = url !== URL;
				pending = loading
					? [{ type: "url", url }]
					: [
							{ type: "committed", url },
							{ type: "loaded", url },
						];
			}
			if (op.op === "state") return { ok: { url, loading, width: 800, height: 600 } };
			if (op.op !== "events") return empty;
			const events = pending.map(event => ({ seq: ++seq, ...event }));
			pending = [];
			return { ok: { events, next: seq, dropped: 0 } };
		});
		daemon = fake;
		const tab = await openTab(fake, { url: URL });
		const failure = await tab.goto(`${URL}#part`, { timeoutMs: 300 }).catch((error: unknown) => error);
		expect(String(failure)).toContain(`address is now ${URL}#part`);
	});

	it("reloads for a goto to the address the page shows, which an older Tern never navigates", async () => {
		const fake = await startPage({
			eventBatches: [[], [], [{ type: "committed", url: "https://example.test/" }, { type: "loaded" }]],
		});
		const tab = await openTab(fake);
		// Tern's `state` reports the page at https://example.test/.
		await tab.readyInfo();
		await tab.goto("https://example.test");
		expect(fake.requests.find(request => request.op.op === "nav")?.op).toMatchObject({ go: "reload", block: 7 });
		expect(opsOf(fake)).not.toContain("goto");
	});
	const NEXT = `${URL}next`;
	const committed = { type: "committed", url: URL };
	const cutOff = [
		{ type: "requestFailed", id: 9 },
		{ type: "loaded", url: URL },
	];
	const asks = { type: "request", url: NEXT, id: 2, main: true, ts: 1 };
	const next = [
		{ type: "committed", url: NEXT },
		{ type: "loaded", url: NEXT },
	];

	it.each<[string, FakePage["eventBatches"]]>([
		[
			"the page it leaves",
			[
				[
					{ type: "url", url: NEXT },
					{ type: "loaded", url: NEXT },
				],
				next,
			],
		],
		["a page that redirects", [[committed, ...cutOff], [asks], next]],
		["a page `state` calls loaded as it redirects", [[committed], [], [], [], [], [], [asks], next]],
	])("does not end a goto on the cut-off load of %s", async (_case, batches) => {
		const eventBatches = [[], [], [], [], ...batches];
		const loading = (): boolean => {
			// Only the third page is still waited for when `state` is asked; its redirect's request is reported next.
			if (eventBatches.length < 2 || eventBatches.length >= batches.length) return true;
			eventBatches.splice(0, eventBatches.length - 2);
			return false;
		};
		await openTab(await startPage({ eventBatches, loading }), { url: URL });
		expect(eventBatches).toEqual([]);
	});

	it.each<[string, number, Record<string, unknown>[]]>([
		[
			"is a download",
			0,
			[
				{ type: "response", url: NEXT, id: 2, main: true, status: 200, ts: 3 },
				{ type: "failed", url: NEXT, message: "a file" },
				{ type: "requestFailed", id: 2, ts: 4 },
			],
		],
		["never answers, late in the budget", 8, []],
	])("ends on the page shown when the address it asks for %s", async (_case, looksBefore, end) => {
		const page = { url: URL, id: 1, main: true };
		const arrival = [
			{ type: "request", ...page, ts: 1 },
			{ type: "response", ...page, status: 200, ts: 2 },
			committed,
		];
		const eventBatches = [
			[],
			[],
			...Array.from({ length: looksBefore }, () => []),
			[...arrival, ...cutOff, asks, ...end],
		];
		const tab = await openTab(await startPage({ eventBatches, ops: ["browser", "network"] }));
		expect((await tab.gotoResponse(URL, { timeoutMs: 1_000 }))?.url()).toBe(URL);
	});

	it.each<[string, Partial<FakePage>]>([
		[
			"has more requests than the event log holds",
			{
				eventBatches: [
					[],
					[],
					[committed, ...Array.from({ length: 4_100 }, () => cutOff[0]!)],
					[{ type: "loaded" }],
				],
			},
		],
		["lost its commit on the host", { eventBatches: [[], [], [{ type: "loaded" }]], droppedPoll: 2 }],
	])("ends a reload of a page that %s", async (_case, page) => {
		const tab = await openTab(await startPage(page), { timeoutMs: 2_000 });
		await tab.readyInfo();
		await tab.goto(URL);
		expect(page.eventBatches).toEqual([]);
	});

	it("fails a navigation Tern reports as failed", async () => {
		const fake = await startPage({
			eventBatches: [
				[],
				[],
				[{ type: "failed", message: "A server with the specified hostname could not be found." }],
			],
		});
		const tab = await openTab(fake, { allowedDomains: undefined });
		const failure = await tab.goto("https://nowhere.test/").catch((error: unknown) => error);
		expect(String(failure)).toContain("hostname could not be found");
	});

	it.each([
		{ name: "selector default", handle: false, button: "left", count: 1 },
		{ name: "selector right click", handle: false, button: "right", count: 1 },
		{ name: "handle double click", handle: true, button: "right", count: 2 },
	] as const)("sends trusted mouse events for $name", async ({ handle, button, count }) => {
		const selector = button === "right" ? "#menu" : "text/Sign in";
		const target =
			button === "right"
				? ({ engine: "css", query: "#menu" } as const)
				: ({ engine: "text", query: "Sign in" } as const);
		const targets: unknown[][] = [];
		const fake = await startPage({
			kit: {
				target: args => {
					targets.push(args);
					return { ok: true, x: 40, y: 20, width: 30, height: 12, count: 1 };
				},
			},
		});
		const tab = await openTab(fake);
		if (handle) await new TernElementHandle(tab, target, null).click({ button, count });
		else await tab.click(selector, button === "right" ? { button } : undefined);
		expect(targets).toEqual([[target, count === 2 ? "dblclick" : "click"]]);
		const mouse = (action: string, clicks: number) => ({
			type: "mouse",
			action,
			x: 40,
			y: 20,
			button,
			clicks,
			mods: [],
		});
		const events = [mouse("move", 0), mouse("down", 1), mouse("up", 1)];
		if (count === 2) events.push(mouse("down", 2), mouse("up", 2));
		expect(fake.requests.find(request => request.op.op === "input")?.op.events).toEqual(events);
	});

	it("fills text controls with trusted text input after the kit selects their content", async () => {
		const fake = await startPage({
			kit: {
				target: () => ({ ok: true, x: 5, y: 5, width: 100, height: 20, count: 1 }),
				prepareFill: () => ({ mode: "insert" }),
			},
		});
		const tab = await openTab(fake);
		await tab.fill("#email", "a@b.test");
		const input = fake.requests.find(request => request.op.op === "input")!.op;
		expect(input.events).toEqual([{ type: "text", text: "a@b.test" }]);
	});

	it("presses Enter on a native ref handle without sending that ref to the page kit", async () => {
		const node = {
			ref: "e1-5",
			tag: "input",
			role: "textbox",
			states: ["editable"],
			rect: [20, 10, 40, 20],
		};
		daemon = await startFakeDaemon(
			(op): FakeAnswer => {
				if (op.op === "dom") {
					return {
						ok:
							op.read === "query"
								? { nodes: [node], total: 1 }
								: { state: "ok", point: [40, 20], rect: node.rect, node },
					};
				}
				if (op.op === "eval") return { error: { kind: "js", message: "native refs cannot reach the page kit" } };
				return { ok: {} };
			},
			{ welcome: { ops: ["dom"] } },
		);
		client = new TernSocketClient({ socketPath: daemon.socketPath });
		await client.connect();
		const tab = new TernTab({ client, block: 7, name: "main", viewport: VIEWPORT });
		await new TernElementHandle(tab, { engine: "ref", ref: node.ref }, null).press("Enter");
		const events = daemon.requests.filter(request => request.op.op === "input").flatMap(request => request.op.events);
		expect(events).toContainEqual(expect.objectContaining({ type: "key", action: "down", key: "Enter" }));
		expect(events).toContainEqual(expect.objectContaining({ type: "key", action: "up", key: "Enter" }));
	});

	it("sends one key press to an uncovered element and none to an element a dialog covers", async () => {
		let covered = false;
		const fake = await startPage({
			kit: {
				target: () =>
					covered
						? { ok: false, reason: "covered", count: 1, detail: "<dialog#modal>" }
						: { ok: true, x: 5, y: 5, width: 100, height: 20, count: 1 },
				focus: () => null,
			},
		});
		const tab = await openTab(fake);
		// A short cell budget, so the refused press stops polling the covered target quickly.
		beginRun(tab, 2_000);
		await tab.press("Enter", { selector: "#name" });
		const inputs = () => fake.requests.filter(request => request.op.op === "input").length;
		expect(inputs()).toBe(1);
		covered = true;
		const refused = await tab.press("Enter", { selector: "#name" }).catch((error: unknown) => String(error));
		expect(refused).toContain('tab.press("Enter", { selector: "#name" }) timed out');
		expect(refused).toContain("covered by <dialog#modal>");
		expect(inputs()).toBe(1);
	});

	it("reports a held dialog and answers it through the dialog op", async () => {
		const fake = await startPage({
			eventBatches: [
				[],
				[
					{
						type: "dialog",
						kind: "prompt",
						message: "Name?",
						default: "x",
						url: "https://example.test/",
						handled: null,
					},
				],
			],
		});
		const tab = await openTab(fake);
		expect(await tab.dialog()).toEqual({ open: true, type: "prompt", message: "Name?", defaultValue: "x" });
		await tab.handleDialog({ accept: true, text: "omp" });
		expect(fake.requests.find(request => request.op.op === "dialog")!.op).toMatchObject({
			accept: true,
			text: "omp",
		});
		expect(await tab.dialog()).toEqual({ open: false });
	});

	it("resolves waitForResponse by response arrival, including requests already in flight", async () => {
		const fake = await startPage({
			eventBatches: [
				[],
				[
					capture({
						kind: "request",
						id: "d:1",
						method: "GET",
						url: "https://example.test/slow",
						resourceType: "fetch",
						headers: {},
					}),
					capture({
						kind: "request",
						id: "d:2",
						method: "GET",
						url: "https://example.test/fast",
						resourceType: "fetch",
						headers: {},
					}),
				],
				[capture({ kind: "response", id: "d:2", url: "https://example.test/fast", status: 200, headers: {} })],
				[capture({ kind: "response", id: "d:1", url: "https://example.test/slow", status: 201, headers: {} })],
				[
					{
						type: "response",
						url: "https://example.test/",
						status: 200,
						mime: "text/html",
						headers: { "Content-Type": "text/html" },
						main: true,
					},
				],
			],
		});
		const tab = await openTab(fake);
		const response = await tab.waitForResponse("/slow", { timeout: 5_000 });
		expect(response.status()).toBe(201);
		const navigation = (await tab.requests()).find(record => record.resourceType === "document")!;
		expect(navigation.responseHeaders).toEqual({ "content-type": "text/html" });
	});

	it("runs a string evaluate exactly once, as an expression or as statements", async () => {
		expect(userSourceFunction("1 + 1")).toContain("return (\n1 + 1\n);");
		expect(userSourceFunction("const a = 1; return a;")).toBe("function () {\nconst a = 1; return a;\n}");
		const fake = await startPage();
		const tab = await openTab(fake);
		const before = fake.requests.length;
		await tab.evaluate("const response = await fetch('/api', { method: 'POST' }); return JSON.parse('{')");
		const evals = fake.requests.slice(before).filter(request => request.op.op === "eval");
		expect(evals).toHaveLength(1);
	});

	it("returns one handle per match from page.$$", async () => {
		const reads: unknown[] = [];
		const fake = await startPage({
			kit: {
				markAll: () => ["t1", "t2"],
				read: args => {
					reads.push(args[0]);
					return "row";
				},
			},
		});
		const tab = await openTab(fake);
		const handles = await tab.page.$$("li");
		expect(handles).toHaveLength(2);
		await handles[1]!.text();
		expect(reads).toEqual([{ engine: "handle", token: "t2" }]);
	});

	it("reads the page body when text or html gets no selector", async () => {
		const reads: unknown[][] = [];
		const fake = await startPage({
			kit: {
				read: args => {
					reads.push(args.slice(0, 2));
					return "page";
				},
			},
		});
		const tab = await openTab(fake);
		expect(await tab.text()).toBe("page");
		expect(await tab.html()).toBe("page");
		expect(reads).toEqual([
			[parseTernSelector("body"), "text"],
			[parseTernSelector("body"), "html"],
		]);
	});

	it("reads the whole page once the document being parsed has a <body>", async () => {
		let arrived = false;
		const document = { readyState: "loading", querySelector: () => (arrived ? {} : null) };
		daemon = await startFakeDaemon(op => {
			if (op.op === "open") return OPEN;
			if (op.op === "events") return blankLoad();
			const source = String(op.function);
			if (source.includes("__ompTernKit")) return { ok: { value: { value: arrived ? "page" : null } } };
			if (!source.includes("readyState")) return empty;
			// The page: the helper's function runs against a stand-in document whose parser reaches `<body>` after it looks.
			const look: () => unknown = new Function("globalThis", `return (${source});`)({ document });
			const value = look();
			arrived = true;
			return { ok: { value } };
		});
		const tab = await openTab(daemon);
		expect(await tab.text()).toBe("page");
		arrived = false;
		expect(await tab.html()).toBe("page");
	});

	it("closes the PiP of an open that was abandoned before Tern answered", async () => {
		const opened = Promise.withResolvers<number>();
		const closed = Promise.withResolvers<unknown>();
		daemon = await startFakeDaemon((op, id) => {
			if (op.op === "open") {
				opened.resolve(id);
				return null;
			}
			if (op.op === "close") closed.resolve(op.block);
			return { ok: {} };
		});
		const aborter = new AbortController();
		const opening = openTab(daemon, { signal: aborter.signal }).catch((error: unknown) => error);
		const id = await opened.promise;
		aborter.abort(new Error("caller gave up"));
		expect(((await opening) as Error).message).toBe("caller gave up");
		daemon.answer(id, { ok: { block: 44, url: "about:blank" } });
		expect(await closed.promise).toBe(44);
	});

	it("passes optional arguments a helper omits to the page as undefined", async () => {
		const area: Record<string, string> = { a: "1", b: "2" };
		const names = ["a", "b"];
		daemon = await startFakeDaemon(op => {
			if (op.op === "open") return OPEN;
			if (op.op === "events") return blankLoad();
			const source = String(op.function);
			if (op.op !== "eval" || !source.includes("localStorage")) return { ok: {} };
			// The page: the helper's function runs against a stand-in Web Storage area.
			const localStorage = {
				length: names.length,
				key: (index: number) => names[index] ?? null,
				getItem: (name: string) => area[name] ?? null,
			};
			const run: (...args: unknown[]) => unknown = new Function("globalThis", `return (${source});`)({
				localStorage,
			});
			return { ok: { value: run(...(Array.isArray(op.args) ? op.args : [])) } };
		});
		const tab = await openTab(daemon, { allowedDomains: undefined });
		expect(await tab.storage("local")).toEqual({ a: "1", b: "2" });
		expect(await tab.storage("local", { key: "b" })).toBe("2");
	});

	it.each([false, true])("checks whether a not_found block is gone (listed: %s)", async listed => {
		let opened = false;
		daemon = await startFakeDaemon((op): FakeAnswer => {
			switch (op.op) {
				case "open":
					return OPEN;
				case "events":
					return blankLoad();
				case "blocks":
					return { ok: { blocks: listed ? [{ block: 7, url: "about:blank", title: "", owner: 3 }] : [] } };
				case "state":
					return opened
						? { error: { kind: "not_found", message: "stale ref e3" } }
						: { ok: { url: "about:blank", ...VIEWPORT } };
				default:
					return empty;
			}
		});
		const fake = daemon;
		const tab = await openTab(fake);
		opened = true;
		const failure = tab.readyInfo();
		if (listed) {
			await expect(failure).rejects.toThrow("stale ref e3");
			expect(tab.gone).toBeUndefined();
			return;
		}
		await expect(failure).rejects.toThrow(/Tab "main" is gone: its Tern browser block 7/);
		await expect(failure).rejects.toThrow('browser.targets({ app: "tern" })');
		expect(tab.gone).toContain("browser block 7 is no longer in this Tern window");
		const before = fake.requests.length;
		await expect(tab.readyInfo()).rejects.toBe(await failure.catch((error: unknown) => error));
		expect(fake.requests).toHaveLength(before);
	});

	it("says how to get a fixed viewport when the block was docked", async () => {
		daemon = await startFakeDaemon((op): FakeAnswer => {
			switch (op.op) {
				case "open":
					return OPEN;
				case "events":
					return blankLoad();
				case "viewport":
					return { error: { kind: "failed", message: "the block is docked: its page takes the block's size" } };
				case "blocks":
					return { ok: { blocks: [{ block: 7, url: "https://example.test/", title: "", owner: null }] } };
				case "state":
					return { ok: { url: "https://example.test/", width: 843, height: 632 } };
				default:
					return { ok: {} };
			}
		});
		const tab = await openTab(daemon);
		const failure = await tab.setViewport({ width: 1000, height: 900 }).catch((error: unknown) => error);
		expect(String(failure)).toContain("is docked, so its page takes the block's size (843x632 now)");
		expect(String(failure)).toContain('app: "own"');
	});

	it("names the backend and the helpers to use for page event listeners", () => {
		const tab = new TernTab({
			client: new TernSocketClient({ socketPath: "/nonexistent" }),
			block: 7,
			name: "main",
			viewport: VIEWPORT,
		});
		expect(() => tab.page.on("request", () => {})).toThrow(
			/page\.on\("request"\) is not supported on the Tern browser backend: .*tab\.requests\(\)/,
		);
		expect(() => tab.page.once("console", () => {})).toThrow(/tab\.console\(\)/);
	});

	it("rejects a non-string selector as one before it reaches the page kit", async () => {
		const fake = await startPage();
		const tab = await openTab(fake);
		const before = fake.requests.length;
		// Eval passes these through unchecked: `waitFor(1500)`, `waitFor(() => …)`, a selector lost to JSON as null.
		await expect(tab.waitFor(1500 as never, { timeout: 50 })).rejects.toThrow(
			/Browser selector must be a string; got a number .*await Bun\.sleep\(ms\)/,
		);
		await expect(tab.waitFor((() => true) as never, { timeout: 50 })).rejects.toThrow(
			/got a function .*page\.waitForFunction\(fn\)/,
		);
		await expect(tab.waitForSelector(null as never, { timeout: 50 })).rejects.toThrow(
			/Browser selector must be a string; got no selector \(null\/undefined passed\)/,
		);
		expect(fake.requests.length).toBe(before);
	});

	it("says what replaces page.setExtraHTTPHeaders and accepts clearing them", async () => {
		const tab = new TernTab({
			client: new TernSocketClient({ socketPath: "/nonexistent" }),
			block: 7,
			name: "main",
			viewport: VIEWPORT,
		});
		await expect(tab.page.setExtraHTTPHeaders({ Authorization: "Basic x" })).rejects.toThrow(
			/page\.setExtraHTTPHeaders\(\) is not supported on the Tern browser backend: .*tab\.emulate\(\{ credentials/,
		);
		await expect(tab.page.setExtraHTTPHeaders({})).resolves.toBeUndefined();
	});

	it("names the Tern backend and the reason for helpers it cannot provide", async () => {
		const fake = await startPage();
		const tab = await openTab(fake);
		await expect(tab.traceStart()).rejects.toThrow(
			/tab\.traceStart\(\) is not supported on the Tern browser backend/,
		);
		await expect(tab.pdf({ format: "a4", margin: { top: 1 } })).rejects.toThrow(
			/options format, margin are unavailable/,
		);
		const before = fake.requests.length;
		await expect(tab.emulate({ timezone: "Europe/Paris", viewport: { width: 1, height: 1 } })).rejects.toThrow(
			/timezone cannot be overridden/,
		);
		await expect(tab.emulate({ reducedMotion: false })).rejects.toThrow(/prefers-reduced-motion/);
		await expect(tab.route("**/*.png", { resourceType: "image", abort: true })).rejects.toThrow(
			/resourceType image: only the page's fetch and xhr requests can be routed/,
		);
		expect(fake.requests.length).toBe(before);
	});
});

describe("TernTab on an unresponsive page", () => {
	async function runTab(fake: FakeDaemon, timeoutMs: number): Promise<TernTab> {
		client = new TernSocketClient({ socketPath: fake.socketPath });
		// The welcome says what the host does: a tab reads it from the connected client.
		await client.connect();
		const tab = new TernTab({ client, block: 7, name: "main", viewport: VIEWPORT });
		beginRun(tab, timeoutMs);
		return tab;
	}

	it.each([
		{ ops: ["browser", "dom", "responsive"], failFast: true },
		{ ops: ["browser", "dom"], failFast: undefined },
	])(
		"asks a host that watches responsiveness ($ops) to fail a read at once, and names the way out",
		async ({ ops, failFast }) => {
			daemon = await startFakeDaemon(
				(op): FakeAnswer =>
					op.op === "dom"
						? {
								error: {
									kind: "unresponsive",
									message:
										"dom: the page is unresponsive: a script keeps its web process busy (no answer for 3.0 s)",
								},
							}
						: { ok: {} },
				{ welcome: { ops } },
			);
			const tab = await runTab(daemon, 5_000);
			const error = await tab.observe().catch((failure: unknown) => failure);
			// Only a host that lists `responsive` strips the member before the engine reads the request.
			expect(daemon.requests.find(request => request.op.op === "dom")?.op.failUnresponsive).toBe(failFast);
			if (!(error instanceof TernError)) throw error;
			expect(error.kind).toBe("unresponsive");
			if (failFast)
				expect(error.message).toContain('In tab "main", tab.reload() or tab.goto() ends that web process');
		},
	);

	it("names an unresponsive page as the cause of a timed-out call when the host's state says so", async () => {
		daemon = await startFakeDaemon(
			(op): FakeAnswer => {
				if (op.op === "eval") return null;
				if (op.op === "state") return { ok: { url: "https://example.test/", responsive: false } };
				return { ok: {} };
			},
			{ welcome: { ops: ["browser", "dom", "responsive"] } },
		);
		const tab = await runTab(daemon, 1_500);
		const error = await tab.evaluate(() => 1).catch((failure: unknown) => failure);
		if (!(error instanceof TernError)) throw error;
		expect(error.kind).toBe("unresponsive");
		expect(error.message).toContain("timed out");
		expect(error.message).toContain("the page is unresponsive");
	});
});

describe("TernTab screenshots", () => {
	const pngBytes = encodeRawPng(new Uint8Array(3), 1, 1, 3);
	const png = pngBytes.toBase64();
	let jpeg: Promise<string> | undefined;
	const jpegBase64 = () => (jpeg ??= new Bun.Image(pngBytes).jpeg({ quality: 80 }).toBase64());

	async function screenshotTab(cwd?: string): Promise<TernTab> {
		daemon = await startFakeDaemon(async op => {
			if (op.op !== "capture") return empty;
			return { ok: { data: op.format === "jpeg" ? await jpegBase64() : png } };
		});
		client = new TernSocketClient({ socketPath: daemon.socketPath });
		const tab = new TernTab({ client, block: 7, name: "main", viewport: VIEWPORT });
		beginRun(tab, 5_000, cwd);
		return tab;
	}

	it("captures JPEG once unless comparing pixels against a PNG baseline", async () => {
		using temp = TempDir.createSync("omp-tern-shot-");
		const tab = await screenshotTab(temp.path());
		const opts = { format: "jpeg", silent: true, path: "view.jpg" } as const;
		await tab.screenshot(opts);
		expect(daemon?.requests.filter(({ op }) => op.op === "capture").map(({ op }) => op.format)).toEqual(["jpeg"]);
		expect(await tab.screenshot({ ...opts, threshold: 0 })).toMatchObject({ changed: true, revision: 1 });
		expect(await tab.screenshot({ ifChanged: true })).toEqual({ changed: false, revision: 1, pixelChangeRatio: 0 });
	});

	it.each(["binary", "base64"] as const)(
		"writes a page.screenshot() capture and returns the same bytes as %s",
		async encoding => {
			using temp = TempDir.createSync("omp-tern-page-shot-");
			const tab = await screenshotTab(temp.path());
			const dest = temp.join("view.png");
			const result = await tab.page.screenshot({ encoding, path: encoding === "binary" ? "view.png" : dest });
			const saved = Buffer.from(await Bun.file(dest).arrayBuffer());
			expect(saved.toString("base64")).toBe(png);
			expect(result).toEqual(encoding === "binary" ? saved : saved.toString("base64"));
		},
	);

	it("saves JPEG for a .jpg destination unless an explicit type is set", async () => {
		using temp = TempDir.createSync("omp-tern-page-shot-");
		const tab = await screenshotTab(temp.path());
		const fileUrl = pathToFileURL(temp.join("view.jpg")).href.replace(/\.jpg$/, "%2Ejpg");
		const jpegBytes = Buffer.from(await jpegBase64(), "base64");
		for (const [opts, filename, bytes] of [
			[{ path: "implicit.jpg" }, "implicit.jpg", jpegBytes],
			[{ path: "explicit.jpg", type: "png" }, "explicit.jpg", pngBytes],
			[{ path: fileUrl }, "view.jpg", jpegBytes],
		] as const) {
			await tab.page.screenshot(opts);
			expect<Buffer>(Buffer.from(await Bun.file(temp.join(filename)).arrayBuffer())).toEqual(bytes);
		}
	});

	it("rejects page.screenshot() to a missing directory without creating it", async () => {
		using temp = TempDir.createSync("omp-tern-page-shot-");
		const tab = await screenshotTab(temp.path());
		await expect(tab.page.screenshot({ path: "missing/view.png" })).rejects.toThrow(/ENOENT/);
		await expect(fs.stat(temp.join("missing"))).rejects.toThrow(/ENOENT/);
	});

	it.each([
		["clip", { clip: { x: 0, y: 0, width: 1, height: 1 } }],
		["selector", { selector: "body" }],
		["type", { type: "webp" }],
		["quality", { quality: 80 }],
	] as const)("refuses unsupported page.screenshot() option %s", async (option, opts) => {
		const tab = await screenshotTab();
		const result = tab.page.screenshot({ encoding: "binary", ...opts });
		await expect(result).rejects.toBeInstanceOf(ToolError);
		await expect(result).rejects.toThrow(new RegExp(`\\b${option}\\b`));
	});

	it("treats an unsupported option set to undefined as omitted, as Puppeteer does", async () => {
		const tab = await screenshotTab();
		const opts = { encoding: "base64", clip: undefined, omitBackground: undefined } as const;
		const result = await tab.page.screenshot(opts);
		expect(result).toBe(png);
	});

	it("sizes the screenshot by the scale the capture was taken at, not one set while it ran", async () => {
		const captureAsked = Promise.withResolvers<number>();
		daemon = await startFakeDaemon((op, id) => {
			if (op.op !== "capture") return { ok: {} };
			captureAsked.resolve(id);
			return null;
		});
		client = new TernSocketClient({ socketPath: daemon.socketPath });
		const tab = new TernTab({
			client,
			block: 7,
			name: "main",
			viewport: { width: 1200, height: 700, deviceScaleFactor: 1 },
		});
		const { output, screenshots } = beginRun(tab);
		const shot = tab.screenshot();
		const captureId = await captureAsked.promise;
		await tab.setViewport({ width: 1200, height: 700, deviceScaleFactor: 2 });
		daemon.answer(captureId, { ok: { data: encodeRawPng(new Uint8Array(1200 * 700 * 3), 1200, 700, 3).toBase64() } });
		await shot;
		const text = output
			.finish()
			.flatMap(block => (block.type === "text" ? [block.text] : []))
			.join("\n");
		expect(daemon.requests.find(request => request.op.op === "capture")?.op.scale).toBe(1);
		// At scale 1 the 1200x700 capture is the viewport in CSS pixels; read at the later 2 it would shrink to 600x350.
		expect(text).toBe("Screenshot 1200x700.");
		for (const saved of screenshots) await fs.rm(saved.dest);
	});

	it("reads clickAt positions on a scaled screenshot, and page.mouse positions as CSS pixels", async () => {
		// A 4000x400 viewport reaches the model at half size, 2000x200.
		const png = encodeRawPng(new Uint8Array(4000 * 400 * 3), 4000, 400, 3).toBase64();
		daemon = await startFakeDaemon(op => (op.op === "capture" ? { ok: { data: png } } : { ok: {} }));
		client = new TernSocketClient({ socketPath: daemon.socketPath });
		const tab = new TernTab({
			client,
			block: 7,
			name: "main",
			viewport: { width: 4000, height: 400, deviceScaleFactor: 1 },
		});
		const { screenshots } = beginRun(tab);
		await tab.screenshot();
		await tab.clickAt(1000, 100);
		await tab.page.mouse.click(1000, 100);

		// Where each click's pointer first moved: the image's centre is the viewport's, raw page input is not mapped.
		const moves = daemon.requests.flatMap(request => {
			const first: unknown = Array.isArray(request.op.events) ? request.op.events[0] : undefined;
			return isRecord(first) ? [[first.x, first.y]] : [];
		});
		expect(moves).toEqual([
			[2000, 200],
			[1000, 100],
		]);

		// The picture is of another viewport once it is resized.
		await tab.setViewport({ width: 1000, height: 600 });
		await expect(tab.clickAt(1000, 100)).rejects.toThrow(/new screenshot/);
		for (const saved of screenshots) await fs.rm(saved.dest);
	});
});
