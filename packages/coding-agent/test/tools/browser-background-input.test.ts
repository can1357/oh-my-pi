import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { acquireBrowser, type BrowserKind, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import {
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import puppeteer, { type Browser, type Page, type WebWorker } from "puppeteer-core";
import { type FixtureRelayExtension, prepareRelayExtension } from "./browser-relay-fixture";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

const site = Bun.serve({
	port: 0,
	fetch(request) {
		const html =
			new URL(request.url).pathname === "/target"
				? `<title>Target</title><button onclick="this.textContent='clicked'">Click</button><p id="hover" onmouseover="this.textContent='hovered'">Hover</p>
<input id="entry" value="old"><input id="blocked" onbeforeinput="event.preventDefault()">
<input id="checkbox" type="checkbox" onclick="event.preventDefault()">`
				: "<title>Human</title><h1>Keep me</h1>";
		return new Response(html, { headers: { "Content-Type": "text/html" } });
	},
});
const origin = `http://127.0.0.1:${site.port}`;
afterAll(() => site.stop(true));

/** Opens the user's tab selected and the tab omp will drive in the background, which therefore reads hidden. */
async function openTabs(browser: Browser, openBackground: (url: string) => Promise<unknown>): Promise<Page> {
	const human = await browser.newPage();
	await human.goto(`${origin}/human`);
	await human.bringToFront();
	await openBackground(`${origin}/target`);
	const target = await (await browser.waitForTarget(t => t.url() === `${origin}/target`)).page();
	if (!target) throw new Error("Missing background page");
	// A new tab's blank first document reads complete before the navigation to the target commits.
	// The tab is hidden, where rAF polling checks once and never again.
	await target.waitForFunction(`location.pathname === "/target" && document.readyState === "complete"`, {
		polling: 50,
	});
	expect(await target.evaluate(() => document.visibilityState)).toBe("hidden");
	return target;
}

/** Resolves once the page reads hidden: a session ends after omp's connection closes, a beat after the release. */
async function waitHidden(target: Page): Promise<void> {
	// rAF polling would never fire in the hidden tab this waits for.
	await target.waitForFunction(() => document.visibilityState === "hidden", { polling: 50, timeout: 5_000 });
}

/** Acquires `kind` and opens each `[name, target]` tab in order, runs `run`, then releases everything. */
async function withTabs(kind: BrowserKind, tabs: [string, string][], run: () => Promise<void>): Promise<void> {
	const handle = await acquireBrowser(kind, { cwd: process.cwd() });
	try {
		for (const [name, target] of tabs) await acquireTab(name, handle, { target, timeoutMs: 15_000 });
		await run();
	} finally {
		for (const [name] of tabs) await releaseTab(name).catch(() => undefined);
		await releaseBrowser(handle, { kill: false });
	}
}

const runCode = async (name: string, code: string) =>
	(await runInTab(name, { code, timeoutMs: 10_000, session })).returnValue;

/** Hovers and clicks the background page through omp, then releases it; hover needs a rendered frame, which a hidden tab never produces. */
async function driveAndRelease(kind: BrowserKind, target: Page): Promise<void> {
	const name = `background-${kind.kind}-${process.pid}`;
	await withTabs(kind, [[name, "Target"]], async () => {
		expect(
			await runCode(
				name,
				`await tab.hover("#hover");
await tab.click("button");
await tab.fill("#entry", "new");
await tab.type("#entry", "!");
const refusal = op => op().then(() => "", error => error.message);
return [
  await tab.text("#hover"), await tab.text("button"), await tab.value("#entry"),
  await refusal(() => tab.fill("#blocked", "lost")),
  await refusal(() => tab.type("#blocked", "lost")),
  await refusal(() => tab.check("#checkbox")),
];`,
			),
		).toEqual([
			"hovered",
			"clicked",
			"new!",
			expect.stringContaining("did not retain the requested value"),
			expect.stringContaining("did not retain the requested value"),
			expect.stringContaining("did not become checked"),
		]);
		await releaseTab(name);
		// The page must not stay focus-emulated once omp lets it go.
		await waitHidden(target);
	});
}

interface RelayFixture {
	cdpUrl: string;
	/** The relay extension's service worker, for reading Chrome's own tab state. */
	extension: WebWorker;
	/** The page omp drives, open in a background tab. */
	target: Page;
}

/** Headless Chromium running the real relay extension against a relay on a free port, with the tabs of {@link openTabs}. */
async function withRelay(run: (fixture: RelayFixture) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-background-"));
	const registryFile = path.join(root, "omp", "installs.json");
	const server = startRelayServer({ port: 0, group: false, installRegistryFile: registryFile });
	let browser: Browser | undefined;
	let install: FixtureRelayExtension | undefined;
	try {
		install = await prepareRelayExtension(root, server.port, registryFile);
		const userDataDir = path.join(root, "profile");
		await install.configureProfile(userDataDir);
		browser = await puppeteer.launch({
			executablePath: await ensureChromiumExecutable(),
			headless: true,
			pipe: true,
			enableExtensions: true,
			userDataDir,
			env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "omp") },
			args: ["--no-first-run", "--no-default-browser-check", "--use-mock-keychain"],
		});
		await browser.installExtension(install.dir);
		const workerUrl = `chrome-extension://${install.id}/background.js`;
		const extension = await (
			await browser.waitForTarget(target => target.type() === "service_worker" && target.url() === workerUrl, {
				timeout: 15_000,
			})
		).worker();
		if (!extension) throw new Error("Missing relay extension worker");
		const cdpUrl = `http://127.0.0.1:${server.port}`;
		expect(await waitForRelayExtension(cdpUrl)).toBe("ready");
		const target = await openTabs(browser, url =>
			extension.evaluate(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false })`),
		);
		await run({ cdpUrl, extension, target });
	} finally {
		try {
			await browser?.close();
		} finally {
			server.stop();
			await install?.dispose();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("background tab input", () => {
	it("drives a relay tab in the background without selecting it", async () => {
		await withRelay(async ({ cdpUrl, extension, target }) => {
			// The relay keeps the tab's debugger session after omp lets go, so the release must end the emulation itself.
			await driveAndRelease({ kind: "relay", cdpUrl }, target);
			expect(
				await extension.evaluate(
					"chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => tabs[0]?.url)",
				),
			).toBe(`${origin}/human`);
		});
	}, 60_000);

	it("keeps a relay page driveable through a second named tab after the first is released", async () => {
		await withRelay(async ({ cdpUrl, target }) => {
			const [first, second] = [`background-first-${process.pid}`, `background-second-${process.pid}`];
			await withTabs(
				{ kind: "relay", cdpUrl },
				[
					[first, "Target"],
					[second, "Target"],
				],
				async () => {
					await releaseTab(first);
					expect(await runCode(second, "await tab.hover('#hover'); return await tab.text('#hover');")).toBe(
						"hovered",
					);
					await releaseTab(second);
					await waitHidden(target);
				},
			);
		});
	}, 60_000);

	it("ends a relay page's emulation when its tab worker dies without closing", async () => {
		await withRelay(async ({ cdpUrl, target }) => {
			const name = `background-killed-${process.pid}`;
			// Another live tab keeps omp's relay connection, and with it the page's debugger session, attached.
			const tabs: [string, string][] = [
				[`background-other-${process.pid}`, "Human"],
				[name, "Target"],
			];
			await withTabs({ kind: "relay", cdpUrl }, tabs, async () => {
				expect(await target.evaluate(() => document.visibilityState)).toBe("visible");
				const tab = getTabsMapForTest().get(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				await tab.worker.terminate();
				await releaseTab(name);
				await waitHidden(target);
			});
		});
	}, 60_000);

	it("drives an app CDP URL tab in the background", async () => {
		const port = await findFreeCdpPort();
		const browser = await puppeteer.launch({
			executablePath: await ensureChromiumExecutable(),
			headless: true,
			args: [
				"--no-first-run",
				"--no-default-browser-check",
				"--use-mock-keychain",
				`--remote-debugging-port=${port}`,
			],
		});
		try {
			const root = await browser.target().createCDPSession();
			const target = await openTabs(browser, url => root.send("Target.createTarget", { url, background: true }));
			await driveAndRelease({ kind: "connected", cdpUrl: `http://127.0.0.1:${port}` }, target);
		} finally {
			await browser.close();
		}
	}, 60_000);
});
