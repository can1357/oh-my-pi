import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "bun:test";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { noFrameError } from "@oh-my-pi/pi-coding-agent/tools/browser/frames";
import { loadPuppeteer } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { navigateMainFrame } from "@oh-my-pi/pi-coding-agent/tools/browser/navigation";
import {
	acquireBrowser,
	getBrowsersMapForTest,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { decodePng } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import {
	acquireTab,
	releaseAllTabs,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { Page, WaitForOptions } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { chromiumHost } from "../helpers/Ucodingagen3";
import { htmlUrl } from "../helpers/Ucodingagen5";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const busy = Promise.withResolvers<void>();
const busyUntil = Promise.withResolvers<void>();
const server = Bun.serve({
	port: 0,
	// `/never-ends` must outlive the run budget instead of Bun's 10s idle cut.
	idleTimeout: 0,
	async fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === "/is-busy") {
			await busy.promise;
			return new Response("yes");
		}
		if (pathname === "/busy-until") {
			busy.resolve();
			await busyUntil.promise;
			return new Response("done");
		}
		if (pathname === "/busy") {
			// A synchronous request holds the page's only thread, as a long script would.
			return new Response(
				`<p>Busy page</p><script>addEventListener("load", () => setTimeout(() => { const wait = new XMLHttpRequest(); wait.open("GET", "/busy-until", false); wait.send(); }, 0));</script>`,
				{ headers: { "content-type": "text/html" } },
			);
		}
		if (pathname === "/never-ends") {
			// A frame document whose body never closes, like an ad or chat widget that keeps streaming.
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("<p>partial</p>"));
					},
				}),
				{ headers: { "content-type": "text/html" } },
			);
		}
		if (pathname === "/green") {
			return new Response(`<body style="background:green">`, { headers: { "content-type": "text/html" } });
		}
		if (pathname === "/unstyled") {
			return new Response(
				`<!doctype html><head><link rel="stylesheet" href="/never-ends"><script>window.config = 1;</script></head><body>Unstyled</body>`,
				{
					headers: { "content-type": "text/html" },
				},
			);
		}
		if (pathname === "/stuck-frame") {
			return new Response(`<!doctype html><title>stuck</title><iframe src="/never-ends"></iframe>`, {
				headers: { "content-type": "text/html" },
			});
		}
		if (pathname === "/late-frame") {
			return new Response(
				`<!doctype html><title>late</title><script>addEventListener("load", () => { const frame = document.createElement("iframe"); frame.src = "/never-ends"; document.body.append(frame); });</script>`,
				{ headers: { "content-type": "text/html" } },
			);
		}
		const iframe = `<iframe id="f" name="payment" srcdoc="<!doctype html><input id='in'><div id='out'>ready</div><script>document.querySelector('#in').addEventListener('input',e=>document.querySelector('#out').textContent=e.target.value)</script>"></iframe>`;
		const headers = { "content-type": "text/html" };
		if (pathname === "/card") return new Response(`<input aria-label="Card"><button>Pay</button>`, { headers });
		if (pathname === "/observe-frames") {
			// localhost and 127.0.0.1 are different sites, so the frame runs out of process.
			const card = `http://localhost:${new URL(request.url).port}/card`;
			return new Response(
				`<section id="checkout" aria-label="Checkout"><button>Main</button><iframe id="pay" src="${card}"></iframe></section><iframe srcdoc="<button>Outside</button>"></iframe>`,
				{ headers },
			);
		}
		if (pathname === "/frames-by-url") {
			const card = `http://localhost:${new URL(request.url).port}/card?token=s3cret&html`;
			return new Response(
				`<token></token><iframe name="card" src="/card?same"></iframe><iframe src="${card}"></iframe><iframe src="about:blank#s3cret"></iframe>`,
				{ headers },
			);
		}
		if (pathname === "/observe-shadow-frame") {
			const card = `http://localhost:${new URL(request.url).port}/card`;
			return new Response(
				`<section id="checkout"><button>Main</button><pay-widget></pay-widget></section><script>
					customElements.define("pay-widget", class extends HTMLElement {
						constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<iframe src="${card}"></iframe>'; }
					});
				</script>`,
				{ headers },
			);
		}
		return new Response(
			`<!doctype html><title>${pathname}</title><body data-path="${pathname}">${iframe}<script>
				sessionStorage.setItem('loads', String(Number(sessionStorage.getItem('loads') || 0) + 1));
				globalThis.confirmResult = null;
				globalThis.promptResult = null;
			</script></body>`,
			{ headers: { "content-type": "text/html" } },
		);
	},
});
const baseUrl = `http://127.0.0.1:${server.port}`;

const host = chromiumHost("browser-nav-frames-dialogs-test");
const url = (name: string) => `${baseUrl}/${name}`;

async function open(name: string, page = name) {
	const tab = host.tab(name);
	await tab.open(url(page));
	return tab;
}

interface ObservedElement {
	id: number;
	role: string;
	name: string;
}
const names = (elements: ObservedElement[]) => elements.map(({ role, name }) => `${role}:${name}`);

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	server.stop(true);
});

function fakePage(frame: { _lifecycleEvents: Set<string>; detached?: boolean }, closed = () => false): Page {
	return {
		mainFrame: () => frame,
		isClosed: closed,
		browser: () => ({ connected: true }),
	} as unknown as Page;
}

test.each(["frame detached", "page closed"])("stops an in-flight navigation when the %s", async kind => {
	let checks = 0;
	const lost = () => ++checks > 1;
	const page = fakePage(
		{
			_lifecycleEvents: new Set(),
			get detached() {
				return kind === "frame detached" && lost();
			},
		},
		() => kind === "page closed" && lost(),
	);
	await expect(navigateMainFrame(page, "load", 10_000, undefined, async () => null)).rejects.toThrow(
		"Navigating frame was detached",
	);
	expect(checks).toBe(2);
});

test("hands any waitUntil other than load/domcontentloaded to Puppeteer unchanged", async () => {
	const seen: unknown[] = [];
	const page = fakePage({ _lifecycleEvents: new Set() });
	const values: NonNullable<WaitForOptions["waitUntil"]>[] = ["networkidle0", ["load", "networkidle2"]];
	for (const waitUntil of values) {
		await navigateMainFrame(page, waitUntil, 1_000, undefined, async options => seen.push(options.waitUntil));
	}
	expect(seen).toEqual(["networkidle0", ["load", "networkidle2"]]);
});

test("lists a file: frame by its home-relative path, unescaped", () => {
	// A space the file URL escapes as %20, in a directory under the home directory the row shortens to ~.
	const url = pathToFileURL(path.join(os.homedir(), ".omp frame test", "child-one.html")).href;
	const refusal = noFrameError("child", [{ name: "", url }]).message;
	expect(refusal).toMatch(/~[\\/]\.omp frame test[\\/]child-one\.html/);
	expect(refusal).not.toContain(os.homedir());
});

test("lists a frame whose URL does not parse without its control characters", () => {
	const refusal = noFrameError("child", [{ name: "", url: "http://bad host/\u001b[31mred\tline\nnext" }]).message;
	expect(refusal).not.toMatch(/[\u001b\t]/);
	expect(refusal).toContain("red line next");
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser navigation, frames, and dialogs", () => {
	test("drives history and SPA navigation without reloading", async () => {
		const tab = await open("nav", "one");
		await tab.call("goto", url("two"));
		for (const [method, target] of [
			["back", "one"],
			["forward", "two"],
		] as const) {
			await tab.call(method);
			expect(await tab.call("url")).toBe(url(target));
		}
		const loads = "return await tab.evaluate(() => Number(sessionStorage.getItem('loads')));";
		const before = await tab.run<number>(loads);
		await tab.call("reload");
		expect(await tab.call("url")).toBe(url("two"));
		expect(await tab.run(loads)).toBe(before + 1);
		expect(await tab.call("pushState", url("spa"))).toBe(url("spa"));
		expect(await tab.run(loads)).toBe(before + 1);
	}, 30_000);

	test("keeps a tab's screenshots working after a page whose stylesheet never arrives", async () => {
		const tab = await open("unstyled", "one");
		// The script waits for the stylesheet, so a goto that gives up leaves a page with no body.
		await rejectionOf(tab.run(`await tab.goto(${JSON.stringify(url("unstyled"))});`, 2));
		await rejectionOf(tab.call("screenshot", { silent: true }));
		await tab.call("goto", url("green"));
		const { pixels } = await decodePng(
			await Bun.file(await tab.call<string>("screenshot", { format: "png", silent: true })).bytes(),
		);
		expect([...pixels.subarray(0, 3)]).toEqual([0, 128, 0]);
	}, 30_000);

	test("says that a screenshot of a page that stopped drawing is stale and not cut to the element", async () => {
		const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		const name = `stale-${crypto.randomUUID()}`;
		try {
			const target = htmlUrl('<!doctype html><div id="f" style="width:160px;height:80px;background:green"></div>');
			await acquireTab(name, browser, { url: target, timeoutMs: 20_000 });
			const notices: string[] = [];
			const { returnValue } = await runInTab(name, {
				// omp waits for a frame in its isolated world; there, none ever comes.
				code: `const poll = () => tab.screenshot({ selector: "#f", format: "png", silent: true, ifChanged: true });
await poll();
const realm = page.mainFrame().isolatedRealm();
await realm.evaluate(() => { globalThis.draw = requestAnimationFrame; globalThis.requestAnimationFrame = () => 0; });
const { path } = await poll();
await realm.evaluate(() => { globalThis.requestAnimationFrame = globalThis.draw; });
const { width, height } = page.viewport();
return { width, height, path, changedAfter: (await poll()).changed };`,
				timeoutMs: 20_000,
				session: {
					cwd: process.cwd(),
					hasUI: false,
					settings: Settings.isolated(),
					getSessionFile: () => null,
				} as never,
				onNotice: text => notices.push(text),
			});
			const shot = returnValue as { width: number; height: number; path: string; changedAfter: boolean };
			const { width, height } = await decodePng(await Bun.file(shot.path).bytes());
			expect(width / height).toBeCloseTo(shot.width / shot.height, 2);
			expect(notices.join("\n")).toMatch(/may be out of date.*whole viewport, not only the element/);
			// The element's own history never saw the stale capture.
			expect(shot.changedAfter).toBe(false);
		} finally {
			await releaseTab(name, { kill: true });
			await releaseBrowser(browser, { kill: true });
		}
	}, 30_000);

	test("navigates while a child frame never finishes loading", async () => {
		const tab = await open("stuck", "one");
		expect(
			await tab.run(
				`
			await tab.goto(${JSON.stringify(url("late-frame"))});
			const wait = { waitUntil: "domcontentloaded" };
			await tab.goto(${JSON.stringify(url("stuck-frame"))}, wait);
			await tab.back();
			await tab.forward(wait);
			await tab.reload(wait);
			return [tab.url(), await tab.evaluate(() => document.readyState)];
		`,
				10,
			),
		).toEqual([url("stuck-frame"), "interactive"]);
	}, 30_000);

	test("answers a finished call and keeps the tab while the page is busy", async () => {
		const tab = await open("busy", "one");
		// The run ends once the page's request holds its thread.
		const run = `await tab.goto(${JSON.stringify(url("busy"))}); return await (await fetch(${JSON.stringify(url("is-busy"))})).text();`;
		try {
			expect(await tab.run<string>(run, 3)).toBe("yes");
		} finally {
			busyUntil.resolve();
		}
		expect(await tab.call("text")).toBe("Busy page");
	}, 30_000);

	test("passes Playwright-style and array waitUntil values to Puppeteer for validation", async () => {
		const tab = await open("wait-values", "one");
		const [message, current] = await tab.run<[string, string]>(
			`
			let message = "";
			try { await tab.goto(${JSON.stringify(url("two"))}, { waitUntil: "networkidle" }); }
			catch (error) { message = String(error?.message ?? error); }
			await tab.goto(${JSON.stringify(url("three"))}, { waitUntil: ["load", "domcontentloaded"] });
			return [message, tab.url()];
		`,
			20,
		);
		expect(message).toContain("Unknown value for options.waitUntil: networkidle");
		expect(current).toBe(url("three"));
	}, 30_000);

	const waitForOpen = `return await wait(async () => {
		const state = await tab.dialog(); return state.open ? state : false;
	}, { timeout: 2000, interval: 10 });`;

	test("lets a run's own dialog listener settle the dialog before the tab's default", async () => {
		const tab = await open("own-dialogs", "card");
		// Before: the alert auto-accept won the race and the run's accept failed as an unhandled rejection.
		expect(
			await tab.run(
				'page.on("dialog", dialog => dialog.accept()); return await page.evaluate(() => { alert("hi"); return "continued"; });',
			),
		).toBe("continued");
		expect(
			await tab.run(
				'page.on("dialog", dialog => dialog.accept()); const answer = await page.evaluate(() => confirm("ok?")); return { answer, state: await tab.dialog() };',
			),
		).toEqual({ answer: true, state: { open: false } });
	}, 30_000);

	test("auto-accepts alerts, accepts pending confirm/prompt dialogs, and can auto-dismiss", async () => {
		const tab = await open("dialogs");
		expect(await tab.run('return await tab.evaluate(() => { alert("notice"); return "continued"; });')).toBe(
			"continued",
		);
		const cases = [
			{
				type: "confirm",
				prompt: 'confirm("continue?")',
				dialog: { message: "continue?" },
				reply: { accept: true },
				expected: true,
			},
			{
				type: "prompt",
				prompt: 'prompt("name?", "initial")',
				dialog: { message: "name?", defaultValue: "initial" },
				reply: { accept: true, text: "Ada" },
				expected: "Ada",
			},
		];
		for (const { type, prompt, dialog, reply, expected } of cases) {
			const opened = await tab.run(`await tab.evaluate(() => {
				requestAnimationFrame(() => { globalThis.answer = ${prompt}; });
			}); ${waitForOpen}`);
			expect(opened).toEqual({ open: true, type, ...dialog });
			await tab.call("handleDialog", reply);
			expect(await tab.run("return await tab.evaluate(() => globalThis.answer);")).toBe(expected);
		}
		await tab.call("setDialogs", "dismiss");
		expect(await tab.run('return await tab.evaluate(() => confirm("auto-dismissed"));')).toBe(false);
		await tab.call("setDialogs", null);
	}, 30_000);

	test("returns from a click that opens a confirm and fails page calls until it is answered", async () => {
		const tab = await open("confirm-click");
		const outcome = await tab.run<{ blocked: string; fast: boolean; answered: unknown }>(`
			await tab.evaluate(() => {
				const button = document.body.appendChild(document.createElement("button"));
				button.id = "leave";
				button.textContent = "Sign Out";
				button.onclick = () => { globalThis.answer = confirm("Leave?"); };
			});
			await tab.click("#leave");
			const started = Date.now();
			const blocked = await tab.text("body").then(() => "read", error => String(error));
			const fast = Date.now() - started < 2000;
			await tab.handleDialog({ accept: true });
			return { blocked, fast, answered: await tab.evaluate(() => globalThis.answer) };
		`);
		expect(outcome).toEqual({ blocked: expect.stringContaining("Leave?"), fast: true, answered: true });
	}, 30_000);

	test("forgets a confirm that another CDP client answered", async () => {
		const tab = await open("answered-elsewhere");
		const browser = Array.from(getBrowsersMapForTest().values()).find(entry => "wsEndpoint" in entry);
		if (!browser || !("wsEndpoint" in browser)) throw new Error("no managed Chromium");
		const other = await (await loadPuppeteer()).connect({ browserWSEndpoint: browser.wsEndpoint });
		try {
			const target = other.targets().find(entry => entry.url() === url("answered-elsewhere"));
			if (!target) throw new Error("tab target not found");
			const session = await target.createCDPSession();
			await session.send("Page.enable");
			await tab.run(`await tab.evaluate(() => {
				requestAnimationFrame(() => { globalThis.answer = confirm("Leave?"); });
			}); ${waitForOpen}`);
			await session.send("Page.handleJavaScriptDialog", { accept: false });
			expect(
				await tab.run(`
				await wait(async () => !(await tab.dialog()).open, { timeout: 2000, interval: 10 });
				return { dialog: await tab.dialog(), answered: await tab.evaluate(() => globalThis.answer) };
			`),
			).toEqual({ dialog: { open: false }, answered: false });
		} finally {
			await other.disconnect();
		}
	}, 30_000);

	test("scopes helpers to iframes in run and direct-call chains", async () => {
		const tab = await open("frames");
		const tree = await tab.call<{ name: string }[]>("frames");
		expect(tree.find(frame => frame.name === "payment")).toMatchObject({
			parentId: expect.any(String),
			selector: 'iframe[id="f"]',
		});
		expect(
			await tab.run(`
			const f = await tab.frame("#f");
			await f.fill("#in", "run");
			let invalid;
			try { await f.text(null); } catch (error) { invalid = error.message; }
			return [await f.text("#out"), await f.text(), invalid];
		`),
		).toEqual(["run", expect.stringContaining("run"), expect.stringContaining("selector must be a string")]);
		await tab.chain(["frame", "#f"], ["fill", "#in", "direct"]);
		expect(await tab.chain(["frame", "#f"], ["text", "#out"])).toBe("direct");
	}, 30_000);

	test("picks a frame by part of its URL, and lists the frames when the part fits several or none", async () => {
		const tab = await open("frames-by-url");
		const same = `${baseUrl}/card?same`;
		const cross = `http://localhost:${server.port}/card?token=s3cret&html`;
		const frameAt = (query: string) =>
			tab.run<string>(`
			try { return await (await tab.frame(${JSON.stringify(query)})).evaluate(() => location.href); }
			catch (error) { return error.message; }
		`);
		expect(await frameAt("localhost")).toBe(cross);
		expect(await frameAt("*localhost*/card*")).toBe(cross);
		// `token` is also a CSS selector, finding an element that holds no frame.
		expect(await frameAt("token")).toBe(cross);
		expect(await frameAt("html")).toBe(cross);
		// The frame named "card" wins over the URLs that contain "card".
		expect(await frameAt("card")).toBe(same);
		const cards = [`name "card", ${baseUrl}/card`, `localhost:${server.port}/card`];
		const ambiguous = await frameAt("/card");
		for (const card of cards) expect(ambiguous).toContain(card);
		expect(ambiguous).not.toContain("about:blank");
		// `*` is also a CSS selector, matching the page's root element; as a glob it fits every child frame.
		for (const query of ["checkout", "*"]) {
			const refusal = await frameAt(query);
			for (const card of [...cards, "about:blank"]) expect(refusal).toContain(card);
			expect(refusal).not.toContain("s3cret");
		}
	}, 30_000);

	test.each(["observe-frames", "observe-shadow-frame"])(
		"scoped observe includes the iframe in %s",
		async page => {
			const tab = await open(page);
			const scoped = await tab.call<{ elements: ObservedElement[] }>("observe", { selector: "#checkout" });
			const inside = ["button:Main", "textbox:Card", "button:Pay"];
			expect(names(scoped.elements)).toEqual(inside);
			if (page === "observe-shadow-frame") return;
			const all = await tab.call<{ elements: ObservedElement[] }>("observe", {});
			expect(names(all.elements)).toEqual([...inside, "button:Outside"]);
			await tab.chain(["id", all.elements.find(element => element.name === "Card")!.id], ["fill", "4242"]);
			expect(await tab.chain(["frame", "#pay"], ["value", "input"])).toBe("4242");
		},
		30_000,
	);

	test("lists managed tabs with live metadata and persistence", async () => {
		await host.tab("listed-one").open(url("one"), { persist: true });
		await open("listed-two", "two");
		const tabs = await host.list<{ name: string }[]>();
		expect(tabs.find(tab => tab.name === "listed-one")).toMatchObject({
			url: url("one"),
			title: "/one",
			targetId: expect.any(String),
			kind: "headless",
			persist: true,
		});
		expect(tabs.find(tab => tab.name === "listed-two")).toMatchObject({ url: url("two"), persist: false });
	}, 30_000);

	test("cancelling a goto stops the load and removes the run's page listeners", async () => {
		const requested = Promise.withResolvers<AbortSignal>();
		using slow = Bun.serve({
			port: 0,
			idleTimeout: 0,
			fetch(request) {
				requested.resolve(request.signal);
				return Promise.withResolvers<Response>().promise;
			},
		});
		const tab = await open("cancelled", "one");
		const abort = new AbortController();
		const run = tab.run(
			`
			page.on("requestfailed", () => { globalThis.failedCalls = (globalThis.failedCalls ?? 0) + 1; page.url(); });
			await tab.goto("http://127.0.0.1:${slow.port}/slow");
		`,
			undefined,
			abort.signal,
		);
		const request = await requested.promise;
		const dropped = new Promise<string>(resolve => {
			if (request.aborted) resolve("stopped");
			else request.addEventListener("abort", () => resolve("stopped"), { once: true });
		});
		abort.abort();
		expect(await rejectionOf(run)).toMatchObject({ message: "Operation aborted" });
		await expect(Promise.race([dropped, Bun.sleep(5_000).then(() => "still loading")])).resolves.toBe("stopped");
		expect(await tab.run("return { url: page.url(), failedCalls: globalThis.failedCalls ?? 0 };")).toEqual({
			url: url("one"),
			failedCalls: 0,
		});
	}, 30_000);
});
