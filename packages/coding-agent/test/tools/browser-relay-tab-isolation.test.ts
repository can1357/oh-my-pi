import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BrowserDownload } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	closeLaunchedBrowser,
	ensureChromiumExecutable,
	RENDERER_PRIORITY_ARGS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { type BrowserHandle, acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { unpackedExtensionId } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import type {
	WorkerInbound,
	WorkerInitPayload,
	WorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	type AcquireTabOptions,
	type AcquireTabResult,
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	releaseTabsForOwner,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import puppeteer, { type Browser, type Page, type Protocol } from "puppeteer-core";
import { type FixtureRelayExtension, prepareRelayExtension } from "./browser-relay-fixture";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const tempDirs: string[] = [];
afterAll(async () => {
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

interface TestWorker {
	outcome: Promise<Extract<WorkerOutbound, { type: "ready" | "init-failed" }>>;
	close(): Promise<void>;
}

function startWorker(payload: WorkerInitPayload): TestWorker {
	const outcome = Promise.withResolvers<Extract<WorkerOutbound, { type: "ready" | "init-failed" }>>();
	const closed = Promise.withResolvers<void>();
	let receive!: (message: WorkerInbound | WorkerOutbound) => void;
	new WorkerCore(
		{
			send(message) {
				if (message.type === "ready" || message.type === "init-failed") outcome.resolve(message);
			},
			onMessage(handler) {
				receive = handler;
				return () => {};
			},
			close() {
				closed.resolve();
			},
		},
		false,
	);
	receive({ type: "init", payload });
	return {
		outcome: outcome.promise,
		async close() {
			receive({ type: "close" });
			await closed.promise;
		},
	};
}

interface RelayBrowser {
	browser: Browser;
	/** Evaluates `expression` on an extension page, where Chrome's tab and runtime APIs are in scope. */
	inExtension(expression: string): Promise<unknown>;
}

interface RelayFixture extends RelayBrowser {
	server: RelayServer;
	cdpUrl: string;
	origin: string;
	/** The folder the fixture's browsers save downloads to. */
	downloads: string;
	/** The `index`-th request for `/held.csv`, whose body ends only once the test resolves it. */
	heldDownload(index: number): Promise<PromiseWithResolvers<void>>;
	/** Another Chromium with its own profile and the same extension, as a second browser on the relay. */
	launchBrowser(): Promise<RelayBrowser>;
	close(): Promise<void>;
}

const PAGES: Record<string, (url: URL) => string> = {
	"/first": () =>
		`<title>First</title><button onclick="this.textContent='clicked'">First</button><p id="hover" onmouseover="this.textContent='hovered'">Hover</p>`,
	"/second": () => "<title>Second</title><button>Second</button>",
	"/login": url =>
		`<title>Login ${url.searchParams.get("who")}</title><form onsubmit="event.preventDefault(); document.title = 'Signed in'"><input id="pw" type="password"><button id="go">Log in</button></form>`,
	"/receipt": () => '<title>Receipt page</title><a id="receipt" href="/receipt.pdf">Receipt</a>',
	"/download": () =>
		`<title>Download</title><a id="report" href="/report.csv">Report</a><a id="held" href="/held.csv">Held</a><a id="popup" href="/report.csv" target="_blank">Popup</a><a id="pdf" href="/statement.pdf">Statement</a>`,
	// Another site (localhost, not 127.0.0.1), so Chrome runs the frame in its own process and session.
	"/framed": url => `<title>Framed</title><iframe src="http://localhost:${url.port}/download"></iframe>`,
};

/** A one-page PDF Chrome's viewer opens. */
const PDF =
	"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

const TEST_BACKGROUND = `const testRegisterDetach = chrome.debugger.onDetach.addListener.bind(chrome.debugger.onDetach);
chrome.debugger.onDetach.addListener = listener => {
	globalThis.testDebuggerDetach = listener;
	testRegisterDetach(listener);
};
const testRemoveTab = chrome.tabs.remove.bind(chrome.tabs);
chrome.tabs.remove = tabId => {
	if (globalThis.testRefuseRemoves > 0) {
		globalThis.testRefuseRemoves--;
		return Promise.reject(new Error("Tabs cannot be edited right now (user may be dragging a tab)."));
	}
	return testRemoveTab(tabId);
};
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
	if (message.op === "refuseRemoves") {
		globalThis.testRefuseRemoves = message.count;
		respond({});
	} else if (message.op === "dismissDebugger") {
		chrome.debugger.detach({ tabId: message.tabId }).then(() => {
			globalThis.testDebuggerDetach({ tabId: message.tabId }, "canceled_by_user");
			respond({});
		}, error => respond({ error: String(error) }));
		return true;
	}
});
`;

/**
 * Headless Chromium running the real relay extension, and any `extensions` beside it, against a relay on a free
 * port, plus a loopback site. A test-only message listener controls its service worker: a programmatic debugger
 * detach does not fire `onDetach`, and `testRefuseRemoves` makes that many `chrome.tabs.remove` calls reject first.
 */
async function launchRelayFixture(
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions: string[] = [],
): Promise<RelayFixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-isolation-"));
	const installRegistryFile = path.join(root, "omp", "installs.json");
	const hello = Promise.withResolvers<void>();
	const server = startRelayServer({
		port: 0,
		group: false,
		log(message, data) {
			if (message === "extension connected") hello.resolve();
			log?.(message, data);
		},
		installRegistryFile,
	});
	let install: FixtureRelayExtension;
	// Every fixture browser saves downloads here, as the user's Chrome would its own folder (real names, " (1)" on a clash).
	const downloads = await fs.realpath(await fs.mkdtemp(path.join(root, "downloads-")));
	const held: Array<PromiseWithResolvers<void>> = [];
	let heldArrived = Promise.withResolvers<void>();
	const csv = (name: string, body: string | ReadableStream<Uint8Array>) =>
		new Response(body, {
			headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="${name}"` },
		});
	const pages = Bun.serve({
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/report.csv") return csv("report.csv", "a,b\n1,2\n");
			if (url.pathname === "/statement.pdf") {
				return new Response(PDF, { headers: { "Content-Type": "application/pdf" } });
			}
			if (url.pathname === "/receipt.pdf") {
				return new Response(PDF, {
					headers: {
						"Content-Type": "application/pdf",
						"Content-Disposition": 'attachment; filename="receipt.pdf"',
					},
				});
			}
			if (url.pathname === "/held.csv") {
				const release = Promise.withResolvers<void>();
				const sequence = held.push(release);
				heldArrived.resolve();
				heldArrived = Promise.withResolvers<void>();
				const body = new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(new TextEncoder().encode("a,b\n"));
						await release.promise;
						controller.enqueue(new TextEncoder().encode(`${sequence},2\n`));
						controller.close();
					},
				});
				return csv("held.csv", body);
			}
			const html = PAGES[url.pathname]?.(url) ?? "<title>Human sentinel</title><h1>Keep me</h1>";
			return new Response(html, { headers: { "Content-Type": "text/html" } });
		},
	});
	const browsers: Browser[] = [];
	async function close() {
		// A failed test may leave a held download open; end it so the browser and server can stop.
		for (const release of held) release.resolve();
		try {
			await Promise.all(browsers.map(browser => closeLaunchedBrowser({ browser })));
		} finally {
			server.stop();
			pages.stop(true);
			await install?.dispose();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
	async function launchBrowser(): Promise<RelayBrowser> {
		const userDataDir = await fs.mkdtemp(path.join(root, "profile-"));
		await install.configureProfile(userDataDir);
		await Bun.write(
			path.join(userDataDir, "Default", "Preferences"),
			JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }),
		);
		const browser = await puppeteer.launch({
			executablePath: await ensureChromiumExecutable(),
			headless: true,
			pipe: true,
			userDataDir,
			enableExtensions: true,
			env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "omp") },
			args: ["--no-first-run", "--no-default-browser-check", "--use-mock-keychain", ...RENDERER_PRIORITY_ARGS],
		});
		browsers.push(browser);
		// Puppeteer's `enableExtensions` list does not wait for its installs, so a page could load before a stand-in
		// vault's content script is registered.
		for (const extension of [install.dir, ...extensions]) await browser.installExtension(extension);
		// A service worker is transient: it may start and stop before Puppeteer observes its target.
		// An extension page can wake it via runtime messaging and remains available for tab queries.
		const page = await browser.newPage();
		// Chrome registers an unpacked extension asynchronously after `Extensions.loadUnpacked`
		// returns; until then its pages fail with ERR_BLOCKED_BY_CLIENT. No CDP event marks
		// registration (the service worker target is transient), so poll the real browser.
		const deadline = Date.now() + 10_000;
		for (;;) {
			try {
				// This shipped document listens for GIF requests but doesn't open a panel or start a chat.
				await page.goto(`chrome-extension://${install.id}/offscreen.html`);
				break;
			} catch (error) {
				if (!String(error).includes("ERR_BLOCKED_BY_CLIENT") || Date.now() > deadline) throw error;
				await Bun.sleep(50);
			}
		}
		// Puppeteer's `page.evaluate` lands in a context without the extension APIs; the page's
		// default context, which `Runtime.evaluate` targets, has them.
		const cdp = await page.createCDPSession();
		async function inExtension(expression: string): Promise<unknown> {
			const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
			return result.value;
		}
		return { browser, inExtension };
	}
	try {
		install = await prepareRelayExtension(root, server.port);
		await Bun.write(
			installRegistryFile,
			JSON.stringify({ installs: [{ dir: await fs.realpath(install.dir), ompVersion: null, writtenAt: 1 }] }),
		);
		const backgroundPath = path.join(install.dir, "background.js");
		await Bun.write(backgroundPath, TEST_BACKGROUND + (await Bun.file(backgroundPath).text()));
		const { browser, inExtension } = await launchBrowser();
		const cdpUrl = `http://127.0.0.1:${server.port}`;
		// The relay logs only after processing the hello; avoid polling while Chrome starts the extension.
		const timer = setTimeout(() => hello.reject(new Error("Relay fixture extension did not connect")), 10_000);
		try {
			await hello.promise;
		} finally {
			clearTimeout(timer);
		}
		const outcome = await waitForRelayExtension(cdpUrl);
		if (outcome !== "ready") throw new Error(`Relay fixture handshake failed: ${outcome}`);
		return {
			browser,
			inExtension,
			server,
			cdpUrl,
			origin: `http://127.0.0.1:${pages.port}`,
			downloads,
			async heldDownload(index) {
				while (held.length <= index) await heldArrived.promise;
				return held[index]!;
			},
			launchBrowser,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

function chromeTabId(targetId: string): number {
	return Number(targetId.slice(targetId.lastIndexOf(".") + 1));
}

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

function run(name: string, code: string, timeoutMs = 10_000) {
	return runInTab(name, { code, timeoutMs, session });
}

interface RelayCase {
	fixture: RelayFixture;
	/** The relay browser handle, acquired on first use. */
	connect(): Promise<BrowserHandle>;
	/** Opens tab `relay-<label>-<pid>`; a `url` is a path on the fixture site. Released when the test ends. */
	open(
		label: string,
		options: Omit<AcquireTabOptions, "timeoutMs"> & { timeoutMs?: number },
	): Promise<AcquireTabResult & { name: string }>;
	/** Chrome's own view of a tab (`{ active }`), or null once it is closed. */
	chromeTab(tabId: number): Promise<unknown>;
}

/** Runs `body` against a fresh relay fixture, releasing every tab it opened and the relay handle afterwards. */
async function withRelay(
	body: (relay: RelayCase) => Promise<void>,
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions?: string[],
): Promise<void> {
	const fixture = await launchRelayFixture(log, extensions);
	let handle: Promise<BrowserHandle> | undefined;
	const connect = () => {
		handle ??= acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		return handle;
	};
	const names: string[] = [];
	try {
		await body({
			fixture,
			connect,
			async open(label, { url, ...options }) {
				const name = `relay-${label}-${process.pid}`;
				names.push(name);
				const opened = await acquireTab(name, await connect(), {
					timeoutMs: 15_000,
					...options,
					url: url && `${fixture.origin}${url}`,
				});
				return { ...opened, name };
			},
			chromeTab: tabId =>
				fixture.inExtension(
					`chrome.tabs.query({}).then(tabs => { const tab = tabs.find(tab => tab.id === ${tabId}); return tab ? { active: tab.active } : null; })`,
				),
		});
	} finally {
		for (const name of names) await releaseTab(name).catch(() => undefined);
		if (handle) await releaseBrowser(await handle, { kill: false });
		await fixture.close();
	}
}

/**
 * A stand-in password manager running `contentScript` on the fixture site, which may draw its `menu.html` and
 * `notification.html` into the page as chrome-extension:// frames.
 */
async function writeStandInVault(contentScript: string): Promise<{ vaultDir: string; vaultId: string }> {
	const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-vault-"));
	tempDirs.push(vaultDir);
	const files: Record<string, string> = {
		"manifest.json": JSON.stringify({
			manifest_version: 3,
			name: "Stand-in vault",
			version: "1.0",
			content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["content.js"], run_at: "document_start" }],
			web_accessible_resources: [{ resources: ["menu.html", "notification.html"], matches: ["http://127.0.0.1/*"] }],
		}),
		"menu.html": "<button>Fill</button>",
		"notification.html": "<title>Vault: save login</title><h3>Save login?</h3><button>Save</button>",
		// A page the vault does not expose to sites, so no site can frame it.
		"private.html": "<title>Vault private</title>",
		"content.js": contentScript,
	};
	for (const file in files) await Bun.write(path.join(vaultDir, file), files[file]!);
	const vaultId = await unpackedExtensionId(vaultDir);
	if (!vaultId) throw new Error("Missing stand-in vault directory");
	return { vaultDir, vaultId };
}

/** The text a call showed the agent, or the error it failed with. */
const shown = (result: { displays: Array<{ type: string; text?: string }> }) =>
	result.displays.map(display => display.text ?? "").join("\n");

/** How often `text` holds `part`. */
const occurrences = (text: string, part: string) => text.split(part).length - 1;

/**
 * What the calls on tab `name` showed, starting with what `told` holds so far, until one names `extensionId` and then
 * one more: the relay reports what it hid while the calls go on, so a later call may carry it. At most 20 more calls.
 */
async function untilNamed(name: string, extensionId: string, ...told: string[]): Promise<string[]> {
	for (let call = 0; call < 20 && !told.some(text => text.includes(extensionId)); call++) {
		told.push(shown(await run(name, "return await tab.title();")));
	}
	told.push(shown(await run(name, "return await tab.title();")));
	return told;
}

/** The iframes in `page`, closed shadow roots included, that the relay emptied: they carry its blank `srcdoc`. */
async function emptiedFrames(page: Page): Promise<number> {
	const cdp = await page.createCDPSession();
	try {
		const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
		let count = 0;
		const visit = (node: Protocol.DOM.Node) => {
			if (node.nodeName === "IFRAME" && node.attributes?.some((name, i) => i % 2 === 0 && name === "srcdoc"))
				count++;
			for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child);
		};
		visit(root);
		return count;
	} finally {
		await cdp.detach();
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("relay tab ownership", () => {
	it("keeps another connection's cross-site frame alive when a page disables auto-attach", async () => {
		await withRelay(async ({ fixture }) => {
			const source = await fixture.browser.newPage();
			await source.goto(`${fixture.origin}/framed`);
			const first = await puppeteer.connect({ browserURL: fixture.cdpUrl });
			const second = await puppeteer.connect({ browserURL: fixture.cdpUrl });
			try {
				const firstPage = (await first.pages()).find(page => page.url() === source.url())!;
				const secondPage = (await second.pages()).find(page => page.url() === source.url())!;
				const frame = secondPage.frames().find(frame => frame.parentFrame())!;
				const frameTitle = () =>
					frame.client.send("Runtime.evaluate", { expression: "document.title", returnByValue: true });
				expect(await frameTitle()).toMatchObject({ result: { value: "Download" } });
				const detached: string[] = [];
				secondPage.mainFrame().client.on("Target.detachedFromTarget", event => detached.push(event.sessionId));

				await firstPage.mainFrame().client.send("Target.setAutoAttach", {
					autoAttach: false,
					waitForDebuggerOnStart: false,
					flatten: true,
				});
				// A command on the surviving child proves Chrome did not tear down its shared session.
				expect(await frameTitle()).toMatchObject({ result: { value: "Download" } });
				expect(detached).toEqual([]);
			} finally {
				await first.disconnect();
				await second.disconnect();
			}
		});
	});

	it("opens default relay tabs in the background and closes them, leaving borrowed pages open", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const human = await fixture.browser.newPage();
			const humanUrl = `${fixture.origin}/human`;
			await human.goto(humanUrl);
			await human.bringToFront();
			const activeUrl = () =>
				fixture.inExtension(
					"chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => tabs[0]?.url)",
				);
			const first = await open("first", { url: "/first" });
			// An open that adopted the selected tab would have navigated it to the `url`.
			expect(human.url()).toBe(humanUrl);
			const second = await open("second", { url: "/second" });
			expect(first.tab.targetId).not.toBe(second.tab.targetId);
			expect(human.url()).toBe(humanUrl);
			expect(await human.title()).toBe("Human sentinel");
			const firstId = chromeTabId(first.tab.targetId);
			const expectUnselected = async () => {
				// The user's tab stays selected; the owned tabs were created unselected.
				expect(await activeUrl()).toBe(humanUrl);
				expect(await chromeTab(firstId)).toEqual({ active: false });
			};
			await expectUnselected();

			expect(
				(await run(first.name, "await tab.click('button'); return await tab.text('button');")).returnValue,
			).toBe("clicked");
			// Hover waits for a rendered frame, which a hidden tab never produces: this passes only while the
			// unselected tab is focus-emulated.
			expect(
				(await run(first.name, "await tab.hover('#hover'); return await tab.text('#hover');")).returnValue,
			).toBe("hovered");
			// A screenshot of the unselected tab is captured in place: it never selects the tab.
			expect((await run(first.name, "return typeof (await tab.screenshot());")).returnValue).toBe("string");
			await expectUnselected();

			await releaseTab(first.name);
			expect(await chromeTab(firstId)).toBeNull();
			expect(await human.title()).toBe("Human sentinel");
			expect((await run(second.name, "return await tab.title();")).returnValue).toBe("Second");

			// `target` borrows the user's page; closing releases it without closing it.
			const borrowed = await open("borrowed", { target: "Human sentinel" });
			expect(borrowed.tab.targetId).not.toBe(first.tab.targetId);
			await releaseTab(borrowed.name);
			expect(human.isClosed()).toBeFalse();
			expect(await human.title()).toBe("Human sentinel");
		});
	}, 60_000);

	it("opens a default tab in the browser of the tab omp used last, not the first selected one", async () => {
		const secondHello = Promise.withResolvers<void>();
		let hellos = 0;
		await withRelay(
			async ({ fixture, open }) => {
				// The first browser shows the first selected tab, which a new tab would otherwise follow.
				const human = await fixture.browser.newPage();
				await human.goto(`${fixture.origin}/human`);
				await human.bringToFront();
				/** The browser a relay target id belongs to (`PAGE<browser>.<tab>`). */
				const browserOf = ({ tab }: { tab: { targetId: string } }) =>
					tab.targetId.slice(4, tab.targetId.lastIndexOf("."));
				// Borrowing waits until the relay lists the tab, so the first browser's selected tab is listed first.
				const inFirst = await open("near-human", { target: "Human sentinel" });
				const other = await fixture.launchBrowser();
				// The relay announces a browser's tabs to connected clients only as they change after its hello.
				await secondHello.promise;
				await (await other.browser.newPage()).goto(`${fixture.origin}/first`);
				const inSecond = await open("near-other", { target: "First" });
				expect(browserOf(inSecond)).not.toBe(browserOf(inFirst));
				expect(browserOf(await open("near-own", { url: "/second" }))).toBe(browserOf(inSecond));
			},
			message => {
				if (message === "extension connected" && ++hellos === 2) secondHello.resolve();
			},
		);
	}, 60_000);

	it("closes an owned tab Chrome refuses to close at first", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const { tab, name } = await open("refused-close", { url: "/first" });
			// A release sends two closes (the worker's, then the supervisor's by id); Chrome refuses the first two tries.
			await fixture.inExtension('chrome.runtime.sendMessage({ op: "refuseRemoves", count: 2 })');
			await releaseTab(name);
			// The close returned with the tab gone.
			expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
		});
	}, 60_000);

	it("leaves a persist tab open in the user's browser when its session ends and closes the others", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const owner = `relay-session-${process.pid}`;
			const kept = await open("persist", { url: "/first", ownerSessionId: owner, persist: true });
			const closed = await open("plain", { url: "/second", ownerSessionId: owner });
			// What session dispose runs.
			expect(await releaseTabsForOwner(owner, { kill: true })).toBe(2);
			const keptTabId = chromeTabId(kept.tab.targetId);
			expect(await fixture.inExtension(`chrome.tabs.get(${keptTabId}).then(tab => tab.url)`)).toBe(
				`${fixture.origin}/first`,
			);
			expect(await chromeTab(chromeTabId(closed.tab.targetId))).toBeNull();
			expect(getTabsMapForTest().has(kept.name)).toBeFalse();
		});
	}, 60_000);

	it("closes a persist tab whose close joins its session's end", async () => {
		await withRelay(async ({ open, chromeTab }) => {
			const owner = `relay-joined-session-${process.pid}`;
			const { tab, name } = await open("joined-close", { url: "/first", ownerSessionId: owner, persist: true });
			const ending = releaseTabsForOwner(owner, { kill: true });
			expect(await releaseTab(name)).toBe(true);
			await ending;
			expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
		});
	}, 60_000);

	it("closes a persist tab when its close joins after the keep decision and browser disconnect", async () => {
		await withRelay(async ({ connect, open, chromeTab }) => {
			const relay = await connect();
			if (!("browser" in relay)) throw new Error("Expected relay Chromium");
			const owner = `relay-late-session-${process.pid}`;
			const { tab, name } = await open("late-close", { url: "/first", ownerSessionId: owner, persist: true });
			const disconnect = relay.browser.disconnect.bind(relay.browser);
			let closing: Promise<boolean> | undefined;
			// releaseBrowser disconnects only after the supervisor has decided to keep the page.
			relay.browser.disconnect = () => {
				const disconnected = disconnect();
				closing = releaseTab(name);
				return disconnected;
			};
			try {
				await releaseTabsForOwner(owner, { kill: true });
				expect(closing).toBeDefined();
				expect(await closing).toBe(true);
				expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
			} finally {
				relay.browser.disconnect = disconnect;
			}
		});
	}, 60_000);

	it("empties a password manager's menu only in the tab omp drives", async () => {
		// A stand-in password manager: a focused password field opens its inline menu, a chrome-extension:// frame in
		// a closed shadow root, the way 1Password draws it.
		const { vaultDir, vaultId } = await writeStandInVault(
			`document.addEventListener("focusin", event => {
	if (event.target.type !== "password" || document.querySelector("vault-menu")) return;
	const host = document.createElement("vault-menu");
	const menu = document.createElement("iframe");
	menu.src = chrome.runtime.getURL("menu.html");
	host.attachShadow({ mode: "closed" }).append(menu);
	document.body.append(host);
});`,
		);
		await withRelay(
			async ({ fixture, open }) => {
				const menuOpen = (page: Page) => page.frames().some(frame => frame.url().startsWith("chrome-extension://"));
				const driven = await fixture.browser.newPage();
				await driven.goto(`${fixture.origin}/login?who=driven`);
				// The user's own tab has its menu open when omp connects.
				const user = await fixture.browser.newPage();
				await user.goto(`${fixture.origin}/login?who=user`);
				await user.focus("#pw");
				await user.waitForFrame(frame => frame.url().startsWith("chrome-extension://"));
				const { name } = await open("vault", { target: "Login driven", timeoutMs: 20_000 });
				const fill = "await tab.fill('#pw', 'secret'); return await tab.value('#pw');";
				// Focusing the field opens the menu, and Chrome detaches omp from the tab during the call.
				const failed = await run(name, fill).then(shown, (error: unknown) => String(error));
				const filled = await run(name, fill);
				expect(filled.returnValue).toBe("secret");
				// A call names what omp hid, once: that call, the next or a later one, as the relay reports it. Chrome can
				// also drop omp as the menu starts loading and that load then never commit: omp hid nothing, and says nothing.
				if ((await emptiedFrames(driven)) > 0) {
					const told = await untilNamed(name, vaultId, failed, shown(filled));
					expect(occurrences(told.join("\n"), vaultId)).toBe(1);
					expect(told.join("\n")).toContain(`"menu.html"`);
					expect(told.at(-1)).not.toContain(vaultId);
				} else {
					expect(`${failed}\n${shown(filled)}\n${shown(await run(name, fill))}`).not.toContain(vaultId);
				}
				// The menu opened, and its frame was emptied.
				expect(await driven.$("vault-menu")).not.toBeNull();
				expect(menuOpen(driven)).toBeFalse();
				// Chrome refused the relay the user's tab too, yet its menu there is left alone.
				expect(menuOpen(user)).toBeTrue();
			},
			undefined,
			[vaultDir],
		);
	}, 60_000);

	it("says once what it hid when a submit opens a password manager's save card", async () => {
		const { vaultDir, vaultId } = await writeStandInVault(
			`document.addEventListener("submit", () => {
	const card = document.createElement("vault-notification");
	const frame = document.createElement("iframe");
	frame.src = chrome.runtime.getURL("notification.html");
	card.attachShadow({ mode: "closed" }).append(frame);
	document.documentElement.append(card);
}, true);`,
		);
		await withRelay(
			async ({ fixture, open }) => {
				const { name } = await open("vault-submit", { url: "/login?who=submit", timeoutMs: 20_000 });
				const page = (await fixture.browser.pages()).find(page => page.url().includes("who=submit"));
				if (!page) throw new Error("omp's tab is gone");
				// The page adds frames of its own as the card opens, so one sweep empties them with it: one to an extension
				// that is not installed, one to a vault page no site may load, and one whose `src` carries page text.
				await page.evaluate(`document.addEventListener("submit", () => {
	for (const src of ["chrome-extension://${"p".repeat(32)}/decoy.html", "chrome-extension://${vaultId}/private.html", "chrome-extension://${vaultId}/Page text/../notification.html"]) {
		const frame = document.createElement("iframe");
		frame.src = src;
		document.body.append(frame);
	}
});`);
				const submitted = await run(name, "await tab.click('#go');").then(shown, (error: unknown) => String(error));
				const firstRead = await run(name, "return await tab.title();").then(
					result => {
						expect(result.returnValue).toBe("Signed in");
						return shown(result);
					},
					(error: unknown) => {
						if (!(error instanceof Error) || !error.message.includes("omp could not reattach to the tab"))
							throw error;
						return error.message;
					},
				);
				// A blocked decoy can finish on Chrome's internal error document, which still refuses debugging.
				// Check the submitted document from the fixture before navigating away, not by retrying a refused read.
				// Poll: puppeteer's waitForFrame re-checks only on a frame attach or navigation, and the last frame to
				// settle may bring neither.
				const frameUrls = () =>
					page
						.mainFrame()
						.childFrames()
						.map(frame => frame.url());
				const settledBy = Date.now() + 10_000;
				while (
					!(
						frameUrls().length === 4 &&
						frameUrls().every(url => url === "about:srcdoc" || url === "chrome-error://chromewebdata/")
					)
				) {
					if (Date.now() > settledBy)
						throw new Error(`the page's frames never settled: ${JSON.stringify(frameUrls())}`);
					await Bun.sleep(50);
				}
				expect(await page.title()).toBe("Signed in");
				expect(page.frames().filter(frame => frame.url().startsWith("chrome-extension://"))).toEqual([]);
				await page.goto(`${fixture.origin}/second`);
				const nextPage = await run(name, "return await tab.title();");
				expect(nextPage.returnValue).toBe("Second");
				const notices = await untilNamed(name, vaultId, submitted, firstRead, shown(nextPage));
				const transcript = notices.join("\n");
				// The card's page, once, by the title the vault gave it.
				expect(occurrences(transcript, vaultId)).toBe(1);
				expect(transcript).toContain(`"notification.html"`);
				expect(transcript).toContain(`"Vault: save login"`);
				expect(notices.at(-1)).not.toContain(vaultId);
				// The page's frames to an extension that is not installed, or to a page the vault does not expose, are emptied
				// but never reported: they could not have shown that extension's page. A `/../` in a planted `src` still
				// loads the vault's page; only the URL that loaded is reported.
				for (const hidden of ["decoy.html", "private.html", "Page text"]) expect(transcript).not.toContain(hidden);
			},
			undefined,
			[vaultDir],
		);
	}, 60_000);

	it("closes an owned relay tab whose debugger the user dismissed", async () => {
		const detached = Promise.withResolvers<void>();
		let ownedTabId = 0;
		await withRelay(
			async ({ fixture, open, chromeTab }) => {
				const human = await fixture.browser.newPage();
				await human.goto(`${fixture.origin}/human`);
				const other = await open("detached-other", { url: "/second", timeoutMs: 20_000 });
				const { tab, name } = await open("detached", { url: "/first", timeoutMs: 20_000 });
				ownedTabId = chromeTabId(tab.targetId);
				const listed = () => fixture.server.bridge.listTargets().some(target => target.id === tab.targetId);
				expect(listed()).toBeTrue();
				// Replay the infobar dismissal through the extension's real listener.
				expect(
					await fixture.inExtension(`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${ownedTabId} })`),
				).toEqual({});
				await detached.promise;
				expect(listed()).toBeFalse();
				expect(await chromeTab(ownedTabId)).not.toBeNull();
				await releaseTab(name);
				expect(await chromeTab(ownedTabId)).toBeNull();
				expect(await chromeTab(chromeTabId(other.tab.targetId))).not.toBeNull();
				expect(await human.title()).toBe("Human sentinel");
			},
			(message, data) => {
				if (
					message === "tab detached" &&
					typeof data?.tabKey === "string" &&
					data.tabKey.endsWith(`:${ownedTabId}`)
				)
					detached.resolve();
			},
		);
	}, 60_000);

	it("reports a relay tab's downloads at the path Chrome saved them to, each its own file even when a later one finishes first", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name } = await open("download", { url: "/download" });
			const waitForDownload = async () =>
				(await run(name, "return await tab.waitForDownload({ timeout: 10000 });", 20_000))
					.returnValue as BrowserDownload;
			// Clicked before any wait: the tab tracks downloads from the moment it opens. The download finishes before
			// the wait starts, the way it does on a fast machine.
			await run(name, "await tab.click('#report');", 20_000);
			const finishedBy = Date.now() + 10_000;
			while (((await run(name, "return (await tab.downloads()).length;")).returnValue as number) === 0) {
				if (Date.now() > finishedBy) throw new Error("the download did not finish");
				await Bun.sleep(20);
			}
			const download = await waitForDownload();
			expect(download).toEqual({
				path: path.join(fixture.downloads, "report.csv"),
				suggestedFilename: "report.csv",
				filename: "report.csv",
				url: `${fixture.origin}/report.csv`,
				finalUrl: `${fixture.origin}/report.csv`,
				mimeType: "text/csv",
				bytes: 8,
				state: "complete",
			});
			expect(await Bun.file(download.path).text()).toBe("a,b\n1,2\n");
			// The wait let the site start several downloads without Chrome's prompt.
			expect(
				await fixture.inExtension(
					`chrome.contentSettings.automaticDownloads.get({ primaryUrl: ${JSON.stringify(`${fixture.origin}/`)} }).then(found => found.setting)`,
				),
			).toBe("allow");

			// From a cross-site frame.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/framed`)}); await (await tab.frame('iframe')).click('#report');`,
				20_000,
			);
			const framed = await waitForDownload();
			expect(framed.url).toBe(`http://localhost:${new URL(fixture.origin).port}/report.csv`);
			expect(framed.path).toBe(path.join(fixture.downloads, "report (1).csv"));
			expect((await run(name, "return await tab.downloads();")).returnValue).toEqual([download, framed]);

			// Two downloads of one URL: Chrome names the first `held.csv` and the second `held (1).csv`; the second
			// finishes first.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/download`)}); await tab.click('#held');`,
				20_000,
			);
			const first = await fixture.heldDownload(0);
			await run(name, "await tab.click('#held');", 20_000);
			const second = await fixture.heldDownload(1);
			second.resolve();
			expect((await waitForDownload()).path).toBe(path.join(fixture.downloads, "held (1).csv"));
			first.resolve();
			const earlier = await waitForDownload();
			expect(earlier.path).toBe(path.join(fixture.downloads, "held.csv"));
			expect(await Bun.file(earlier.path).text()).toBe("a,b\n1,2\n");

			// From a tab the link opened, which Chrome turns into the download and closes: no page of omp's reports it.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/download`)}); await tab.click('#popup');`,
				20_000,
			);
			const popped = await waitForDownload();
			expect(popped).toMatchObject({ url: `${fixture.origin}/report.csv`, state: "complete" });
			expect(await Bun.file(popped.path).text()).toBe("a,b\n1,2\n");

			// A wait names the file Chrome saves, and moves it to the caller's folder.
			const wanted = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-wanted-"));
			tempDirs.push(wanted);
			const placed = (
				await run(
					name,
					`const pending = tab.waitForDownload({ dir: ${JSON.stringify(wanted)}, filename: "march.csv", timeout: 10000 }); await tab.click('#report'); return await pending;`,
					20_000,
				)
			).returnValue as BrowserDownload;
			expect(placed).toMatchObject({
				path: path.join(wanted, "march.csv"),
				filename: "march.csv",
				state: "complete",
			});
			expect(await Bun.file(placed.path).text()).toBe("a,b\n1,2\n");
		});
	}, 60_000);

	it("protects a pre-existing PDF when Chrome names a relay download", async () => {
		await withRelay(async ({ fixture, open }) => {
			const original = path.join(fixture.downloads, "statement.pdf");
			const saved = PDF + "\n% previous statement\n";
			await Bun.write(original, saved);
			const { name } = await open("existing", { url: "/receipt" });
			const download = (
				await run(
					name,
					'const pending = tab.waitForDownload({ filename: "statement.pdf", timeout: 10000 }); await tab.click("#receipt"); return await pending;',
					20_000,
				)
			).returnValue as BrowserDownload;
			expect(await Bun.file(original).text()).toBe(saved);
			expect(download.path).not.toBe(original);
			expect(await Bun.file(download.path).text()).toBe(PDF);
		});
	}, 60_000);

	it("does not rename a buffered download onto a different tab's active Chrome path", async () => {
		await withRelay(async ({ fixture, open }) => {
			const a = await open("active", { url: "/download" });
			const b = await open("buffered", { url: "/download" });
			await run(a.name, "await tab.click('#held');", 20_000);
			const release = await fixture.heldDownload(0);
			const takeBuffered = async (count: number) => {
				await run(b.name, "await tab.click('#report');", 20_000);
				const deadline = Date.now() + 10_000;
				while (Number((await run(b.name, "return (await tab.downloads()).length;")).returnValue) < count) {
					if (Date.now() > deadline) throw new Error("The buffered download did not finish");
					await Bun.sleep(20);
				}
				return (
					await run(b.name, 'return await tab.waitForDownload({ filename: "held.csv", timeout: 10000 });', 20_000)
				).returnValue as BrowserDownload;
			};
			const buffered = await takeBuffered(1);
			release.resolve();
			const active = (await run(a.name, "return await tab.waitForDownload({ timeout: 10000 });", 20_000))
				.returnValue as BrowserDownload;
			expect(buffered.path).toBe(path.join(fixture.downloads, "report.csv"));
			expect(active.path).toBe(path.join(fixture.downloads, "held.csv"));
			expect(await fs.readdir(fixture.downloads)).toHaveLength(2);
			// A completed Chrome history entry alone no longer reserves a vacated name.
			await fs.rename(active.path, path.join(fixture.downloads, "archive.csv"));
			expect((await takeBuffered(2)).path).toBe(active.path);
			expect(await Bun.file(buffered.path).text()).toBe("a,b\n1,2\n");
		});
	}, 60_000);

	it("keeps both files when two tabs request the same filename and finish in reverse order", async () => {
		await withRelay(async ({ fixture, open }) => {
			const a = await open("first", { url: "/download" });
			const b = await open("second", { url: "/download" });
			const save = async (name: string) =>
				(
					await run(
						name,
						'const pending = tab.waitForDownload({ filename: "shared.csv", timeout: 20000 }); await tab.click("#held"); return await pending;',
						25_000,
					)
				).returnValue as BrowserDownload;
			const first = save(a.name);
			const release = await fixture.heldDownload(0);
			const second = save(b.name);
			(await fixture.heldDownload(1)).resolve();
			const later = await second.finally(() => release.resolve());
			const earlier = await first;
			expect(earlier.path).not.toBe(later.path);
			expect(await Bun.file(earlier.path).text()).toBe("a,b\n1,2\n");
			expect(await Bun.file(later.path).text()).toBe("a,b\n2,2\n");
		});
	}, 60_000);

	it("leaves an existing PDF intact after canceling a borrowed tab's named wait", async () => {
		await withRelay(async ({ fixture, open }) => {
			const human = await fixture.browser.newPage();
			await human.goto(`${fixture.origin}/receipt`);
			const original = path.join(fixture.downloads, "statement.pdf");
			const saved = PDF + "\n% previous statement\n";
			await Bun.write(original, saved);
			const { tab, name } = await open("canceled-wait", { target: "Receipt page" });
			const pending = run(
				name,
				'return await tab.waitForDownload({ filename: "statement.pdf", timeout: 20000 });',
				25000,
			).then(shown, String);
			// The site setting is applied after the bridge registers the requested filename.
			const deadline = Date.now() + 10000;
			while (
				(await fixture.inExtension(
					`chrome.contentSettings.automaticDownloads.get({ primaryUrl: ${JSON.stringify(fixture.origin + "/")} }).then(found=>found.setting)`,
				)) !== "allow"
			) {
				if (Date.now() > deadline) throw new Error("Wait did not arm");
				await Bun.sleep(25);
			}
			expect(
				await fixture.inExtension(
					`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${chromeTabId(tab.targetId)} })`,
				),
			).toEqual({});
			expect(await pending).toContain("canceled_by_user");
			expect(human.isClosed()).toBeFalse();
			await human.click("#receipt");
			const finishedBy = Date.now() + 10000;
			while (
				!(await fixture.inExtension(
					`chrome.downloads.search({state:"complete"}).then(items=>items.some(item=>item.url===${JSON.stringify(fixture.origin + "/receipt.pdf")}))`,
				))
			) {
				if (Date.now() > finishedBy) throw new Error("The later download did not finish");
				await Bun.sleep(25);
			}
			expect(await Bun.file(original).text()).toBe(saved);
			expect(await fs.readdir(fixture.downloads)).toContain("receipt.pdf");
			expect(await Bun.file(path.join(fixture.downloads, "receipt.pdf")).text()).toBe(PDF);
		});
	}, 60000);

	it("saves a PDF a link opens in the tab as the tab's download", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name, tab } = await open("pdf", { url: "/download" });
			const pdfUrl = `${fixture.origin}/statement.pdf`;
			// Chrome detaches omp as the tab opens its PDF viewer, which may fail this call.
			const clicked = await run(name, "await tab.click('#pdf');", 20_000).then(shown, (error: unknown) =>
				String(error),
			);
			expect(clicked).toContain(pdfUrl);
			// The call can end on the PDF's response, before the viewer commits; leaving then would cancel it, and the
			// tab would never have shown the PDF.
			await fixture.inExtension(`(() => {
	const { promise, resolve } = Promise.withResolvers();
	const tabId = ${chromeTabId(tab.targetId)};
	const settle = tab => {
		if (tab.url !== ${JSON.stringify(pdfUrl)}) return;
		chrome.tabs.onUpdated.removeListener(updated);
		resolve(true);
	};
	const updated = (id, _change, tab) => id === tabId && settle(tab);
	chrome.tabs.onUpdated.addListener(updated);
	chrome.tabs.get(tabId).then(settle);
	return promise;
})()`);
			await run(name, `await tab.goto(${JSON.stringify(`${fixture.origin}/download`)});`, 20_000);
			const result = await run(name, "return await tab.waitForDownload({ timeout: 10000 });", 20_000);
			const saved = result.returnValue as BrowserDownload;
			expect(saved).toMatchObject({ mimeType: "application/pdf", state: "complete" });
			expect(await Bun.file(saved.path).text()).toBe(PDF);
		});
	}, 60_000);

	it("keeps an existing PDF and both concurrent tab.fetchFile results in the relay", async () => {
		await withRelay(async ({ fixture, open }) => {
			const first = await open("fetch-a", { url: "/receipt" });
			const second = await open("fetch-b", { url: "/receipt" });
			const original = path.join(fixture.downloads, "receipt.pdf");
			await Bun.write(original, "original");
			const fetch = async (name: string) =>
				(
					await run(
						name,
						`return await tab.fetchFile("/receipt.pdf", { dir: ${JSON.stringify(fixture.downloads)} });`,
						20_000,
					)
				).returnValue as BrowserDownload;
			const files = await Promise.all([fetch(first.name), fetch(second.name)]);
			expect(await Bun.file(original).text()).toBe("original");
			expect(new Set(files.map(file => file.path)).size).toBe(2);
			for (const file of files) {
				expect(file.suggestedFilename).toBe("receipt.pdf");
				expect(file.filename).toBe(path.basename(file.path));
				expect(await Bun.file(file.path).text()).toBe(PDF);
			}
			expect(await fs.readdir(fixture.downloads)).toHaveLength(3);
		});
	}, 60_000);

	it("saves a file the page fetches with the user's session", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name } = await open("fetch-file", { url: "/download" });
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-fetch-"));
			tempDirs.push(dir);
			const fetched = (
				await run(name, `return await tab.fetchFile("/report.csv", { dir: ${JSON.stringify(dir)} });`, 20_000)
			).returnValue as BrowserDownload;
			expect(fetched).toEqual({
				path: path.join(dir, "report.csv"),
				suggestedFilename: "report.csv",
				filename: "report.csv",
				url: "/report.csv",
				finalUrl: `${fixture.origin}/report.csv`,
				mimeType: "text/csv",
				bytes: 8,
				state: "complete",
			});
			expect(await Bun.file(fetched.path).text()).toBe("a,b\n1,2\n");
			expect((await run(name, "return await tab.downloads();")).returnValue).toEqual([fetched]);
		});
	}, 60_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("owned tab recovery", () => {
	it("keeps an owned target alive after a failed recovery init so a retry can adopt it", async () => {
		const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in launched)) throw new Error("Expected Chromium");
		const page = await launched.browser.newPage();
		await page.goto("data:text/html,<title>Recovery sentinel</title>");
		const target = page.target();
		if (!("_targetId" in target) || typeof target._targetId !== "string") throw new Error("Missing target ID");
		const payload: WorkerInitPayload = {
			mode: "attach",
			browserWSEndpoint: launched.wsEndpoint,
			safeDir: getPuppeteerDir(),
			uploadDir: "/tmp/omp-uploads-test",
			page: { kind: "owned", targetId: target._targetId },
			recover: true,
		};
		const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-recovery-download-"));
		tempDirs.push(downloadDir);
		const blockedDownloadPath = path.join(downloadDir, "not-a-directory");
		await Bun.write(blockedDownloadPath, "existing file");
		const failed = startWorker({ ...payload, downloadsPath: blockedDownloadPath });
		let retried: TestWorker | undefined;
		try {
			expect((await failed.outcome).type).toBe("init-failed");
			expect(page.isClosed()).toBeFalse();
			retried = startWorker(payload);
			const ready = await retried.outcome;
			if (ready.type !== "ready") throw new Error("Expected the retry to adopt the owned target");
			expect(ready.info.targetId).toBe(target._targetId);
			await retried.close();
			retried = undefined;
			// Closing the worker that owns the page closes it. Ask Chrome: this connection's `page`
			// learns of the close only once its own target event arrives.
			const cdp = await launched.browser.target().createCDPSession();
			const { targetInfos } = await cdp.send("Target.getTargets");
			await cdp.detach();
			expect(targetInfos.map(info => info.targetId)).not.toContain(target._targetId);
		} finally {
			await retried?.close();
			await failed.close();
			await page.close().catch(() => undefined);
			await releaseBrowser(launched, { kill: true });
		}
	}, 30_000);
});
