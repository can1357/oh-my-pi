import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { buildHarEntry } from "@oh-my-pi/pi-coding-agent/tools/browser/network";
import { getTab, releaseTab, type WebKitTabSession } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { toolSession } from "../helpers/Ucodingagen5";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { createFakeHost, type FakeHost } from "./webkit-fake-host";

// Ambient browser env of the developer's shell (and of an omp running the suite) must not pick the backend.
const ENV_KEYS = [
	"PI_BROWSER_WEBKIT",
	"PI_BROWSER_WEBKIT_PATH",
	"PI_BROWSER_RELAY",
	"PI_BROWSER_TERN",
	"PI_BROWSER_CMUX",
	"TERN_PANE_SOCKET",
	"TERN_PANE",
	"CMUX_SOCKET_PATH",
];
const TAB = "wk-observed";

let savedEnv: Map<string, string | undefined>;
let fake: FakeHost;
let tab: WebKitTabSession;

beforeEach(async () => {
	savedEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]));
	for (const key of ENV_KEYS) delete process.env[key];
	fake = await createFakeHost();
	process.env.PI_BROWSER_WEBKIT_PATH = fake.dir;
	const session = toolSession("/tmp", {
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "browser.enabled": true, "browser.relay": false, "tools.maxTimeout": 0 }),
	});
	await createBrowserPrelude(session).invoke(
		{ action: "open", name: TAB, timeout: 10 },
		{ session, toolCallId: "webkit-observation" },
	);
	const opened = getTab(TAB);
	if (opened?.backend !== "webkit") throw new Error("expected a WebKit tab");
	tab = opened;
});

afterEach(async () => {
	await releaseTab(TAB, { kill: false }).catch(() => undefined);
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await fake.remove();
});

/** The page-world script sources of the last `scripts` list the host was sent. */
async function pageScripts(): Promise<string[]> {
	const last = (await fake.requests()).findLast(request => request.op === "scripts");
	const scripts = (last?.scripts ?? []) as Array<{ source: string; world: string }>;
	return scripts.filter(script => script.world === "page").map(script => script.source);
}

/** Append engine events to the tab's block, as the host would. */
async function emit(events: Array<Record<string, unknown>>): Promise<void> {
	await tab.browser.webkit.client.request({ op: "emit", block: tab.ternTab.block, events });
}

/** A message a page-world capture script posted. */
function pageMessage(body: Record<string, unknown>): Record<string, unknown> {
	return {
		type: "message",
		world: "page",
		main: true,
		url: "https://site.example/",
		body: JSON.stringify({ omp: "tern", ...body }),
	};
}

const site = (suffix = "") => `https://site.example/${suffix}`;
const request = (id: number, url: string, headers: Record<string, string> = {}, method = "GET", main = false) => ({
	type: "request",
	id,
	url,
	method,
	headers,
	main,
});
const response = (id: number, url: string, opts: Record<string, unknown> = {}) => ({
	type: "response",
	id,
	url,
	status: 200,
	mime: "text/html",
	headers: {},
	main: false,
	...opts,
});
const finished = (id: number, length: number) => ({ type: "requestFinished", id, length });

function captureFetch(id: string, url: string, local: boolean) {
	return [
		pageMessage({ kind: "request", id, method: "GET", url, resourceType: "fetch", headers: {} }),
		pageMessage({ kind: "response", id, url, status: 200, headers: {}, routed: local, local }),
	] as const;
}

describe("a tab on a server that observes pages natively", () => {
	it("puts nothing in the page's world until a helper needs it, and takes the capture out again", async () => {
		// The open: every script list sent holds isolated-world scripts only, and nothing was evaluated in the page.
		const opening = await fake.requests();
		const lists = opening.filter(request => request.op === "scripts");
		expect(lists.length).toBeGreaterThan(0);
		for (const list of lists) {
			expect((list.scripts as Array<{ world: string }>).map(script => script.world)).not.toContain("page");
		}
		expect(opening.filter(request => request.op === "eval" && request.world === "page")).toEqual([]);

		// A route needs the capture script; it stays while any route is left.
		await tab.ternTab.route("**/api/**", { abort: true });
		const withRoute = await pageScripts();
		expect(withRoute).toHaveLength(1);
		expect(withRoute[0]).toContain("__ompTernCapture");
		await tab.ternTab.route(/tracking/, { abort: true });
		await tab.ternTab.unroute("**/api/**");
		expect(await pageScripts()).toHaveLength(1);
		await tab.ternTab.unroute(/tracking/);
		expect(await pageScripts()).toEqual([]);

		// So does an emulation the capture implements, until it is cleared.
		await tab.ternTab.emulate({ offline: true });
		expect((await pageScripts()).join("\n")).toContain("__ompTernCapture");
		await tab.ternTab.emulate({ offline: false });
		expect(await pageScripts()).toEqual([]);

		// The Web Vitals observers become a document-start script with the first vitals() call.
		await tab.ternTab.vitals({ reload: false });
		const withVitals = await pageScripts();
		expect(withVitals).toHaveLength(1);
		expect(withVitals[0]).toContain("__ompBrowserVitals");
	});

	it("reads console messages, page errors and every resource load from the engine's events", async () => {
		const script = site("app.js");
		const css = site("app.css");
		const pixel = "https://cdn.example/pixel.png";
		const failure = "A server with the specified hostname could not be found.";
		const jsError = "ReferenceError: Can't find variable: nope";
		await emit([
			{ type: "console", level: "warning", text: "careful", source: "console-api", url: script, line: 7 },
			{ type: "console", level: "error", text: jsError, source: "javascript", url: script, line: 9 },
			request(1, site(), { Accept: "text/html" }, "GET", true),
			response(1, site(), { main: true }),
			finished(1, 5120),
			request(2, css, { "Sec-Fetch-Dest": "style" }),
			response(2, css, { status: 404 }),
			request(3, pixel),
			{ type: "requestFailed", id: 3, url: pixel, error: failure },
		]);

		const logged = await tab.ternTab.console();
		expect(logged.entries).toMatchObject([
			{ type: "console", level: "warn", text: "careful", location: `${script}:7` },
		]);
		const errors = await tab.ternTab.errors();
		expect(errors.entries).toMatchObject([
			{
				type: "pageerror",
				text: jsError,
				location: `${script}:9`,
			},
			{
				type: "requestfailed",
				text: `${failure}: ${pixel}`,
			},
		]);

		const requests = await tab.ternTab.requests();
		expect(requests).toMatchObject([
			{
				url: "https://site.example/",
				resourceType: "document",
				status: 200,
				ok: true,
				sizes: { responseBody: 5120 },
			},
			// The request said what it was for; the 404 page's MIME type does not change that.
			{ url: "https://site.example/app.css", resourceType: "stylesheet", status: 404, ok: false },
			{
				url: pixel,
				failureText: failure,
			},
		]);
		expect(requests[0]?.requestHeaders).toEqual({ accept: "text/html" });
		// The engine keeps no bodies: the record comes back without one.
		const detail = await tab.ternTab.request(requests[0]!.id);
		expect(detail.status).toBe(200);
		expect(detail.body).toBeUndefined();
	});

	it("tells a frame's document from an XHR answered with HTML, and reports only sizes the engine knows", async () => {
		// WebKit omits fetch metadata on plain HTTP; a frame can still be distinguished from XHR.
		const frame = "http://192.168.1.254/frame.html";
		const login = "http://192.168.1.254/login_web_app.cgi";
		await emit([
			request(10, frame, { Accept: "text/html", "Upgrade-Insecure-Requests": "1" }),
			response(10, frame, { headers: { "Content-Length": "0" } }),
			finished(10, 0),
			request(
				11,
				login,
				{ "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json, text/plain, */*" },
				"POST",
			),
			response(11, login, { status: 299 }),
			finished(11, 0),
			request(12, site("frame"), { "Sec-Fetch-Dest": "iframe" }),
			response(12, site("frame"), { headers: { "Content-Length": "42" } }),
			finished(12, 42),
			request(13, site("api"), { "Sec-Fetch-Dest": "empty" }, "POST"),
			response(13, site("api")),
		]);

		const requests = await tab.ternTab.requests();
		expect(requests.map(record => [record.url, record.resourceType, record.sizes])).toEqual([
			["http://192.168.1.254/frame.html", "subdocument", { responseBody: 0 }],
			["http://192.168.1.254/login_web_app.cgi", "fetch", {}],
			["https://site.example/frame", "subdocument", { responseBody: 42 }],
			["https://site.example/api", "fetch", {}],
		]);

		// A HAR says "unknown" for both sizes of the login POST, not 0.
		const entry = buildHarEntry(requests[1]!, undefined, "none", "") as {
			request: { bodySize: number };
			response: { bodySize: number };
		};
		expect([entry.request.bodySize, entry.response.bodySize]).toEqual([-1, -1]);
	});

	it("refuses a waitForUrl pattern that is neither a string nor a RegExp", async () => {
		// Eval code is untyped: a predicate reaches the helper as it is.
		const predicate = ((url: string) => url.endsWith("/overview")) as unknown as RegExp;
		await expect(tab.ternTab.waitForUrl(predicate, { timeout: 5_000 })).rejects.toBeInstanceOf(ToolError);
	});

	it("keeps the engine as the logs' source while a capture script is installed", async () => {
		await tab.ternTab.route("**/mock", { status: 200, body: "{}" });
		const [capturedRequest, capturedResponse] = captureFetch("d:1", site("real"), false);
		await emit([
			pageMessage({ kind: "console", level: "log", text: "once", args: ["once"] }),
			{ type: "console", level: "log", text: "once", source: "console-api" },
			capturedRequest,
			request(4, site("real"), { "Sec-Fetch-Dest": "empty" }),
			response(4, site("real"), { mime: "application/json" }),
			capturedResponse,
			// An in-page route is never reported by the engine.
			...captureFetch("d:2", site("mock"), true),
		]);

		expect((await tab.ternTab.console()).entries.map(entry => entry.text)).toEqual(["once"]);
		expect((await tab.ternTab.requests()).map(record => [record.url, record.resourceType, record.status])).toEqual([
			["https://site.example/real", "fetch", 200],
			["https://site.example/mock", "fetch", 200],
		]);
	});
});
