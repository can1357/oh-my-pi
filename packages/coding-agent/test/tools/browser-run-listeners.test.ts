import { afterAll, describe, expect, test } from "bun:test";
import { browserHost, disposeBrowsers } from "../helpers/Ucodingagen6";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
// A shared promise, not a per-request resolver: releasing before Chrome's request reaches /slow still lets it finish.
const slowRelease = Promise.withResolvers<void>();
const server = Bun.serve({
	port: 0,
	async fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === "/slow") {
			await slowRelease.promise;
			return new Response("slow", { headers: { "content-type": "text/plain" } });
		}
		return new Response("<!doctype html><title>listeners fixture</title>", {
			headers: { "content-type": "text/html" },
		});
	},
});
const baseUrl = `http://127.0.0.1:${server.port}`;

const FETCH_BASE = `await page.evaluate(url => fetch(url).then(response => response.text()), ${JSON.stringify(`${baseUrl}/`)});`;
const countOf = (type: string) => `return page.listenerCount(${JSON.stringify(type)});`;

/** A fresh host with tab `name` open on the fixture page; `run` runs code in that tab. */
async function openTab(name: string) {
	const host = browserHost();
	await host.invoke({ action: "open", name, url: `${baseUrl}/` });
	return <T = unknown>(code: string, extra?: object) => host.run<T>(name, code, extra);
}

afterAll(async () => {
	slowRelease.resolve();
	await disposeBrowsers();
	server.stop(true);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser run page listeners", () => {
	test("removes run-owned listeners and keeps worker listeners across runs", async () => {
		const run = await openTab("listeners");
		const baseline = await run<number>(countOf("console"));
		expect(baseline).toBeGreaterThan(0);
		const during = await run(`page.on("console", () => {}).once("console", () => {});
const added = page.listenerCount("console");
page.removeAllListeners();
return { added, cleared: page.listenerCount("console") };`);
		expect(during).toEqual({ added: baseline + 2, cleared: baseline });
		await run(`page.on("console", () => {}); return null;`);
		expect(await run(countOf("console"))).toBe(baseline);
	}, 30_000);

	test("an escaped page reference removes only the run's listeners", async () => {
		const run = await openTab("escaped");
		const counts = `return ["console", "request", "dialog"].map(type => page.listenerCount(type));`;
		const baseline = await run<number[]>(counts);
		const added = await run(`const real = page.mainFrame().page();
real.on("console", () => {}).once("console", () => {});
const added = real.listenerCount("console");
real.removeAllListeners();
return added;`);
		expect(added).toBe(baseline[0] + 2);
		expect(await run(counts)).toEqual(baseline);
	}, 30_000);

	test.each([
		{
			// Page `console` events never fire here (puppeteer does not enable Runtime); `request` does.
			name: "a run-owned handler adds while handling an event",
			type: "request",
			code: `const real = page.mainFrame().page();
const fired = Promise.withResolvers();
real.once("request", () => { real.on("request", () => {}); fired.resolve(); });
${FETCH_BASE}
await fired.promise;
return null;`,
			runs: 1,
		},
		{
			// Browser events arrive from the CDP socket, not from inside the run's code.
			name: "a browser event callback adds during the run",
			type: "console",
			code: `const fired = Promise.withResolvers();
browser.once("targetcreated", () => { page.on("console", () => {}).once("console", () => {}); fired.resolve(); });
const extra = await browser.newPage();
await fired.promise;
await extra.close();
return null;`,
			runs: 1,
		},
		{
			// A captured `tab.page` and `mainFrame().page()` reach the page without the run facade.
			name: "a browser event callback adds through raw page references",
			type: "console",
			code: `const captured = tab.page;
const fired = Promise.withResolvers();
browser.once("targetcreated", () => {
	captured.on("console", () => {});
	page.mainFrame().page().on("console", () => {}).once("console", () => {});
	fired.resolve();
});
const extra = await browser.newPage();
await fired.promise;
await extra.close();
return null;`,
			runs: 3,
		},
	])(
		"removes page listeners $name",
		async ({ type, code, runs }) => {
			const run = await openTab(`added-${crypto.randomUUID()}`);
			const baseline = await run(countOf(type));
			for (let i = 0; i < runs; i++) {
				await run(code);
				expect(await run(countOf(type))).toBe(baseline);
			}
		},
		30_000,
	);

	test("wildcard listeners receive the event type and payload", async () => {
		const run = await openTab("wildcard");
		const seen = await run(`const seen = Promise.withResolvers();
page.on("*", (type, payload) => { if (type === "request") seen.resolve(payload?.url()); });
${FETCH_BASE}
return await seen.promise;`);
		expect(seen).toBe(`${baseUrl}/`);
	}, 30_000);

	test("run listeners keep puppeteer's ordering, once cancellation, payloads and requests", async () => {
		const run = await openTab("contract");
		const result = await run(`const order = [];
const h = () => order.push("h");
const other = () => order.push("other");
page.on("contract", h).on("contract", other).on("contract", h).off("contract", h);
page.emit("contract", null);
let onceCalls = 0;
const counted = () => onceCalls++;
page.once("contract-once", counted).off("contract-once", counted);
page.emit("contract-once", null);
let reads = 0;
page.on("contract-payload", () => {});
page.emit("contract-payload", { get enqueueInterceptAction() { reads++; return undefined; } });
const seen = Promise.withResolvers();
page.once("request", request => seen.resolve(request));
${FETCH_BASE}
const requestPatched = Object.hasOwn(await seen.promise, "enqueueInterceptAction");
return { order, onceCalls, reads, requestPatched };`);
		// Puppeteer removes the first duplicate; a cancelled once still fires, as on a plain page;
		// requests, which the tab's request log keeps, are left as puppeteer made them.
		expect(result).toEqual({ order: ["other", "h"], onceCalls: 1, reads: 0, requestPatched: false });
	}, 30_000);

	test("puppeteer's own request subscriptions unsubscribe during a run", async () => {
		const run = await openTab("unsubscribe");
		const [before, after] = await run<number[][]>(
			`const count = () => ["requestfinished", "requestfailed", "response"].map(type => page.listenerCount(type));
const before = count();
await tab.evaluate(url => fetch(url).then(response => response.text()), ${JSON.stringify(`${baseUrl}/`)});
await page.waitForNetworkIdle({ idleTime: 200, timeout: 3000 });
return [before, count()];`,
		);
		expect(after).toEqual(before);
	}, 30_000);

	test("a request finishing after its run does not stall network idle in the next run", async () => {
		const run = await openTab("idle");
		await run(`const seen = page.waitForRequest(request => request.url().endsWith("/slow"));
await tab.evaluate(url => { void fetch(url); }, ${JSON.stringify(`${baseUrl}/slow`)});
await seen;
return null;`);
		slowRelease.resolve();
		expect(await run(`await page.waitForNetworkIdle({ idleTime: 200, timeout: 3000 });\nreturn "idle";`)).toBe(
			"idle",
		);
	}, 30_000);

	test("a run's async request handler resolves cooperative interception after it awaits", async () => {
		const run = await openTab("cooperative");
		const body = await run(
			`await page.setRequestInterception(true);
// A socket round trip: puppeteer has left its synchronous dispatch before the handler resolves.
page.on("request", async request => {
	await (await fetch(${JSON.stringify(`${baseUrl}/`)})).text();
	await request.continue({}, 0);
});
return await tab.evaluate(url => fetch(url).then(response => response.text()), ${JSON.stringify(`${baseUrl}/`)});`,
			{ timeout: 5 },
		);
		expect(body).toContain("listeners fixture");
	}, 30_000);
});
