import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import {
	acquireBrowser,
	holdBrowser,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { releaseTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import {
	WebMcpController,
	type WebMcpEventsResult,
	type WebMcpInvokeResult,
	type WebMcpListResult,
} from "@oh-my-pi/pi-coding-agent/tools/browser/webmcp";
import type { Page } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { chromiumHost } from "../helpers/Ucodingagen3";
import { chromiumAvailable } from "./chromium-probe";

const chromium = await chromiumAvailable();
const timeout = 30_000;
let headless: PuppeteerBrowserHandle | undefined;
const tab = chromiumHost("browser-webmcp-test").tab("webmcp");

beforeAll(async () => {
	if (!chromium) return;
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in browser)) throw new Error("Expected headless Chromium");
	holdBrowser(browser);
	headless = browser;
});
afterEach(async () => {
	await releaseTab("webmcp", { kill: false });
});
afterAll(async () => {
	await disposeAllVmContexts();
	if (headless) await releaseBrowser(headless, { kill: true });
});

async function openPage(url = "about:blank") {
	if (!headless?.browser.connected) throw new Error("Expected a connected headless browser");
	const page = await headless.browser.newPage();
	try {
		await page.goto(url);
		return { page, controller: new WebMcpController(page), [Symbol.asyncDispose]: () => page.close() };
	} catch (error) {
		await page.close();
		throw error;
	}
}

function serve(body: string | ((path: string) => string), hostname = "localhost") {
	const server = Bun.serve({
		port: 0,
		hostname,
		fetch: request =>
			new Response(`<!doctype html>${typeof body === "string" ? body : body(new URL(request.url).pathname)}`, {
				headers: { "content-type": "text/html" },
			}),
	});
	return { at: (path = "/") => `http://${hostname}:${server.port}${path}`, [Symbol.dispose]: () => server.stop(true) };
}

function registration(name: string, execute: string, schema = '{ type: "object" }') {
	return `context.registerTool({ name: ${JSON.stringify(name)}, description: "Page tool", inputSchema: ${schema}, execute: ${execute} })`;
}

function tools(title: string, ...registrations: string[]): string {
	return `<title>${title}</title><script>
		(async () => {
			const context = document.modelContext ?? navigator.modelContext;
			${registrations.map(code => `await ${code};`).join("\n")}
			document.title = ${JSON.stringify(title)};
		})();
	</script>`;
}

function denyMethod(page: Page, command: string, why = `'${command}' wasn't found`): () => void {
	const client = page.mainFrame().client;
	const send = client.send.bind(client) as (method: string, ...rest: unknown[]) => Promise<unknown>;
	const original = client.send;
	client.send = ((method: string, ...rest: unknown[]) => {
		if (method === command) return Promise.reject(new Error(`Protocol error (${method}): ${why}`));
		return send(method, ...rest);
	}) as typeof client.send;
	return () => {
		client.send = original;
	};
}

const list = (name?: string) => tab.call<WebMcpListResult>("webmcpList", ...(name ? [{ name }] : []));
const invoke = (name: string, args = {}) => tab.call<WebMcpInvokeResult>("webmcpInvoke", name, args);
const evalPage = <T = unknown>(expression: string) => tab.call<T>("evaluate", expression);
const insecure = "data:text/html,<title>insecure</title>";

describe.skipIf(!chromium)("browser WebMCP helpers", () => {
	it(
		"discovers native tools, exposes opted-in schema, and labels or bounds untrusted output",
		async () => {
			using site = serve(
				`<form toolname="search_form" tooldescription="Search"><input name="q"></form>${tools(
					"registered",
					registration(
						"sum",
						"({ left, right }) => ({ total: left + right })",
						'{ type: "object", properties: { left: { type: "number" }, right: { type: "number" } }, required: ["left", "right"] }',
					),
					registration("large", '() => "x".repeat(70 * 1024)'),
					registration("failure", '() => { throw new Error("PAGE_SENTINEL_FAILURE"); }'),
				)}`,
			);
			await tab.open(site.at());
			const names = ["failure", "large", "search_form", "sum"];
			const summary = await list();
			expect(summary).toMatchObject({ status: "ready", truncated: false, untrusted: true });
			expect(summary.tools.map(({ name }) => name)).toEqual(names);
			for (const tool of summary.tools) {
				expect(tool.origin).toBe(new URL(site.at()).origin);
				expect(tool.inputSchema).toBeUndefined();
			}
			expect((await list("sum")).tools).toEqual([
				expect.objectContaining({
					name: "sum",
					untrusted: true,
					inputSchema: expect.objectContaining({ type: "object", required: ["left", "right"] }),
				}),
			]);
			expect(await invoke("sum", { left: 20, right: 22 })).toEqual({
				ok: true,
				result: { total: 42 },
				untrusted: true,
			});
			const large = await invoke("large");
			expect(large).toMatchObject({ ok: true, truncated: true, untrusted: true });
			expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(64 * 1024);
			expect(await invoke("failure")).toMatchObject({
				ok: false,
				untrusted: true,
				error: expect.stringMatching(
					/BEGIN UNTRUSTED WEBMCP CONTENT[\s\S]*PAGE_SENTINEL_FAILURE[\s\S]*END UNTRUSTED WEBMCP CONTENT/,
				),
			});
			const events = await tab.call<WebMcpEventsResult>("webmcpEvents");
			expect(events).toMatchObject({ untrusted: true, truncated: false });
			expect(events.events.map(({ type, name }) => [type, name])).toEqual(names.map(name => ["registered", name]));
		},
		timeout,
	);

	it(
		"leaves platform APIs untouched and explains why they are unavailable on insecure pages",
		async () => {
			using site = serve("<title>secure</title>");
			const pageView = `JSON.stringify({
			ompGlobals: Object.getOwnPropertyNames(globalThis).filter(name => name.startsWith("__ompWebMcp")),
			nativeRegistration: typeof ModelContext === "undefined" ? null : /\\[native code\\]/.test(String(ModelContext.prototype.registerTool)),
			ownModelContext: [navigator, document].some(target => Object.hasOwn(target, "modelContext")),
			modelContext: "modelContext" in navigator || "modelContext" in document,
		})`;
			await tab.open(site.at());
			const secure = { ompGlobals: [], nativeRegistration: true, ownModelContext: false, modelContext: true };
			expect(JSON.parse(await evalPage<string>(pageView))).toEqual(secure);
			await list();
			expect(JSON.parse(await evalPage<string>(pageView))).toEqual(secure);
			await tab.call("goto", insecure);
			expect(JSON.parse(await evalPage<string>(pageView))).toEqual({
				...secure,
				nativeRegistration: null,
				modelContext: false,
			});
			await tab.close();
			await tab.open(insecure);
			const unavailable = await list();
			expect(unavailable).toMatchObject({ status: "unavailable", tools: [], untrusted: true });
			for (const cause of ["secure context", "origin trial", "--enable-features=WebMCP"])
				expect(unavailable.reason).toContain(cause);
			expect(String(await rejectionOf(invoke("missing")))).toContain("Chrome does not expose WebMCP to this page");
		},
		timeout,
	);

	it.each(["127.0.0.1", "localhost"])(
		"finds tools from the %s iframe and forgets them when it navigates",
		async hostname => {
			using child = serve(
				path =>
					path === "/plain"
						? "<title>plain</title>"
						: tools("child", registration("child_tool", "() => ({ from: location.origin })")),
				hostname,
			);
			using parent = serve(`<iframe allow="tools" src="${child.at()}" onload="document.title = 'loaded'"></iframe>`);
			await tab.open(parent.at());
			expect(await evalPage("document.title")).toBe("loaded");
			const from = new URL(child.at()).origin;
			expect((await list()).tools).toEqual([expect.objectContaining({ name: "child_tool", origin: from })]);
			expect(await invoke("child_tool")).toEqual({ ok: true, result: { from }, untrusted: true });
			await evalPage(`(() => {
			const { promise, resolve } = Promise.withResolvers();
			const frame = document.querySelector("iframe");
			frame.onload = resolve;
			frame.src = ${JSON.stringify(child.at("/plain"))};
			return promise.then(() => null);
		})()`);
			expect((await list()).tools).toEqual([]);
		},
		timeout,
	);

	it(
		"keeps the page alive when its same-site iframe is touched before navigating",
		async () => {
			using child = serve("<title>child</title>");
			using parent = serve(`<body><script>
			const frame = document.createElement("iframe");
			frame.onload = () => { document.title = "iframe loaded"; };
			frame.src = ${JSON.stringify(child.at())};
			document.body.appendChild(frame);
			frame.contentWindow.location.href;
			const context = document.modelContext ?? navigator.modelContext;
			window.surface = context.constructor.name;
			${registration("page_title", "() => ({ title: document.title })")};
		</script>`);
			await tab.open(parent.at(), { timeout: 10 });
			expect(await evalPage("window.surface")).toBe("ModelContext");
			expect((await list()).tools.map(tool => tool.name)).toEqual(["page_title"]);
			expect(await invoke("page_title")).toEqual({ ok: true, result: { title: "iframe loaded" }, untrusted: true });
		},
		timeout,
	);

	it(
		"replaces registrations across navigation and restores them after going back",
		async () => {
			using site = serve(path => tools(path.slice(1), registration(`${path.slice(1)}_tool`, "() => 1")));
			await using h = await openPage(site.at("/first"));
			const names = async () => (await h.controller.list()).tools.map(tool => tool.name);
			expect(await names()).toEqual(["first_tool"]);
			await h.page.goto(site.at("/second"));
			expect(await names()).toEqual(["second_tool"]);
			await h.page.goBack();
			expect(await names()).toEqual(["first_tool"]);
			expect((await h.controller.events()).events.map(({ type, name }) => [type, name])).toEqual([
				["registered", "first_tool"],
				["registered", "second_tool"],
				["unregistered", "first_tool"],
				["registered", "first_tool"],
				["unregistered", "second_tool"],
			]);
		},
		timeout,
	);

	it(
		"does not invoke an already-cancelled call and cancels one already running on the page",
		async () => {
			using site = serve(
				tools(
					"idle",
					registration("hang", '() => { document.title = "executed"; return Promise.withResolvers().promise; }'),
				),
			);
			await using h = await openPage(site.at());
			expect((await h.controller.list()).tools.map(tool => tool.name)).toEqual(["hang"]);
			expect(await rejectionOf(h.controller.invoke("hang", {}, {}, AbortSignal.abort()))).toBeInstanceOf(Error);
			expect(await h.page.title()).toBe("idle");
			const observer = await h.page.createCDPSession();
			const started = Promise.withResolvers<void>();
			const responded = Promise.withResolvers<string>();
			observer.on("WebMCP.toolInvoked", () => started.resolve());
			observer.on("WebMCP.toolResponded", event => responded.resolve(event.status));
			await observer.send("WebMCP.enable");
			try {
				const abort = new AbortController();
				const pending = h.controller.invoke("hang", {}, {}, abort.signal);
				await started.promise;
				abort.abort();
				expect(await rejectionOf(pending)).toBeInstanceOf(Error);
				expect(await responded.promise).toBe("Canceled");
			} finally {
				await observer.detach();
			}
		},
		timeout,
	);

	it(
		"stops following a cross-origin iframe's session after removal",
		async () => {
			using child = serve("<title>child</title>", "127.0.0.1");
			using site = serve(`<iframe src="${child.at()}"></iframe>`);
			await using h = await openPage(site.at());
			const frame = h.page.frames().find(frame => frame.client !== h.page.mainFrame().client);
			if (!frame) throw new Error("Expected cross-origin iframe in its own process");
			const { client } = frame;
			await h.controller.list();
			expect(client.listenerCount("WebMCP.toolsAdded")).toBe(1);
			await h.page.evaluate('document.querySelector("iframe").remove()');
			await h.controller.list();
			expect(client.listenerCount("WebMCP.toolsAdded")).toBe(0);
		},
		timeout,
	);

	it(
		"blames the browser version only when the actual CDP method is missing",
		async () => {
			using site = serve(tools("tool", registration("example", "() => 1")));
			await using h = await openPage(site.at());
			const missingFrame = "No frame with the given id wasn't found";
			const restore = denyMethod(h.page, "WebMCP.invokeTool", missingFrame);
			expect(await h.controller.invoke("example", {})).toMatchObject({
				ok: false,
				untrusted: true,
				error: expect.stringContaining(missingFrame),
			});
			restore();
			denyMethod(h.page, "WebMCP.invokeTool");
			expect(String(await rejectionOf(h.controller.invoke("example", {})))).toContain(
				"invoking needs Chrome 149 or newer",
			);
			await using old = await openPage();
			denyMethod(old.page, "WebMCP.enable");
			expect(await old.controller.list()).toMatchObject({
				status: "unavailable",
				tools: [],
				reason: expect.stringContaining("lacks the WebMCP domain"),
			});
		},
		timeout,
	);
});
