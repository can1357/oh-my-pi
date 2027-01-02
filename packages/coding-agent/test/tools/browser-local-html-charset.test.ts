import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { BrowserNetworkManager } from "@oh-my-pi/pi-coding-agent/tools/browser/network";
import { TempDir } from "@oh-my-pi/pi-utils";
import puppeteer, { type Browser, type CDPSession, type Page } from "puppeteer-core";
import { chromiumAvailable } from "./chromium-probe";

const available = await chromiumAvailable();

/** Past what Chromium's encoding detector reads before it settles on an encoding. */
const ASCII_LEAD = `<!-- ${"x".repeat(300_000)} -->`;
const TEXT = "a · b × c … d";

describe.skipIf(!available)("local HTML without a declared charset", () => {
	let browser: Browser;
	let dir: TempDir;
	beforeAll(async () => {
		browser = await puppeteer.launch({ executablePath: await ensureChromiumExecutable(), headless: true });
		dir = await TempDir.create("omp-local-html-charset-");
	});
	afterAll(async () => {
		await browser?.close();
		await dir?.[Symbol.asyncDispose]();
	});

	async function file(name: string, bytes: string | Uint8Array): Promise<string> {
		await fs.writeFile(dir.join(name), bytes);
		return pathToFileURL(dir.join(name)).href;
	}

	/** Open a tab. On a `relay` one, further sessions are the page's own, as they are on the relay's one attachment. */
	async function open(relay = false): Promise<{ page: Page; network: BrowserNetworkManager }> {
		const page = await browser.newPage();
		if (relay) {
			// Puppeteer keeps the page's own session out of its types.
			const { _client } = page as Page & { _client(): CDPSession };
			const client = _client.call(page);
			const shared: Pick<CDPSession, "on" | "send" | "detach"> = {
				on: client.on.bind(client),
				send: client.send.bind(client),
				detach: async () => {},
			};
			page.createCDPSession = async () => shared as CDPSession;
		}
		const network = new BrowserNetworkManager(page, [], relay);
		await network.start();
		return { page, network };
	}

	/** A server that asks for the login `agent` / `secret`. */
	const loginServer = () =>
		Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request =>
				request.headers.get("authorization") === `Basic ${btoa("agent:secret")}`
					? new Response("authorized")
					: new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="test"' } }),
		});

	/** What the page decoded: its encoding, the `#t` text, its URL and whether it stayed in standards mode. */
	const read = (page: Page) =>
		page.evaluate<[], () => { charset: string; text: string; url: string; mode: string }>(
			`({ charset: document.characterSet, text: document.getElementById("t").textContent, url: location.href, mode: document.compatMode })`,
		);

	it("reads valid UTF-8 as UTF-8 at the same URL, with Puppeteer's interception on and after it", async () => {
		const url = await file("late.html", `<!doctype html><body>${ASCII_LEAD}<p id="t">${TEXT}</p>`);
		const { page, network } = await open();
		await page.goto(url);
		expect(await read(page)).toEqual({ charset: "UTF-8", text: TEXT, url, mode: "CSS1Compat" });
		await network.route("https://example.invalid/*", { abort: true });
		await page.goto(url);
		expect(await read(page)).toMatchObject({ charset: "UTF-8", text: TEXT });
		await network.unroute();
		await page.goto(url);
		expect(await read(page)).toMatchObject({ charset: "UTF-8", text: TEXT });
		await network.close();
		await page.close();
	});

	it("answers an HTTP login while credentials are set, and reads local HTML as UTF-8 once they are cleared", async () => {
		using server = loginServer();
		const url = await file("after-login.html", `<!doctype html><body>${ASCII_LEAD}<p id="t">${TEXT}</p>`);
		const { page, network } = await open();
		await network.authenticate({ username: "agent", password: "secret" });
		// Turning a route off again must not bring the pause back while the credentials stay.
		await network.route("https://example.invalid/*", { abort: true });
		await network.unroute();
		const response = await page.goto(server.url.href, { timeout: 10_000 });
		expect(await response?.text()).toBe("authorized");
		// A route still set when the credentials go must not keep local HTML from being read.
		await network.route("https://example.invalid/*", { abort: true });
		await network.authenticate(null);
		await page.goto(url);
		expect(await read(page)).toMatchObject({ charset: "UTF-8", text: TEXT });
		await network.close();
		await page.close();
	});

	it("keeps a relay tab's routes when its credentials are cleared, and reads local HTML as UTF-8 after them", async () => {
		const url = await file("relay.html", `<!doctype html><body>${ASCII_LEAD}<p id="t">${TEXT}</p>`);
		const { page, network } = await open(true);
		await network.route("http://127.0.0.1/*", { body: "routed" });
		await network.authenticate({ username: "agent", password: "secret" });
		await network.authenticate(null);
		const response = await page.goto("http://127.0.0.1/", { timeout: 10_000 });
		expect(await response?.text()).toBe("routed");
		await network.unroute();
		await page.goto(url);
		expect(await read(page)).toMatchObject({ charset: "UTF-8", text: TEXT });
		await network.close();
		await page.close();
	});

	it("gives up the login of a relay tab left open", async () => {
		using server = loginServer();
		const { page, network } = await open(true);
		await network.authenticate({ username: "agent", password: "secret" });
		await network.close();
		// Chromium turns the page down at once. With requests still paused the load would time out.
		await expect(page.goto(server.url.href, { timeout: 10_000 })).rejects.toThrow("ERR_INVALID_AUTH_CREDENTIALS");
		await page.close();
	});

	it("leaves pages that name their encoding, or are not UTF-8, to the browser", async () => {
		const latin1 = Buffer.from(`<body>${ASCII_LEAD}<p id="t">caf\xe9</p>`, "latin1");
		const declared = await file(
			"declared.html",
			Buffer.from(`<meta charset="windows-1252"><body><p id="t">caf\xe9</p>`, "latin1"),
		);
		const legacy = await file("legacy.html", latin1);
		const { page, network } = await open();
		await page.goto(declared);
		expect(await read(page)).toMatchObject({ charset: "windows-1252", text: "café" });
		await page.goto(legacy);
		expect(await read(page)).toMatchObject({ charset: "windows-1252", text: "café" });
		await network.close();
		await page.close();
	});

	it("lets a missing file fail as it would", async () => {
		const { page, network } = await open();
		const missing = pathToFileURL(dir.join("missing.html")).href;
		await expect(page.goto(missing, { timeout: 10_000 })).rejects.toThrow("ERR_FILE_NOT_FOUND");
		await network.close();
		await page.close();
	});
});
