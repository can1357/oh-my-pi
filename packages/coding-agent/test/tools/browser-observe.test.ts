import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { once } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BrowserNetworkManager } from "@oh-my-pi/pi-coding-agent/tools/browser/network";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { acquireTab, releaseTab, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

const BUTTONS = 200;

function buttons(count: number, label: string): string {
	return Array.from(
		{ length: count },
		(_, i) => `<button onclick="document.title = '${label} ${i}'">Item ${i}</button>`,
	).join("");
}

const PAGE = `data:text/html,${encodeURIComponent(buttons(BUTTONS, "clicked"))}`;

/**
 * Pages served on 127.0.0.1 link to localhost, a different site, so following the link moves the tab
 * to a new renderer that numbers its nodes from scratch. The page navigated to has at least as many
 * nodes as the one observed, so every id the observed page handed out names a node there too.
 */
const server = Bun.serve({
	port: 0,
	fetch(request) {
		const { pathname, port } = new URL(request.url);
		const link = (target: string) => `<a href="http://localhost:${port}/${target}">Next</a>`;
		const pages: Record<string, string> = {
			"/first": link("second") + buttons(BUTTONS, "first"),
			"/second": buttons(BUTTONS * 2, "second"),
			"/cached": link("left") + buttons(BUTTONS * 2, "cached"),
			"/left": buttons(BUTTONS, "left"),
		};
		const body = pages[pathname];
		if (body === undefined) return new Response("not found", { status: 404 });
		const restored = `<script>addEventListener("pageshow", e => { if (e.persisted) document.title = "restored"; })</script>`;
		return new Response(restored + body, { headers: { "content-type": "text/html" } });
	},
});

afterAll(() => {
	server.stop(true);
});

async function runOnPage(url: string, code: string, timeoutMs = 20_000): Promise<unknown> {
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
	const name = `observe-${process.pid}`;
	const session = {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
	} as unknown as ToolSession;
	try {
		await acquireTab(name, browser, { url, timeoutMs: 30_000 });
		const result = await runInTab(name, { code, timeoutMs, session });
		return result.returnValue;
	} finally {
		await releaseTab(name, { kill: true });
		if (browser.browser.connected) await releaseBrowser(browser, { kill: true });
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser observe", () => {
	it("lists elements without resolving each one and resolves an id only when it is used", async () => {
		const result = await runOnPage(
			PAGE,
			`
					const client = page.mainFrame().client;
					const send = client.send;
					let resolved = 0;
					client.send = function (method, ...args) {
						if (method === "DOM.resolveNode") resolved++;
						return send.call(this, method, ...args);
					};
					let observation;
					try {
						observation = await tab.observe();
					} finally {
						client.send = send;
					}
					await (await tab.id(observation.elements[7].id)).click();
					const title = await tab.title();
					await tab.evaluate(() => document.querySelectorAll("button")[9].remove());
					let removed = "resolved";
					try {
						await tab.id(observation.elements[9].id);
					} catch (error) {
						removed = error.message;
					}
					return { listed: observation.elements.length, resolved, title, removed };
				`,
		);
		expect(result).toEqual({
			listed: BUTTONS,
			resolved: 0,
			title: "clicked 7",
			removed: "Element id 10 is stale. Run tab.observe() again.",
		});
	}, 45_000);

	it("reports an unresolved id stale once a link has taken the page to another site", async () => {
		const result = (await runOnPage(
			`http://127.0.0.1:${server.port}/first`,
			`
					const observation = await tab.observe();
					const link = observation.elements.find(entry => entry.role === "link");
					const button = observation.elements.find(entry => entry.name === "Item 7");
					await Promise.all([page.waitForNavigation(), (await tab.id(link.id)).click()]);
					// Have the new renderer hand out backend node ids, as accessibility or layout tracking would.
					await page.accessibility.snapshot();
					let outcome;
					try {
						await (await tab.id(button.id)).click();
						outcome = "clicked " + (await tab.title());
					} catch (error) {
						outcome = error.message;
					}
					return { url: page.url(), id: button.id, outcome };
				`,
		)) as { url: string; id: number; outcome: string };
		expect(result.url).toBe(`http://localhost:${server.port}/second`);
		expect(result.outcome).toBe(`Element id ${result.id} is stale. Run tab.observe() again.`);
	}, 45_000);

	it("forgets ids observed on a page the back/forward cache has replaced", async () => {
		const result = (await runOnPage(
			`http://127.0.0.1:${server.port}/cached`,
			`
					const link = (await tab.observe()).elements.find(entry => entry.role === "link");
					await Promise.all([page.waitForNavigation(), (await tab.id(link.id)).click()]);
					const button = (await tab.observe()).elements.find(entry => entry.name === "Item 7");
					await page.goBack();
					const title = await tab.title();
					await page.accessibility.snapshot();
					let outcome;
					try {
						await (await tab.id(button.id)).click();
						outcome = "clicked " + (await tab.title());
					} catch (error) {
						outcome = error.message;
					}
					return { title, id: button.id, outcome };
				`,
		)) as { title: string; id: number; outcome: string };
		expect(result.title).toBe("restored");
		expect(result.outcome).toBe(`Unknown element id ${result.id}. Run tab.observe() to refresh the element list.`);
	}, 45_000);

	it("resolves the document root listed by includeAll without dropping the other ids", async () => {
		const result = await runOnPage(
			PAGE,
			`
					const observation = await tab.observe({ includeAll: true });
					const root = observation.elements[0];
					const nodeType = await (await tab.id(root.id)).evaluate(node => node.nodeType);
					const button = observation.elements.find(entry => entry.role === "button" && entry.name === "Item 7");
					await (await tab.id(button.id)).click();
					return { role: root.role, nodeType, title: await tab.title() };
				`,
		);
		expect(result).toEqual({ role: "RootWebArea", nodeType: 9, title: "clicked 7" });
	}, 45_000);
});

/**
 * Save answers at once (delay it with `page.emulateNetworkConditions`); Hang starts a request the
 * server holds until the test ends, like a long poll or a hung API. The page's `startPoll()` opens such a
 * request itself and, on the page's own timer, marks the body `data-late` 2.5 s later: short of the 3 s
 * bound, so a read shows whether it waited for that request.
 */
function saveServer() {
	const held = new Set<() => void>();
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/saved") return new Response("Saved");
			if (pathname === "/hold") {
				const { promise, resolve } = Promise.withResolvers<void>();
				held.add(resolve);
				await promise;
				return new Response("released");
			}
			return new Response(
				`<button id="save" onclick="fetch('/saved').then(r => r.text()).then(t => document.body.append(Object.assign(document.createElement('button'), { textContent: t })))">Save</button>` +
					`<button id="hang" onclick="fetch('/hold')">Hang</button>` +
					`<script>function startPoll() { fetch('/hold'); setTimeout(() => { document.body.dataset.late = 'late'; }, 2500); }</script>`,
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/`,
		stop() {
			for (const release of held) release();
			server.stop(true);
		},
	};
}

const NAMES = "(await tab.observe()).elements.map(element => element.name)";

async function runOnSavePage(code: string, timeoutMs?: number): Promise<unknown> {
	const pages = saveServer();
	try {
		return await runOnPage(pages.url, code, timeoutMs);
	} finally {
		pages.stop();
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser observe after an action", () => {
	it("waits for a click's fetch after clearing the readable request log", async () => {
		expect(
			await runOnSavePage(`
				await page.emulateNetworkConditions({ download: -1, upload: -1, latency: 600 });
				await tab.click("#save");
				await tab.clearRequests();
				return ${NAMES};
			`),
		).toEqual(["Save", "Hang", "Saved"]);
	}, 45_000);

	it("joins an active look across a second action without dropping the first fetch", async () => {
		expect(
			await runOnSavePage(
				`
				await page.emulateNetworkConditions({ download: -1, upload: -1, latency: 900 });
				await tab.click("#save");
				const first = tab.observe();
				await tab.click("body");
				const second = tab.observe();
				return (await Promise.all([first, second])).map(look => look.elements.map(element => element.name));
			`,
				10_000,
			),
		).toEqual([
			["Save", "Hang", "Saved"],
			["Save", "Hang", "Saved"],
		]);
	}, 45_000);

	it("waits for quiet DOM in same-origin and cross-origin child frames", async () => {
		// Real Chromium mutation delivery and quiet-window timing cannot use the runner's fake clock.
		const child = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					`<button onclick="let n = 0; const timer = setInterval(() => { this.textContent = ++n === 6 ? 'Done' : 'Working ' + n; if (n === 6) clearInterval(timer); }, 80)">Start</button>`,
					{ headers: { "content-type": "text/html" } },
				),
		});
		const parent = Bun.serve({
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname === "/child") return child.fetch(request);
				return new Response(
					`<iframe src="/child"></iframe><iframe src="http://localhost:${child.port}/"></iframe>`,
					{ headers: { "content-type": "text/html" } },
				);
			},
		});
		try {
			const result = await runOnPage(
				`http://127.0.0.1:${parent.port}/`,
				`
						const frames = page.frames().filter(frame => frame !== page.mainFrame());
						const results = [];
						for (const frame of frames) {
							await (await tab.frame(frame.url())).click("button");
							results.push((await tab.observe()).elements.map(element => element.name));
						}
						return results;
					`,
			);
			expect(result).toEqual([
				["Done", "Start"],
				["Done", "Done"],
			]);
		} finally {
			parent.stop(true);
			child.stop(true);
		}
	}, 45_000);

	it("reads the page within a short cell when the click's request never answers", async () => {
		expect(await runOnSavePage(`await tab.click("#hang"); return ${NAMES};`, 3_000)).toEqual(["Save", "Hang"]);
	}, 45_000);

	it("does not wait for a request that was already open before the action", async () => {
		expect(
			await runOnSavePage(`
				await tab.observe();
				const sent = page.waitForRequest(request => request.url().endsWith("/hold"));
				await tab.evaluate(() => startPoll());
				await sent;
				await tab.click("#save");
				const names = ${NAMES};
				return [names, await page.evaluate(() => document.body.dataset.late ?? "early")];
			`),
		).toEqual([["Save", "Hang", "Saved"], "early"]);
	}, 45_000);

	it("excludes an earlier request in the same clock tick but waits for the action's request", async () => {
		const pages = saveServer();
		const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
		const page = await browser.browser.newPage();
		const network = new BrowserNetworkManager(page);
		try {
			await page.goto(pages.url);
			await network.start();
			// Both requests and the action boundary share one clock tick.
			const clock = spyOn(Date, "now").mockReturnValue(1_000);
			try {
				const earlier = page.waitForRequest(request => request.url().endsWith("/hold"));
				await page.click("#hang");
				await earlier;
				const since = network.nextRequestSeq;
				expect(network.hasPendingRequests(since)).toBe(false);
				const started = page.waitForRequest(request => request.url().endsWith("/hold"));
				await page.click("#hang");
				await started;
				expect(network.hasPendingRequests(since)).toBe(true);
				network.requests({ clear: true });
				expect(network.hasPendingRequests(since)).toBe(true);
				await page.evaluate(() =>
					Promise.all(Array.from({ length: 205 }, () => fetch("/saved").then(response => response.text()))),
				);
				expect(network.hasPendingRequests(since)).toBe(true);
			} finally {
				clock.mockRestore();
			}
		} finally {
			await network.close();
			await page.close();
			await releaseBrowser(browser, { kill: true });
			pages.stop();
		}
	}, 45_000);

	it("lets a reply the page never reads go a while after its whole body, not the first part of a compressed one", async () => {
		const body = "x".repeat(300);
		const gzipped = Bun.gzipSync("x".repeat(100_000));
		const { promise: rest, resolve: sendRest } = Promise.withResolvers<void>();
		const pages = http.createServer(async (request, response) => {
			if (request.url === "/") {
				response.setHeader("content-type", "text/html");
				response.end(
					`<link rel="icon" href="data:,"><button id="save" onclick="fetch('/save').then(r => r.ok)">Save</button>` +
						`<button id="read" onclick="fetch('/gzip').then(r => r.text())">Read</button>`,
				);
				return;
			}
			const [headers, reply] =
				request.url === "/gzip" ? [{ "content-encoding": "gzip" }, gzipped] : [{}, Buffer.from(body)];
			response.writeHead(200, { "cache-control": "no-store", "content-length": reply.length, ...headers });
			response.write(reply.subarray(0, -8));
			await rest;
			response.end(reply.subarray(-8));
		});
		await once(pages.listen(0, "127.0.0.1"), "listening");
		const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
		const page = await browser.browser.newPage();
		const network = new BrowserNetworkManager(page);
		let now = 1_000;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			await page.goto(`http://127.0.0.1:${(pages.address() as AddressInfo).port}/`);
			await network.start();
			const client = page.mainFrame().client;
			const bytesArrive = (count: number): Promise<void> => {
				const { promise, resolve } = Promise.withResolvers<void>();
				let received = 0;
				client.on("Network.dataReceived", event => {
					received += event.dataLength;
					if (received >= count) resolve();
				});
				return promise;
			};
			const compressed = network.nextRequestSeq;
			const decoded = bytesArrive(gzipped.length + 1);
			await page.click("#read");
			await decoded;
			now += 5_000;
			expect(network.hasPendingRequests(compressed)).toBe(true);

			const since = network.nextRequestSeq;
			const arrived = bytesArrive(body.length);
			const headers = page.waitForResponse(response => response.url().endsWith("/save"));
			await page.click("#save");
			await headers;
			now += 5_000;
			expect(network.hasPendingRequests(since)).toBe(true);
			sendRest();
			await arrived;
			now += 600;
			expect(network.hasPendingRequests(since)).toBe(true);
			now += 600;
			expect(network.hasPendingRequests(since)).toBe(false);
		} finally {
			clock.mockRestore();
			sendRest();
			await network.close();
			await page.close();
			await releaseBrowser(browser, { kill: true });
			pages.closeAllConnections();
			pages.close();
		}
	}, 45_000);
});
