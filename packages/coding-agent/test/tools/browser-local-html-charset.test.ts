import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { BrowserNetworkManager } from "@oh-my-pi/pi-coding-agent/tools/browser/network";
import { TempDir } from "@oh-my-pi/pi-utils";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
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

	async function open(): Promise<{ page: Page; network: BrowserNetworkManager }> {
		const page = await browser.newPage();
		const network = new BrowserNetworkManager(page);
		await network.start();
		return { page, network };
	}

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
		const login = `Basic ${btoa("agent:secret")}`;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request =>
				request.headers.get("authorization") === login
					? new Response("authorized")
					: new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="test"' } }),
		});
		const url = await file("after-login.html", `<!doctype html><body>${ASCII_LEAD}<p id="t">${TEXT}</p>`);
		const { page, network } = await open();
		await network.authenticate({ username: "agent", password: "secret" });
		// Turning a route off again must not bring the pause back while the credentials stay.
		await network.route("https://example.invalid/*", { abort: true });
		await network.unroute();
		const response = await page.goto(server.url.href, { timeout: 10_000 });
		expect(await response?.text()).toBe("authorized");
		await network.authenticate(null);
		await page.goto(url);
		expect(await read(page)).toMatchObject({ charset: "UTF-8", text: TEXT });
		await network.close();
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
