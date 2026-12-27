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
	"/framed": `<title>Framed</title><h1>Outer page</h1><iframe name="inner" src="/held"></iframe>`,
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

const server = Bun.serve({
	port: 0,
	fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === "/held") return heldPage();
		if (pathname === "/release") {
			releaseHeld();
			return new Response("released");
		}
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
