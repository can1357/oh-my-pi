import * as fs from "node:fs/promises";
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { batchCheckInViewport } from "@oh-my-pi/pi-coding-agent/tools/browser/element-geometry";
import { BrowserNetworkManager } from "@oh-my-pi/pi-coding-agent/tools/browser/network";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { decodePng } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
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
		const url = new URL(request.url);
		const { pathname, port } = url;
		const link = (target: string) => `<a href="http://localhost:${port}/${target}">Next</a>`;
		const label = url.searchParams.get("label") ?? "Iframe";
		const pages: Record<string, string> = {
			"/first": link("second") + buttons(BUTTONS, "first"),
			"/second": buttons(BUTTONS * 2, "second"),
			"/cached": link("left") + buttons(BUTTONS * 2, "cached"),
			"/left": buttons(BUTTONS, "left"),
			"/iframe-child": `<!doctype html><html><body style="margin:0">
				<button id="if-vis" style="margin:10px;width:90px;height:30px" onclick="document.title='${label}-clicked'">${label}Visible</button>
				<div style="height:400px"></div>
				<button id="if-off" style="width:90px;height:30px">${label}Offscreen</button>
			</body></html>`,
			"/scaled-child": `<!doctype html><html><body style="margin:0">
				<div style="height:200px"></div>
				<button style="width:120px;height:40px">ScaledIframeVisible</button>
				<div style="height:210px"></div>
				<button style="width:120px;height:40px">ScaledIframeOffscreen</button>
			</body></html>`,
			"/annotate-child": `<!doctype html><html><body style="margin:0;background:white">
				<button style="position:absolute;left:40px;top:40px;width:160px;height:60px;background:white;border:1px solid #ccc">ScaledTarget</button>
			</body></html>`,
			"/annotate": `<!doctype html><html><body style="margin:0;background:white;width:800px;height:600px;overflow:hidden">
				<button id="target" onclick="document.title='annotated-target'" style="position:absolute;left:100px;top:120px;width:140px;height:40px;background:white;border:1px solid #ccc">MainTarget</button>
				<iframe src="/annotate-child" style="position:absolute;left:360px;top:120px;width:300px;height:200px;border:0;transform:scale(0.5);transform-origin:top left"></iframe>
				<div style="position:absolute;left:0;top:360px">${buttons(120, "filler")}</div>
			</body></html>`,
			"/tampered": `<!doctype html><html><body style="margin:0;background:white;width:800px;height:600px">
				<button id="real-btn" style="position:absolute;left:100px;top:120px;width:140px;height:40px;background:white;border:1px solid #ccc">TamperProof</button>
				<script>
					window.IntersectionObserver = function () { throw new Error("page-world IO hijacked"); };
					Element.prototype.getBoundingClientRect = function () {
						return { x: 9999, y: 9999, left: 9999, top: 9999, right: 10000, bottom: 10000, width: 1, height: 1 };
					};
				</script>
			</body></html>`,
			"/geometry": `<!doctype html><html><body style="margin:0;height:2000px">
				<button id="top-off" style="width:100px;height:40px">TopOffscreen</button>
				<button id="hidden" style="display:none;width:100px;height:40px">DisplayNone</button>
				<button id="fixed-btn" style="position:fixed;top:15px;left:25px;width:100px;height:35px">FixedVisible</button>
				<div style="height:220px">
					<button id="sticky-btn" style="position:sticky;top:10px;width:100px;height:35px">StickyVisible</button>
				</div>
				<div style="width:200px;height:60px;overflow:hidden;position:relative">
					<button id="clipped-btn" style="margin-top:120px;width:90px;height:30px">OverflowClipped</button>
				</div>
				<div style="width:200px;height:60px;overflow:hidden">
					<button id="fixed-escape" style="position:fixed;top:65px;left:25px;width:110px;height:35px">FixedEscapesClip</button>
				</div>
				<div style="position:fixed;left:220px;top:15px;width:400px;height:50px;clip-path:inset(0 90% 0 0)">
					<button style="position:absolute;left:5px;top:5px;width:30px;height:30px">ClipPathVisible</button>
					<button style="position:absolute;left:200px;top:5px;width:100px;height:30px">ClipPathHidden</button>
				</div>
				<div id="shadow-host"></div>
				<iframe src="/iframe-child?label=SameOrigin" style="margin-left:40px;border:10px solid #000;padding:5px;width:200px;height:100px"></iframe>
				<iframe src="http://localhost:${port}/iframe-child?label=Oopif" style="margin-left:40px;border:6px solid #333;width:200px;height:100px"></iframe>
				<iframe src="/scaled-child" style="position:absolute;left:40px;top:570px;width:300px;height:300px;border:0;transform:scale(0.5);transform-origin:top left"></iframe>
				<div style="height:1200px"></div>
				<button id="bottom-off" style="width:100px;height:40px">BottomOffscreen</button>
				<script>
					const sr = document.getElementById("shadow-host").attachShadow({ mode: "open" });
					sr.innerHTML = '<button style="width:110px;height:35px">ShadowVisible</button>';
				</script>
			</body></html>`,
		};
		const body = pages[pathname];
		if (body === undefined) return new Response("not found", { status: 404 });
		if (
			pathname === "/geometry" ||
			pathname === "/iframe-child" ||
			pathname === "/scaled-child" ||
			pathname === "/annotate" ||
			pathname === "/annotate-child" ||
			pathname === "/tampered"
		) {
			return new Response(body, { headers: { "content-type": "text/html" } });
		}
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

	it("batches viewportOnly via Chromium IntersectionObserver across scroll, clip-path, transformed iframes, Shadow DOM, and OOPIFs", async () => {
		const result = (await runOnPage(
			`http://127.0.0.1:${server.port}/geometry`,
			`
					await page.setViewport({ width: 800, height: 600 });
					await page.evaluate(() => window.scrollTo(0, 120));
					const mainClient = page.mainFrame().client;
					const oopifFrame = page.mainFrame().childFrames().find(f => f.url().includes("localhost"));
					const clients = [mainClient, ...(oopifFrame && oopifFrame.client !== mainClient ? [oopifFrame.client] : [])];
					const originals = clients.map(c => c.send);
					let callFunctionOn = 0;
					for (let i = 0; i < clients.length; i++) {
						const orig = originals[i];
						clients[i].send = function (method, ...args) {
							if (method === "Runtime.callFunctionOn") callFunctionOn++;
							return orig.call(this, method, ...args);
						};
					}
					let observation;
					try {
						observation = await tab.observe({ viewportOnly: true });
					} finally {
						for (let i = 0; i < clients.length; i++) clients[i].send = originals[i];
					}
					const names = observation.elements.map(e => e.name);
					const oopifBtn = observation.elements.find(e => e.name === "OopifVisible");
					await (await tab.id(oopifBtn.id)).click();
					const oopifTitle = oopifFrame ? await oopifFrame.title() : null;
					const rootObs = await tab.observe({ includeAll: true, viewportOnly: true });
					return {
						callFunctionOn,
						names,
						oopifPresent: Boolean(oopifFrame),
						oopifTitle,
						rootRole: rootObs.elements[0]?.role,
					};
				`,
		)) as {
			callFunctionOn: number;
			names: string[];
			oopifPresent: boolean;
			oopifTitle: string | null;
			rootRole: string | undefined;
		};
		expect(result.oopifPresent).toBe(true);
		// Batched per frame (4 frames), not one call per element.
		expect(result.callFunctionOn).toBeLessThanOrEqual(12);
		expect(result.names).toContain("FixedVisible");
		expect(result.names).toContain("StickyVisible");
		expect(result.names).toContain("FixedEscapesClip");
		expect(result.names).toContain("ClipPathVisible");
		expect(result.names).toContain("ShadowVisible");
		expect(result.names).toContain("SameOriginVisible");
		expect(result.names).toContain("OopifVisible");
		expect(result.names).toContain("ScaledIframeVisible");
		expect(result.names).not.toContain("TopOffscreen");
		expect(result.names).not.toContain("DisplayNone");
		expect(result.names).not.toContain("OverflowClipped");
		expect(result.names).not.toContain("ClipPathHidden");
		expect(result.names).not.toContain("SameOriginOffscreen");
		expect(result.names).not.toContain("OopifOffscreen");
		expect(result.names).not.toContain("ScaledIframeOffscreen");
		expect(result.names).not.toContain("BottomOffscreen");
		expect(result.oopifTitle).toBe("Oopif-clicked");
		expect(result.rootRole).toBe("RootWebArea");
	}, 45_000);

	it("rejects stale batch geometry when a cross-renderer navigation commits between the AX snapshot and geometry pass", async () => {
		const result = (await runOnPage(
			`http://127.0.0.1:${server.port}/first`,
			`
					const secondUrl = "http://localhost:${server.port}/second";
					const acc = page.mainFrame().accessibility;
					const origSnap = acc.snapshot.bind(acc);
					let navigated = false;
					acc.snapshot = async function (...args) {
						const snap = await origSnap(...args);
						if (!navigated) {
							navigated = true;
							await page.goto(secondUrl, { waitUntil: "load" });
						}
						return snap;
					};
					let obsAfterNav;
					try {
						obsAfterNav = await tab.observe({ viewportOnly: true });
					} finally {
						acc.snapshot = origSnap;
					}

					// Repeat for screenshot({ annotate: true }): commit a new renderer between AX snapshot and box batch.
					await page.goto("http://127.0.0.1:${server.port}/first", { waitUntil: "load" });
					let navigatedForShot = false;
					acc.snapshot = async function (...args) {
						const snap = await origSnap(...args);
						if (!navigatedForShot) {
							navigatedForShot = true;
							await page.goto(secondUrl, { waitUntil: "load" });
						}
						return snap;
					};
					let shotPath;
					try {
						shotPath = await tab.screenshot({ annotate: true, silent: true, format: "png" });
					} finally {
						acc.snapshot = origSnap;
					}
					return { obsCount: obsAfterNav.elements.length, shotPath };
				`,
		)) as { obsCount: number; shotPath: string };
		expect(result.obsCount).toBe(0);
		const image = await decodePng(new Uint8Array(await fs.readFile(result.shotPath)));
		let magentaPixels = 0;
		for (let i = 0; i < image.pixels.length; i += 4) {
			if (image.pixels[i]! > 230 && image.pixels[i + 1]! < 70 && image.pixels[i + 2]! > 190) magentaPixels++;
		}
		expect(magentaPixels).toBe(0);
	}, 45_000);

	it("batches screenshot annotation in CSS pixels and draws outlines over both main-frame and scaled-iframe targets", async () => {
		const result = (await runOnPage(
			`http://127.0.0.1:${server.port}/annotate`,
			`
					await page.setViewport({ width: 800, height: 600 });
					const client = page.mainFrame().client;
					const orig = client.send;
					let callFunctionOn = 0;
					client.send = function (method, ...args) {
						if (method === "Runtime.callFunctionOn") callFunctionOn++;
						return orig.call(this, method, ...args);
					};
					let shotPath;
					try {
						shotPath = await tab.screenshot({ annotate: true, silent: true, format: "png" });
					} finally {
						client.send = orig;
					}
					await (await tab.id(1)).click();
					return { callFunctionOn, shotPath, title: await tab.title() };
				`,
		)) as { callFunctionOn: number; shotPath: string; title: string };
		// Batched across 122 controls (main + scaled iframe), not 122+ per-element boundingBox() calls.
		expect(result.callFunctionOn).toBeLessThan(25);
		expect(result.title).toBe("annotated-target");

		const image = await decodePng(new Uint8Array(await fs.readFile(result.shotPath)));
		const countMagenta = (x0: number, y0: number, x1: number, y1: number): number => {
			let hits = 0;
			for (let y = Math.max(0, y0); y <= Math.min(image.height - 1, y1); y++) {
				for (let x = Math.max(0, x0); x <= Math.min(image.width - 1, x1); x++) {
					const idx = (y * image.width + x) * 4;
					if (image.pixels[idx]! > 230 && image.pixels[idx + 1]! < 70 && image.pixels[idx + 2]! > 190) hits++;
				}
			}
			return hits;
		};
		// MainTarget sits at (100, 120) 140x40 -> top outline border runs along x=100..240, y=120..122.
		expect(countMagenta(100, 119, 240, 123)).toBeGreaterThan(80);
		// ScaledTarget sits at child (40, 40) 160x60 inside scale(0.5) iframe at (360, 120) -> main-frame (380, 140) 80x30.
		expect(countMagenta(380, 139, 460, 143)).toBeGreaterThan(40);
		// Confirm outline did NOT land at the unscaled child top-edge y=160..162 inside x=400..520 (outside scaled box bottom y=170).
		expect(countMagenta(470, 159, 550, 163)).toBe(0);
	}, 45_000);

	it("ignores page-world overrides of IntersectionObserver and getBoundingClientRect via the isolated realm", async () => {
		const result = (await runOnPage(
			`http://127.0.0.1:${server.port}/tampered`,
			`
					await page.setViewport({ width: 800, height: 600 });
					const obs = await tab.observe({ viewportOnly: true });
					const shotPath = await tab.screenshot({ annotate: true, silent: true, format: "png" });
					return { names: obs.elements.map(e => e.name), shotPath };
				`,
		)) as { names: string[]; shotPath: string };
		expect(result.names).toEqual(["TamperProof"]);
		const image = await decodePng(new Uint8Array(await fs.readFile(result.shotPath)));
		let hits = 0;
		for (let y = 119; y <= 123; y++) {
			for (let x = 100; x <= 240; x++) {
				const idx = (y * image.width + x) * 4;
				if (image.pixels[idx]! > 230 && image.pixels[idx + 1]! < 70 && image.pixels[idx + 2]! > 190) hits++;
			}
		}
		expect(hits).toBeGreaterThan(80);
	}, 45_000);

	it("disposes late-resolving handles when a batch check aborts mid-resolution", async () => {
		const ac = new AbortController();
		let disposed = 0;
		const disposedDone = Promise.withResolvers<void>();
		const deferred = Promise.withResolvers<{ dispose(): Promise<void> }>();
		const fakeFrame = {
			_loaderId: "loader-1",
			isolatedRealm: () => ({
				adoptBackendNode: () => deferred.promise,
				evaluate: () => Promise.resolve([true]),
			}),
		};
		const pending = batchCheckInViewport(
			[{ frame: fakeFrame as never, backendNodeId: 42, loaderId: "loader-1" }],
			ac.signal,
		);
		ac.abort(new Error("cancelled"));
		await expect(pending).rejects.toThrow();
		deferred.resolve({
			dispose: async () => {
				disposed += 1;
				disposedDone.resolve();
			},
		});
		await disposedDone.promise;
		expect(disposed).toBe(1);
	});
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
});
