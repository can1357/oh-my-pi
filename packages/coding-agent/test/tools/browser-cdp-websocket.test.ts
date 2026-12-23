import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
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

function session(): ToolSession {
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

	it("names the endpoint, without its API key, when the websocket upgrade is refused", async () => {
		using server = startWebSocketOnlyServer(headless().wsEndpoint, { accept: 0 });
		const app = `ws://127.0.0.1:${server.port}/devtools/browser/x?apiKey=sk-secret-value`;
		const failure = await acquireBrowser({ kind: "connected", cdpUrl: app }, { cwd: process.cwd() }).catch(
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		const message = (failure as Error).message;
		expect(message).toContain(
			`Cannot attach to the CDP browser websocket ws://127.0.0.1:${server.port}/devtools/browser/x`,
		);
		expect(message).not.toContain("sk-secret-value");
	}, 30_000);

	it("names the endpoint, without its API key, when only the tab worker's connection is refused", async () => {
		// A host at its connection limit: omp's own connection is accepted, the tab worker's is not.
		using server = startWebSocketOnlyServer(headless().wsEndpoint, { accept: 1 });
		const app = `ws://127.0.0.1:${server.port}/devtools/browser/x?apiKey=sk-secret-value`;
		const tool = session();
		const failure = await createBrowserPrelude(tool)
			.invoke({ action: "open", name: "ws-tab-refused", timeout: 20, app }, { session: tool, toolCallId: "tab" })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		const message = (failure as Error).message;
		expect(message).toContain(`ws://127.0.0.1:${server.port}/devtools/browser/x`);
		expect(message).not.toContain("sk-secret-value");
	}, 30_000);
});

it("keeps the API key of a discovered websocket out of a refused attach", async () => {
	using server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			const { host, pathname } = new URL(req.url);
			if (pathname !== "/json/version") return new Response("no", { status: 403 });
			return Response.json({ webSocketDebuggerUrl: `ws://${host}/devtools/browser/x?apiKey=sk-secret-value` });
		},
	});
	const cdpUrl = `http://127.0.0.1:${server.port}`;
	const failure = await acquireBrowser({ kind: "connected", cdpUrl }, { cwd: process.cwd() }).catch(
		(error: unknown) => error,
	);
	expect(failure).toBeInstanceOf(Error);
	const message = (failure as Error).message;
	expect(message).toContain(`ws://127.0.0.1:${server.port}/devtools/browser/x`);
	expect(message).not.toContain("sk-secret-value");
}, 30_000);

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
