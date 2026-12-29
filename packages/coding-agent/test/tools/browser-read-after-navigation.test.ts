import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { acquireBrowser, type BrowserHandle, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { acquireTab, releaseTab, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { chromiumAvailable } from "./chromium-probe";
import { toolSession } from "../helpers/ucodingagen7";
const CHROMIUM_AVAILABLE = await chromiumAvailable();

const PAGES: Record<string, string> = {
	"/form": `<title>Form</title><main><h1>Old page</h1><form action="/next"><button>Continue</button></form></main>`,
	"/next": `<title>Next</title><main><h1>New page</h1></main>`,
	"/unload": `<title>Unload</title><h1>Unload page</h1><a href="/next">Leave</a>
		<script>addEventListener("beforeunload", event => { event.preventDefault(); event.returnValue = ""; });</script>`,
	"/statements": `<title>Statements</title><a href="/held">Statement</a>`,
	"/late": `<title>Late</title><h1>Late page</h1>`,
	"/taker": `<script>fetch("/asked").then(() => { top.location = document.referrer + "late"; parent.postMessage(0, "*"); });</script>`,
	"/framed": `<title>Framed</title><h1>Outer page</h1><a href="/no-content">Export</a><iframe name="inner" src="/held"></iframe>`,
};

/** Sends the rest of the last `/held` page, whose response stops before its `<body>`. */
let releaseHeld = () => {};
function heldPage(): Response {
	const { promise: released, resolve } = Promise.withResolvers<void>();
	releaseHeld = resolve;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const encoder = new TextEncoder();
			controller.enqueue(
				encoder.encode("<!doctype html><head><title>Held</title><script>parent.held = true</script>"),
			);
			await released;
			controller.enqueue(encoder.encode("</head><body><h1>Balance 42</h1></body>"));
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/html" } });
}

/** `/asked` waits for a request for `/unanswered` or `/late`; both, and `/stuck`, wait for `/answer`. Fresh for each test. */
const newGates = () => ({ asked: Promise.withResolvers<void>(), answered: Promise.withResolvers<void>() });
let gates = newGates();

const server = Bun.serve({
	port: 0,
	// Bun's 10 s idle cut would end a held page's load, and with it a wait that must not depend on it.
	idleTimeout: 0,
	async fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === "/held") return heldPage();
		if (pathname === "/release") {
			releaseHeld();
			return new Response("released");
		}
		if (pathname === "/no-content") return new Response(null, { status: 204 });
		if (pathname === "/unanswered" || pathname === "/late") gates.asked.resolve();
		if (pathname === "/asked") await gates.asked.promise;
		if (pathname === "/answer") gates.answered.resolve();
		if (["/late", "/unanswered", "/stuck"].includes(pathname)) await gates.answered.promise;
		if (pathname === "/drawing.svg") {
			return new Response(`<svg xmlns="http://www.w3.org/2000/svg"/>`, {
				headers: { "content-type": "image/svg+xml" },
			});
		}
		const page = PAGES[pathname];
		if (page === undefined) return new Response("not found", { status: 404 });
		return new Response(page, { headers: { "content-type": "text/html" } });
	},
});
const origin = `http://127.0.0.1:${server.port}`;
const acquireHeadless = () => acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
/** The file's hold on one Chromium; each tab takes a hold of its own and gives it back when released. */
let browserHold: BrowserHandle | undefined;

beforeAll(async () => {
	if (CHROMIUM_AVAILABLE) browserHold = await acquireHeadless();
});

afterAll(async () => {
	if (browserHold) await releaseBrowser(browserHold, { kill: true });
	server.stop(true);
});

async function runOnPage(code: string): Promise<unknown> {
	const browser = await acquireHeadless();
	if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
	const name = `read-after-navigation-${process.pid}`;
	const session = toolSession(process.cwd());
	try {
		await acquireTab(name, browser, { url: `${origin}/form`, timeoutMs: 30_000 });
		const result = await runInTab(name, { code, timeoutMs: 30_000, session });
		return result.returnValue;
	} finally {
		await releaseTab(name, { kill: true });
	}
}

describe("browser calls after a click that navigates", () => {
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"read at once after a leave the beforeunload prompt cancelled",
		async () => {
			const heading = await runOnPage(`
				await tab.goto("${origin}/unload");
				await tab.setDialogs("dismiss");
				await tab.click("text/Leave");
				return await tab.text("h1");
			`);
			expect(heading).toBe("Unload page");
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"read a page that is still loading once its link turns out to lead to no page",
		async () => {
			const heading = await runOnPage(`
				await tab.goto("${origin}/framed", { waitUntil: "domcontentloaded" });
				await tab.click("text/Export");
				const now = Date.now;
				const held = now();
				// With the clock held, a read that waits for the next page never gives up on it.
				Date.now = () => held;
				try {
					return await tab.text("h1").catch(error => error.message);
				} finally {
					Date.now = now;
					await fetch("${origin}/release");
				}
			`);
			expect(heading).toBe("Outer page");
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"wait for the page a cross-site frame brings in place of the clicked one",
		async () => {
			gates = newGates();
			try {
				const result = await runOnPage(`
					await tab.evaluate(taker => {
						document.body.innerHTML = '<a href="/unanswered">Export</a><iframe src="' + taker + '"></iframe>';
						// tab.frames() asks the page about each child frame, which Chromium holds during a navigation.
						onmessage = () => document.querySelector("iframe").remove();
					}, "http://localhost:${server.port}/taker");
					const aborted = Promise.withResolvers();
					page.on("requestfailed", request => request.url().endsWith("/unanswered") && aborted.resolve());
					const replaced = page.waitForRequest(request => request.url().endsWith("/late"));
					const removed = Promise.withResolvers();
					page.once("framedetached", removed.resolve);
					const clicked = tab.click("text/Export");
					await Promise.all([aborted.promise, replaced, removed.promise]);
					const now = performance.now;
					// Any time after the clicked navigation was aborted, its replacement is still on its way.
					performance.now = () => now.call(performance) + 60_000;
					try {
						let returned = false;
						const frames = tab.frames().finally(() => { returned = true; });
						// The browser answers these even while the page is held, and a call that does not wait is back within two.
						for (let trip = 0; trip < 10; trip++) await page.mainFrame().client.send("Target.getTargetInfo");
						const returnedWhileHeld = returned;
						await fetch("${origin}/answer");
						await clicked;
						return { returnedWhileHeld, urls: (await frames).map(frame => frame.url) };
					} finally {
						performance.now = now;
					}
				`);
				expect(result).toEqual({ returnedWhileHeld: false, urls: [`${origin}/late`] });
			} finally {
				gates.asked.resolve();
				gates.answered.resolve();
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"run our own read again when its document is gone, but never user code",
		async () => {
			const result = await runOnPage(`
				const client = page.mainFrame().client;
				const send = client.send;
				let sent = 0;
				// Chromium refuses the next evaluation as it does once the document it targeted is gone: it is sent to an
				// execution context that no longer exists.
				const refuseNext = () => {
					sent = 0;
					client.send = function (method, params, ...rest) {
						if (method !== "Runtime.callFunctionOn" || sent++ > 0) return send.call(this, method, params, ...rest);
						return send.call(this, method, { ...params, executionContextId: 2147483647 }, ...rest);
					};
				};
				try {
					refuseNext();
					const snapshot = await tab.ariaSnapshot();
					refuseNext();
					await tab.waitForText("Old page");
					refuseNext();
					const refused = await tab.evaluate(() => (globalThis.runs = (globalThis.runs ?? 0) + 1)).then(
						() => "ran again",
						error => error.message,
					);
					const refusedSends = sent;
					client.send = send;
					// Page code throwing the same words is the page's own error, not a lost document.
					const thrown = await tab
						.evaluate(() => {
							globalThis.runs = (globalThis.runs ?? 0) + 1;
							throw new Error("Cannot find context with specified id");
						})
						.then(() => "no error", error => error.message);
					const runs = await tab.evaluate(() => globalThis.runs);
					return { heading: snapshot.includes("Old page"), refused, refusedSends, thrown, runs };
				} finally {
					client.send = send;
				}
			`);
			expect(result).toMatchObject({ heading: true, refusedSends: 1, runs: 1 });
			const { refused, thrown } = result as { refused: string; thrown: string };
			expect(refused).toContain("Execution context was destroyed");
			expect(thrown).toContain("Cannot find context with specified id");
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"read the whole page once the new document has a <body>",
		async () => {
			const result = await runOnPage(`
				await tab.goto("${origin}/statements");
				await tab.click("text/Statement");
				const reads = [tab.text(), tab.html(), tab.extract("text")];
				// Answered after the reads above have looked at the document, which has no <body> until the release.
				const bodies = await tab.count("body");
				await fetch("${origin}/release");
				return { bodies, reads: await Promise.all(reads) };
			`);
			expect(result).toEqual({
				bodies: 0,
				reads: ["Balance 42", "<h1>Balance 42</h1>", expect.stringContaining("Balance 42")],
			});
		},
		45_000,
	);
});

describe("a click that times out while the next page's server is slow", () => {
	/** The error of `click` on a page of `body`, its deadline fired once the server has the request the click led to. */
	const clickError = async (body: string, click: string): Promise<unknown> => {
		gates = newGates();
		try {
			return await runOnPage(`
				await tab.evaluate(body => { document.body.innerHTML = body; }, ${JSON.stringify(body)});
				const [target] = (await tab.observe()).elements;
				const { timeout } = AbortSignal;
				const deadline = new AbortController();
				AbortSignal.timeout = () => deadline.signal;
				try {
					const clicked = ${click}.then(() => "no error", error => error.message);
					await fetch("${origin}/asked");
					// The browser answers these while it holds the page, after what it reported of the request.
					for (let trip = 0; trip < 10; trip++) await page.mainFrame().client.send("Target.getTargetInfo");
					deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
					return await clicked;
				} finally {
					AbortSignal.timeout = timeout;
				}
			`);
		} finally {
			gates.answered.resolve();
		}
	};
	/** A button whose handler runs `first`, then holds the page, so the browser never acknowledges the release. */
	const stuck = (first: string, path: string): string =>
		`<button onclick="${first}; const wait = new XMLHttpRequest(); wait.open('GET', '${path}', false); wait.send()">Order</button>`;

	it.skipIf(!CHROMIUM_AVAILABLE).each([
		["a link, by selector", '<a href="/late">Report</a>', "tab.click('a')"],
		["a link, by element", '<a href="/late">Report</a>', "tab.id(target.id).click()"],
		["a release never acknowledged", stuck("location.href = '/late'", "/stuck"), "tab.id(target.id).click()"],
	])(
		"says that it was sent and may have taken effect: %s",
		async (_, body, click) => {
			expect(await clickError(body, click)).toMatch(/click was sent.*may already have taken effect/);
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"names no other page when the page is only stuck",
		async () => {
			const body = stuck("", "/unanswered");
			expect(await clickError(body, "tab.id(target.id).click()")).toMatch(/timed out after \d+ms$/);
		},
		45_000,
	);
});

describe("whole-page reads", () => {
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"stop waiting for a <body> within what is left of the cell",
		async () => {
			const result = await runOnPage(`
				await tab.goto("${origin}/statements");
				await tab.click("text/Statement");
				const now = Date.now;
				let late;
				// Work before the read has used all but half a second of the cell's 30.
				Date.now = () => now() + 29_500;
				try {
					const read = tab.text().catch(error => error.message);
					// Answered after the read's first look; only then may the <body> arrive.
					await tab.count("body");
					await fetch("${origin}/release");
					late = await read;
				} finally {
					Date.now = now;
				}
				return { late, next: await tab.text() };
			`);
			expect(result).toEqual({ late: expect.stringContaining('tab.text("body") timed out'), next: "Balance 42" });
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"extract the finished document they judged, not the one that replaces it",
		async () => {
			const extracted = await runOnPage(`
				await tab.evaluate(() => document.body.replaceWith(document.querySelector("main")));
				const client = page.mainFrame().client;
				const send = client.send;
				let calls = 0;
				// A page still without its <body> is there once a second look at the finished one has been answered.
				client.send = async function (method, ...rest) {
					const answer = await send.call(this, method, ...rest);
					if (method === "Runtime.callFunctionOn" && ++calls === 2) {
						await page.evaluate(url => { location.href = url; }, "${origin}/held");
						await page.waitForFunction(() => globalThis.held);
					}
					return answer;
				};
				try {
					return await tab.extract("text").catch(error => error.message);
				} finally {
					client.send = send;
					await fetch("${origin}/release");
				}
			`);
			expect(extracted).toContain("Old page");
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"read the new page when it replaces the old one in the middle of the read",
		async () => {
			const result = await runOnPage(`
				const client = page.mainFrame().client;
				const send = client.send;
				const replaced = Promise.withResolvers();
				let calls = 0;
				// The read's first call is answered by the old page; the new one is there before its second.
				client.send = async function (method, ...rest) {
					const answer = await send.call(this, method, ...rest);
					if (method === "Runtime.callFunctionOn" && calls++ === 0) {
						await page.evaluate(url => { location.href = url; }, "${origin}/held");
						await page.waitForFunction(() => globalThis.held);
						replaced.resolve();
					}
					return answer;
				};
				try {
					const read = tab.text();
					await replaced.promise;
					const bodies = await tab.count("body");
					await fetch("${origin}/release");
					return { bodies, read: await read };
				} finally {
					client.send = send;
				}
			`);
			expect(result).toEqual({ bodies: 0, read: "Balance 42" });
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"read a frame once its document has a <body>",
		async () => {
			const result = await runOnPage(`
				await tab.goto("${origin}/framed", { waitUntil: "domcontentloaded" });
				await page.waitForFunction(() => globalThis.held);
				const frame = await tab.frame("inner");
				const read = frame.text();
				const bodies = await frame.count("body");
				await fetch("${origin}/release");
				return { bodies, read: await read };
			`);
			expect(result).toEqual({ bodies: 0, read: "Balance 42" });
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"return null for a document that ends without a <body>",
		async () => {
			expect(await runOnPage(`await tab.goto("${origin}/drawing.svg"); return await tab.text();`)).toBeNull();
		},
		45_000,
	);
});
