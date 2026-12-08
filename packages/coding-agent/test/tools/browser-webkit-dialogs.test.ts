/** omp's WebKit browser on the installed engine (or `PI_BROWSER_WEBKIT_PATH`'s): held dialogs and plain-http session cookies. */
import { afterAll, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { resolveWebKitKind } from "@oh-my-pi/pi-coding-agent/tools/browser/webkit/kind";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

const SID = "c0ffee";
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch(request) {
		const { pathname } = new URL(request.url);
		// A login answered with HTTP 299 and the session in a cookie without `Secure` or `SameSite` (a Nokia ONT's web UI).
		if (pathname === "/login" && request.method === "POST") {
			return new Response(JSON.stringify({ result: 0, sid: SID }), {
				status: 299,
				headers: { "content-type": "text/html;charset=UTF-8;", "set-cookie": `sid=${SID}; path=/;HttpOnly;` },
			});
		}
		// Only that session may read this; anyone else is redirected to the login page.
		if (pathname === "/capabilities") {
			if (request.headers.get("cookie")?.split(/;\s*/).includes(`sid=${SID}`))
				return Response.json({ AdminUserData: 1 });
			return new Response(null, { status: 302, headers: { location: "/" } });
		}
		return new Response("<!doctype html><title>page</title><p>body text</p>", {
			headers: { "content-type": "text/html" },
		});
	},
});

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	server.stop(true);
});

test.skipIf(resolveWebKitKind() === null)(
	"WebKit returns from a click that opens a confirm, fails page calls at once until it is answered, and keeps a plain-http session cookie",
	async () => {
		const settings = Settings.isolated({
			"browser.enabled": true,
			"browser.webkit": true,
			"browser.relay": false,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		});
		const session: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
		};
		const prelude = createBrowserPrelude(session);
		const invoke = (parameters: unknown) => prelude.invoke(parameters, { session, toolCallId: "webkit" });
		await invoke({ action: "open", name: "webkit", app: "webkit", url: `http://127.0.0.1:${server.port}/` });
		const result = await invoke({
			action: "run",
			name: "webkit",
			timeout: 60,
			code: `await tab.evaluate(() => {
	const button = document.body.appendChild(document.createElement("button"));
	button.id = "leave";
	button.textContent = "Sign Out";
	button.onclick = () => { globalThis.confirmResult = confirm("Leave?"); };
});
await tab.click("#leave");
const started = Date.now();
const blocked = await tab.text("body").then(() => "read", error => String(error));
const fast = Date.now() - started < 2000;
const cookies = await tab.cookies().then(list => Array.isArray(list), error => String(error));
// A page call already running when a dialog opens fails as well.
await tab.handleDialog({ accept: true });
const midCall = await tab.evaluate(() => confirm("Again?")).then(() => "returned", error => String(error));
await tab.handleDialog({ accept: false });
const answered = await tab.evaluate(() => globalThis.confirmResult);
const http = await tab.evaluate(async () => {
	const login = await fetch("/login", { method: "POST", body: "userhash=x" });
	const capabilities = await fetch("/capabilities");
	return { login: login.status, capabilities: capabilities.status, redirected: capabilities.redirected, body: await capabilities.text() };
});
return { blocked, fast, cookies, midCall, answered, http };`,
		});
		// The read names the dialog that stops the page instead of running out its own deadline.
		expect((result.details as { value?: unknown } | undefined)?.value).toEqual({
			blocked: expect.stringContaining("Leave?"),
			midCall: expect.stringContaining("Again?"),
			fast: true,
			cookies: true,
			answered: true,
			http: { login: 299, capabilities: 200, redirected: false, body: JSON.stringify({ AdminUserData: 1 }) },
		});
	},
	60_000,
);
