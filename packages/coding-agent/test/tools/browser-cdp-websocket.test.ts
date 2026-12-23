import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude, resolveBrowserKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { displayCdpUrl, endpointRedactor } from "@oh-my-pi/pi-coding-agent/tools/browser/cdp-url";
import {
	acquireBrowser,
	type BrowserHandle,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { isRecord } from "@oh-my-pi/pi-utils";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

/**
 * Chrome's and Edge's built-in remote debugging (chrome://inspect/#remote-debugging, issue #21938): the server answers
 * the browser websocket and nothing else, so `/json/version` and `/json` are 404. Emulated by a proxy in front of a
 * real headless Chromium. Upgrades past the first `accept` are answered with 404 as well (default: none are).
 * `/page` serves a page to list.
 */
function startWebSocketOnlyServer(upstream: string, opts: { accept?: number } = {}) {
	let upgrades = 0;
	type Link = { upstream?: WebSocket; pending: Array<string | Buffer> };
	return Bun.serve<Link>({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, server) {
			const url = new URL(req.url);
			if (url.pathname === "/page") {
				return new Response("<title>WebSocket-only page</title>", { headers: { "content-type": "text/html" } });
			}
			if (
				url.pathname.startsWith("/devtools/browser/") &&
				++upgrades <= (opts.accept ?? Infinity) &&
				server.upgrade(req, { data: { pending: [] } })
			)
				return undefined;
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(ws) {
				const link = new WebSocket(upstream);
				ws.data.upstream = link;
				link.onopen = () => {
					for (const message of ws.data.pending) link.send(message);
					ws.data.pending = [];
				};
				link.onmessage = event => ws.send(event.data as string);
				link.onclose = () => ws.close();
			},
			message(ws, message) {
				const link = ws.data.upstream;
				if (link?.readyState === WebSocket.OPEN) link.send(message);
				else ws.data.pending.push(message);
			},
			close(ws) {
				ws.data.upstream?.close();
			},
		},
	});
}

function session(settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.relay": false,
			"browser.cmux": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
	};
}

describe.skipIf(!CHROMIUM_AVAILABLE)("connected mode with a browser websocket", () => {
	let chromium: BrowserHandle | undefined;

	function headless(): PuppeteerBrowserHandle {
		if (!chromium || !("browser" in chromium)) throw new Error("Expected a Puppeteer browser");
		return chromium;
	}

	beforeAll(async () => {
		chromium = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	});

	afterAll(async () => {
		if (chromium) await releaseBrowser(chromium, { kill: true });
	});

	it("attaches without /json/version and lists its pages over CDP", async () => {
		using server = startWebSocketOnlyServer(headless().wsEndpoint);
		const page = await headless().browser.newPage();
		try {
			await page.goto(`http://127.0.0.1:${server.port}/page`);
			const app = `ws://127.0.0.1:${server.port}/devtools/browser/${crypto.randomUUID()}`;
			expect((await fetch(`http://127.0.0.1:${server.port}/json/version`)).status).toBe(404);

			const attached = await acquireBrowser({ kind: "connected", cdpUrl: app }, { cwd: process.cwd() });
			try {
				if (!("browser" in attached)) throw new Error("Expected a Puppeteer browser");
				expect(await attached.browser.version()).toContain("Chrome");
			} finally {
				await releaseBrowser(attached, { kill: false });
			}

			const tool = session();
			const result = await createBrowserPrelude(tool).invoke(
				{ action: "targets", timeout: 10, app },
				{ session: tool, toolCallId: "browser-ws-targets" },
			);
			const value = isRecord(result.details) ? result.details.value : undefined;
			expect(value).toContainEqual({
				target: `http://127.0.0.1:${server.port}/page`,
				title: "WebSocket-only page",
				url: `http://127.0.0.1:${server.port}/page`,
			});
		} finally {
			await page.close();
		}
	}, 30_000);

	it("names the endpoint of an open tab without its token", async () => {
		using server = startWebSocketOnlyServer(headless().wsEndpoint);
		const app = `ws://127.0.0.1:${server.port}/devtools/browser/path-s3cret?jwt=query-s3cret`;
		const tool = session();
		const prelude = createBrowserPrelude(tool);
		try {
			const opened = await prelude.invoke(
				{ action: "open", name: "ws-token", timeout: 20, app },
				{ session: tool, toolCallId: "ws-token" },
			);
			const shown = JSON.stringify(opened);
			expect(shown).toContain(`ws://127.0.0.1:${server.port}/devtools/browser`);
			expect(shown).not.toContain("s3cret");
			const read = await prelude.invoke(
				{ action: "run", name: "ws-token", code: "return [browser.wsEndpoint(), page.browser().wsEndpoint()]" },
				{ session: tool, toolCallId: "ws-token-read" },
			);
			expect(JSON.stringify(read)).not.toContain("s3cret");
		} finally {
			await prelude.invoke({ action: "close", name: "ws-token" }, { session: tool, toolCallId: "ws-token-close" });
		}
	}, 30_000);

	it("names the endpoint, without its API key, when only the tab worker's connection is refused", async () => {
		// A host at its connection limit: omp's own connection is accepted, the tab worker's is not.
		using server = startWebSocketOnlyServer(headless().wsEndpoint, { accept: 1 });
		const app = `ws://127.0.0.1:${server.port}/devtools/browser/path-s3cret?jwt=query-s3cret`;
		const tool = session();
		const failure = await createBrowserPrelude(tool)
			.invoke({ action: "open", name: "ws-tab-refused", timeout: 20, app }, { session: tool, toolCallId: "tab" })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		const message = (failure as Error).message;
		expect(message).toContain(`ws://127.0.0.1:${server.port}/devtools/browser`);
		expect(message).not.toContain("s3cret");
	}, 30_000);
});

async function attachFailure(cdpUrl: string): Promise<string> {
	const failure = await acquireBrowser({ kind: "connected", cdpUrl }, { cwd: process.cwd() }).catch(
		(error: unknown) => error,
	);
	if (!(failure instanceof Error)) throw new Error("Expected the attach to fail");
	return failure.message;
}

describe("a browser websocket URL is dialed as given", () => {
	// Base64 can end in `/`, and a server can tell `/session/` from `/session`.
	it.each(["/?token=YWJjZA/", "/session/"])("%s", async suffix => {
		const dialed: string[] = [];
		using server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req) {
				dialed.push(req.url.slice(new URL(req.url).origin.length));
				return new Response("no", { status: 403 });
			},
		});
		const url = `ws://127.0.0.1:${server.port}${suffix}`;
		const kinds = [
			await resolveBrowserKind({ action: "open", app: url }, session(), {}),
			await resolveBrowserKind({ action: "open" }, session({ "browser.cdpUrl": url }), {}),
		];
		for (const kind of kinds) {
			await expect(acquireBrowser(kind, { cwd: process.cwd() })).rejects.toThrow("Cannot attach");
		}
		expect(dialed).toEqual([suffix, suffix]);
	});
});

describe("a failed attach names the endpoint without its credentials", () => {
	// The vendors' documented URL forms, on a local server that refuses the websocket.
	it.each([
		["Steel", "/?sessionId=s1&token=s3cret"],
		["Browserbase", "/?sessionId=s1&apiKey=s3cret"],
		["Browserbase signing key", "/?signingKey=s3cret"],
		["Kernel", "/browser/cdp?jwt=s3cret"],
		["Browser Use", "/?apiKey=s3cret&proxyCountryCode=us"],
		["a token in the path", "/s3cret/devtools/browser/s3cret"],
		["a token in the fragment", "/devtools/browser#s3cret"],
		["a token that URL parsing re-encodes", `/browser/cdp?jwt=s3cret|"s3cret`],
	])("%s", async (_form, suffix) => {
		using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 403 }) });
		const message = await attachFailure(`ws://127.0.0.1:${server.port}${suffix}`);
		expect(message).toContain(`ws://127.0.0.1:${server.port}`);
		expect(message).not.toContain("s3cret");
	});

	it.each([
		["wss://3f2b8c1e-7a4d-4e9b-9c60-5d1f0a2b7e84.cdp.browser-use.com", "wss://[redacted].cdp.browser-use.com"],
		[
			"wss://3f2b8c1e-7a4d-4e9b-9c60-5d1f0a2b7e84.eu1.cdp.browser-use.com:8443/",
			"wss://[redacted].eu1.cdp.browser-use.com:8443",
		],
		["wss://browser-9f8e7d6c5b4a39281706.example.com/cdp", "wss://[redacted].example.com/cdp"],
		["wss://production-sfo3.browserless.io", "wss://production-sfo3.browserless.io"],
		["ws://192.168.100.200:9222/devtools/browser", "ws://192.168.100.200:9222/devtools/browser"],
	])("an id in the host: %s", (endpoint, shown) => {
		expect(displayCdpUrl(endpoint)).toBe(shown);
	});

	it("an id in a host quoted without its URL, as a failed lookup does", () => {
		const host = "3f2b8c1e-7a4d-4e9b-9c60-5d1f0a2b7e84.cdp.browser-use.com";
		expect(endpointRedactor([`wss://${host}`])(`getaddrinfo ENOTFOUND ${host}`)).toBe(
			"getaddrinfo ENOTFOUND [redacted].cdp.browser-use.com",
		);
	});

	it("userinfo", async () => {
		using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 403 }) });
		const message = await attachFailure(`ws://user:s3cret@127.0.0.1:${server.port}/devtools/browser`);
		expect(message).toContain(`ws://127.0.0.1:${server.port}/devtools/browser`);
		expect(message).not.toContain("s3cret");
	});

	it.each([
		["a token in its path and query", "s3cret?jwt=s3cret"],
		["a token holding a quote", "tok's3cret"],
	])("the websocket URL that HTTP discovery answered with: %s", async (_form, id) => {
		using server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req) {
				const { host, pathname } = new URL(req.url);
				if (pathname !== "/json/version") return new Response("no", { status: 403 });
				return Response.json({ webSocketDebuggerUrl: `ws://${host}/devtools/browser/${id}` });
			},
		});
		const message = await attachFailure(`http://127.0.0.1:${server.port}`);
		expect(message).toContain(`ws://127.0.0.1:${server.port}/devtools/browser`);
		expect(message).not.toContain("s3cret");
	});

	it("an HTTP discovery endpoint that never answers, or answers with something other than JSON", async () => {
		using refusing = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 403 }) });
		using garbled = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("not json") });
		const messages = await Promise.all([
			attachFailure(`http://127.0.0.1:${refusing.port}/?jwt=s3cret`),
			attachFailure(`http://127.0.0.1:${garbled.port}/s3cret?jwt=s3cret`),
		]);
		expect(messages[0]).toContain(`http://127.0.0.1:${refusing.port}`);
		expect(messages[1]).toContain(`http://127.0.0.1:${garbled.port}`);
		expect(messages.join("\n")).not.toContain("s3cret");
	}, 15_000);

	it("an HTTP discovery endpoint whose pages cannot be listed", async () => {
		using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 403 }) });
		const tool = session();
		const failure = await createBrowserPrelude(tool)
			.invoke(
				{ action: "targets", timeout: 5, app: `http://127.0.0.1:${server.port}/?jwt=s3cret` },
				{ session: tool, toolCallId: "targets-refused" },
			)
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain(`http://127.0.0.1:${server.port}`);
		expect((failure as Error).message).not.toContain("s3cret");
	});
});

describe("connected mode waiting on a browser websocket", () => {
	it("stops waiting when the open is aborted, as while the user has not allowed the connection yet", async () => {
		// Chrome's built-in remote debugging holds the handshake until the user answers its "Allow remote debugging?" prompt.
		const held = Promise.withResolvers<Response>();
		using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => held.promise });
		try {
			const app = `ws://127.0.0.1:${server.port}/devtools/browser/${crypto.randomUUID()}`;
			const started = Date.now();
			const failure = await acquireBrowser(
				{ kind: "connected", cdpUrl: app },
				{ cwd: process.cwd(), signal: AbortSignal.timeout(300) },
			).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			expect((failure as Error).message).toContain("aborted");
			expect(Date.now() - started).toBeLessThan(5_000);
		} finally {
			held.resolve(new Response("gone", { status: 404 }));
		}
	}, 15_000);
});
